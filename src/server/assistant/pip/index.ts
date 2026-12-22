/**
 * PiP, "Pi in Pocket": the owner's assistant, which looks after their other sessions. PiP is a conversation of its own,
 * kept out of the session list and shown in a small panel over whatever is open (`web/pip.js`). Its extension
 * (`extensions/pip.ts`) is selected there only, and gives it tools to list, read, start, message, stop, archive, and
 * schedule sessions, to see the calls waiting for approval and deny them (never allow: that stays a person's), and to
 * follow a session until its run ends. Every tool acts as PiP's person, with exactly their rights: the checks are the
 * ones their own requests meet.
 *
 * A follow is a durable task in PiP's conversation: it waits for the message PiP sent (or for the session to go idle),
 * then sends PiP a report. Request ids keep a restart from sending a message or a report twice.
 *
 * PiP checks before it acts: it messages, stops, archives, schedules in, or watches a PR from a session only after it
 * looked at that session lately (read it, started it, or had a report from it). And it never chooses a model: it passes
 * one, or names one in what it sends, only when its person named that model in their own words to it.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    AssistantEntry,
    type CompactionPolicy,
    type Conversation,
    type ConversationId,
    DEFAULT_COMPACTION_POLICY,
    defineTask,
    type Harness,
    InboxDoc,
    LiveDoc,
    type Task,
    type Tx,
} from "@earendil-works/pi-durable";
import type { Commands } from "../../conversation/commands/index.ts";
import { normalCompactionReserve } from "../../conversation/compaction.ts";
import type { ConfigStore, User } from "../../kernel/config.ts";
import { FollowsDoc, type SessionMeta, SessionsDoc } from "../../docs.ts";
import type { EntryPresentations } from "../../conversation/entry-presentation.ts";
import type { HookView } from "../../execution/hooks.ts";
import type { Providers } from "../../models/providers.ts";
import type { Schedules } from "../../execution/schedules.ts";
import type { Spend } from "../../models/spend.ts";
import type { Watches } from "../../execution/watches.ts";

interface PipApproval {
    readonly id: string;
    readonly conversationId: ConversationId;
    readonly tool: string;
    readonly subject: string;
    readonly reason: string;
    readonly createdAt: number;
    readonly requestedBy?: string;
    readonly form?: unknown;
}

export interface PipDeps {
    readonly approvals: {
        all(): readonly PipApproval[];
        forConversation(id: ConversationId): readonly PipApproval[];
    };
    readonly commands: Pick<
        Commands,
        | "abort"
        | "configure"
        | "createSession"
        | "defaultModel"
        | "gate"
        | "submit"
        | "updateSession"
    >;
    readonly config: Pick<ConfigStore, "modelAutoCompactAt" | "owner" | "userById">;
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly harness: Pick<
        Harness,
        "abortTask" | "commit" | "conversation" | "createConversation" | "snapshot"
    >;
    readonly hooks: { list(user: User): Promise<readonly HookView[]> };
    readonly loader: { extensionNames(): readonly string[]; pipExtensions(): string[] };
    readonly models: ModelRuntime;
    readonly providers: Pick<Providers, "problem">;
    readonly repoWatches: {
        add(person: User, request: RepoWatchRequest, callContext?: Context): Promise<RepoWatchView>;
        list(user: User): Promise<readonly RepoWatchView[]>;
        remove(user: User, id: string): Promise<RepoWatchView>;
    };
    readonly schedules: Pick<Schedules, "add" | "cancel" | "list">;
    readonly settings: SettingsManager;
    readonly spend: Pick<Spend, "heldBack">;
    readonly watches: Pick<Watches, "get" | "gh" | "start" | "stop">;
    readonly webs: { presentations(): EntryPresentations };
    answerApproval(id: string, allow: boolean, user: User, values?: unknown): Promise<boolean>;
    canSee(user: User, id: ConversationId): boolean;
    classifyRunOutcome(
        id: ConversationId,
        answerId: number,
        answer: string,
    ): Promise<string | undefined>;
    conversation(id: ConversationId): Promise<Conversation>;
    cwdOf(id: ConversationId): string;
    endedAt(id: ConversationId): number | undefined;
    isBusy(id: ConversationId): boolean;
    isClosingError(error: unknown): boolean;
    log(line: string): void;
    requireSee(user: User, id: ConversationId): void;
    rootOf(id: ConversationId): ConversationId;
    runFailure(id: ConversationId): string | undefined;
    sessionCatalogue(): Readonly<Record<string, SessionMeta>>;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    sessions(): readonly {
        id: number;
        title?: string;
        cwd?: string;
        archived?: boolean;
        busy?: boolean;
        updatedAt: number;
        approvals?: number;
        waiting?: boolean;
        subagents?: Readonly<Record<string, number>>;
        model?: string;
        spent?: number;
        worktree?: { branch: string; path: string };
        linkedFrom?: { id: number };
        failure?: string;
        stopped?: unknown;
    }[];
    steeringUser(id: ConversationId, personId: string | undefined): User | undefined;
    workspaceScheme(cwd: string): string | undefined;
}
import { readPipSession } from "./read.ts";
import { NOTE_ENTRY } from "../../conversation/entry-format.ts";
import { AppError, describe } from "../../kernel/errors.ts";
import { quoted } from "../../infra/fence.ts";
import { homePath } from "../../kernel/paths.ts";
import { projectEntry, snippet } from "../../conversation/projection.ts";
import type { RepoWatchRequest, RepoWatchView } from "../../execution/repo-watches.ts";
import { clientKey, requestFor, waitOrWithdrawWhenIdle } from "../../conversation/requests.ts";
import { afterStops } from "../../conversation/resend.ts";
import { PipCheckout } from "./checkout.ts";
import {
    ACTIONS_PER_HOUR,
    ago,
    answerPart,
    CHECKED_FOR_MS,
    fenced,
    finished,
    FOLLOW_MEMORY_MS,
    type FollowInput,
    type FollowRuntime,
    type FollowState,
    MAX_FOLLOWS,
    PIP_EXTENSION,
    PIP_EXTENSIONS,
    PIP_NAME,
    PIP_WITHOUT,
    type PipSession,
    type PipState,
    REPORT_HEAD,
    REPORTED_JUST_NOW_MS,
    requestKey,
    SESSION_CLOSE,
    SESSION_OPEN,
    STARTS_PER_HOUR,
    textOf,
} from "./format.ts";
import { requireNoModelChoice, resolvePersonsModel } from "./model-guard.ts";

export {
    ago,
    fenced,
    PIP_EXTENSION,
    PIP_EXTENSIONS,
    PIP_NAME,
    PIP_WITHOUT,
    REPORT_HEAD,
    SESSION_CLOSE,
    SESSION_OPEN,
    type PipSession,
    type PipState,
};

const context = BACKGROUND_CONTEXT;

export class Pip {
    readonly #app: PipDeps;
    readonly #checkout: PipCheckout;
    /** A PiP being made, by person, so two tabs opening it at once make one. */
    readonly #creating = new Map<string, Promise<ConversationId>>();
    /** When each PiP started its recent sessions, and made its recent messages and follows: for the hourly limits. */
    readonly #recent = new Map<string, number[]>();
    /**
     * When each PiP last looked at each session (`pip:session`): read it, started it, or had a report from it. In
     * memory: after a restart PiP looks again before it acts.
     */
    readonly #checked = new Map<string, number>();
    /** The durable task behind each follow; PiP's extension installs it. */
    readonly task: Task<FollowInput, FollowState, null, object>;
    /** How long a report waits before it looks again whether PiP is back on (tests shorten it). */
    holdMs = 60_000;

    constructor(app: PipDeps) {
        this.#app = app;
        this.#checkout = new PipCheckout(app);
        this.task = defineTask<FollowInput, FollowState, null>({
            name: "pocket.pip-follow",
            version: 1,
            initial: () => ({ phase: "wait" }),
            phases: {
                wait: (task, runtime, context) => this.#wait(task.input, runtime, context),
                report: (task, runtime, context) =>
                    this.#report(task.input, task.state.checkpoint.text, runtime, context),
            },
            abort: (_task, runtime, context) =>
                runtime.commit(async (tx) => {
                    await this.#settleFollow(tx, runtime.conversationId, Number(runtime.taskId));

                    return { status: "terminal", outcome: { status: "aborted" } } as const;
                }, context),
        });
    }

    // ─── Whose PiP ──────────────────────────────────────────────────────────

    /** Whether the owner may have a PiP: while its extension is on. */
    available(_user?: User): boolean {
        return this.#app.loader.extensionNames().includes(PIP_EXTENSION);
    }

    /** The conversation of this person's PiP, once they have one. */
    idOf(userId: string): ConversationId | undefined {
        for (const [id, meta] of Object.entries(this.#app.sessionCatalogue())) {
            if (meta.pip === userId) {
                return Number(id) as unknown as ConversationId;
            }
        }

        return undefined;
    }

    /**
     * PiP turned off: each one's run stops, and any compaction of its context, which would go on without PiP's own
     * summary (`pip-compact.ts`) and read what came from outside as it is. Nothing new reaches it until it is back.
     */
    async stopAll(): Promise<void> {
        const app = this.#app;

        const id = this.idOf(app.config.owner.id);

        if (id !== undefined) {
            try {
                await (await app.conversation(id)).abort(context);

                for (const compaction of (await app.harness.snapshot(LiveDoc, id, context))
                    ?.compactions ?? []) {
                    await app.harness.abortTask(compaction.taskId, context);
                }
            } catch (error) {
                app.log(`PiP ${String(id)} was not stopped: ${describe(error)}`);
            }
        }
    }

    /** The person whose PiP a conversation is; undefined for every other conversation. */
    ownerOf(conversationId: ConversationId): string | undefined {
        return this.#app.sessionMeta(conversationId)?.pip;
    }

    /** The name of the person whose PiP a conversation is; undefined for every other conversation. */
    ownerName(conversationId: ConversationId): string | undefined {
        const userId = this.ownerOf(conversationId);

        return userId === undefined
            ? undefined
            : (this.#app.config.userById(userId)?.name ?? "the owner");
    }

    /** What this person's PiP button shows; null when they have no PiP. */
    state(user: User): PipState | null {
        const id = this.available(user) ? this.idOf(user.id) : undefined;

        if (id === undefined) {
            return null;
        }

        const endedAt = this.#app.endedAt(id);

        return {
            id: Number(id),
            busy: this.#app.isBusy(id),
            ...(endedAt === undefined ? {} : { endedAt }),
        };
    }

    /** This person's PiP, made the first time they open it. Its agent is set to what PiP runs with each time. */
    async ensure(user: User): Promise<ConversationId> {
        if (!this.available(user)) {
            throw new AppError("conflict", "PiP is turned off in Extensions.");
        }

        const existing = this.idOf(user.id);

        if (existing !== undefined) {
            await this.#tune(existing);

            return existing;
        }

        let pending = this.#creating.get(user.id);

        if (pending === undefined) {
            pending = this.#create(user).finally(() => this.#creating.delete(user.id));
            this.#creating.set(user.id, pending);
        }

        return pending;
    }

    async #create(user: User): Promise<ConversationId> {
        const app = this.#app;
        const initial = app.commands.defaultModel();
        const now = Date.now();
        const cwd = app.defaultCwd;
        const conversation = await app.harness.createConversation(
            {
                ownership: { kind: "ownerless" },
                agent: {
                    cwd,
                    ...(initial.model === undefined ? {} : { model: initial.model }),
                    ...(initial.thinkingLevel === undefined
                        ? {}
                        : { thinkingLevel: initial.thinkingLevel }),
                },
                init: async (tx, id) => {
                    const agent = await tx.doc(AgentDoc, id);

                    agent.extensions = this.extensions();
                    agent.tools = { remove: [...PIP_WITHOUT] };
                    (await tx.doc(SessionsDoc)).items[String(id)] = {
                        title: PIP_NAME,
                        cwd,
                        createdAt: now,
                        updatedAt: now,
                        createdBy: user.id,
                        pip: user.id,
                    };
                },
            },
            context,
        );

        // A module that came or went while it was made: `tuneAll` may not list this PiP yet.
        await this.#tune(conversation.id);

        return conversation.id;
    }

    /**
     * Give every PiP what this version runs it with, before work resumes: a run or a report that comes before anyone opens
     * the panel then runs with it too (its hook that hides values, say).
     */
    async tuneAll(log: (line: string) => void): Promise<void> {
        const ids = Object.entries(this.#app.sessionCatalogue())
            .filter(([, meta]) => meta.pip !== undefined)
            .map(([id]) => id);

        await Promise.all(
            ids.map(async (id) => {
                // One that fails is logged, and the others still get theirs.
                try {
                    await this.#tune(Number(id) as unknown as ConversationId);
                } catch (error) {
                    log(
                        `PiP ${id} could not be brought up to date: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            }),
        );
    }

    /**
     * What PiP runs with: its own extensions, then those of the modules that are on and send theirs to PiP too. A module
     * turned off takes its extensions from the registry, so PiP has them no more, also before the next tune.
     */
    extensions(): string[] {
        const added = this.#app.loader
            .pipExtensions()
            .filter((name) => !PIP_EXTENSIONS.includes(name));

        return [...PIP_EXTENSIONS, ...new Set(added)];
    }

    /** Normal per-model compaction overrides so ordinary-session thresholds never affect PiP. */
    #pipCompaction(): { modelOverrides: Record<string, Partial<CompactionPolicy>> } | undefined {
        const modelOverrides: Record<string, Partial<CompactionPolicy>> = {};

        for (const spec of Object.keys(this.#app.config.modelAutoCompactAt).sort()) {
            const slash = spec.indexOf("/");
            const model =
                slash > 0
                    ? this.#app.models.getModel(spec.slice(0, slash), spec.slice(slash + 1))
                    : undefined;

            if (model !== undefined) {
                modelOverrides[spec] = {
                    reserveTokens: normalCompactionReserve(this.#app.settings, model),
                    backgroundTokens: DEFAULT_COMPACTION_POLICY.backgroundTokens,
                };
            }
        }

        return Object.keys(modelOverrides).length === 0 ? undefined : { modelOverrides };
    }

    /** Give PiP the extensions, tools, and compaction isolation this version runs it with. */
    async #tune(id: ConversationId): Promise<void> {
        // Compared in the commit, not with the app's copy of the agent, which a commit just made may not have reached:
        // two tunes close together then both see what is stored. One that changes nothing writes nothing.
        await this.#app.harness.commit(async (tx) => {
            const state = await tx.doc(AgentDoc, id);
            const extensions = this.extensions();
            const compaction = this.#pipCompaction();
            const want = JSON.stringify({
                extensions,
                tools: { remove: PIP_WITHOUT },
                compaction,
            });

            if (
                JSON.stringify({
                    extensions: state.extensions,
                    tools: state.tools,
                    compaction: state.compaction,
                }) !== want
            ) {
                state.extensions = extensions;
                state.tools = { remove: [...PIP_WITHOUT] };

                if (compaction === undefined) {
                    delete state.compaction;
                } else {
                    state.compaction = compaction;
                }
            }
        }, context);
    }

    /** Count one more of PiP's actions of a kind, or refuse when it made `max` in the last hour. */
    #count(user: User, kind: "start" | "act", max: number): void {
        const key = `${user.id}:${kind}`;
        const now = Date.now();
        const recent = (this.#recent.get(key) ?? []).filter((at) => now - at < 3_600_000);

        if (recent.length >= max) {
            throw new Error(
                kind === "start"
                    ? `You started ${String(max)} sessions in the last hour; wait, or ask the person to start more themselves.`
                    : `You made ${String(max)} messages, follows, schedules, and watches in the last hour; wait before making more.`,
            );
        }

        this.#recent.set(key, [...recent, now]);
    }

    /**
     * A schedule set up in `conversationId` under `key` by `make`, counted as one of PiP's actions when PiP sets it up:
     * in its own conversation (its schedule tool), or for `user` in a session. A key already used finds its schedule
     * without counting again; a schedule `make` refuses (a `when` it cannot read) gives its count back.
     */
    async countSchedule<T>(
        conversationId: ConversationId,
        key: string,
        make: () => Promise<T>,
        user?: User,
    ): Promise<T> {
        const app = this.#app;
        const counted =
            user ??
            (this.ownerOf(conversationId) === undefined ? undefined : this.#person(conversationId));

        if (
            counted === undefined ||
            (await app.schedules.list(conversationId)).some((item) => item.key === key)
        ) {
            return make();
        }

        return this.#counted(counted, make);
    }

    /** Do `make`, counted as one of PiP's actions; refused (nothing made), it gives its count back. */
    async #counted<T>(user: User, make: () => Promise<T>): Promise<T> {
        this.#count(user, "act", ACTIONS_PER_HOUR);

        try {
            return await make();
        } catch (error) {
            this.#recent.get(`${user.id}:act`)?.pop();

            throw error;
        }
    }

    /**
     * Send a message for PiP's person, once for a key however often the call runs: a message already sent under it is
     * found, not sent again (nor checked again: a limit reached since does not undo it).
     */
    async #submit(
        id: ConversationId,
        user: User,
        text: string,
        key: string,
        steer: boolean,
        checks: () => Promise<void> = async () => {},
    ): Promise<string> {
        const app = this.#app;
        const asked = requestKey(key);
        const requestId = requestFor(user.id, clientKey(asked));
        let sent = false;

        await app.harness.commit(async (tx) => {
            sent = (await tx.submissionByRequest(id, requestId)) !== undefined;
        }, context);

        if (sent) {
            return requestId;
        }

        // Only a message not sent yet: a replayed call finds the one it sent, whatever PiP knows after a restart.
        await checks();
        this.#count(user, "act", ACTIONS_PER_HOUR);

        return (
            await app.commands.submit(
                id,
                user,
                { text, requestId: asked, ...(steer ? { mode: "steer" as const } : {}) },
                PIP_NAME,
            )
        ).requestId;
    }

    /** PiP's person, from its conversation; an error when the conversation is no PiP, or its person is gone. */
    #person(pipId: ConversationId): User {
        const userId = this.ownerOf(pipId);
        const user = userId === undefined ? undefined : this.#app.config.userById(userId);

        if (user === undefined) {
            throw new Error("Only PiP has these tools.");
        }

        return user;
    }

    /** A session PiP may act on: one its person can see, and not PiP itself. */
    #session(pipId: ConversationId, user: User, sessionId: number): ConversationId {
        const id = sessionId as unknown as ConversationId;

        if (id === pipId) {
            throw new Error("That is your own conversation.");
        }

        if (this.#app.sessionMeta(id)?.pip !== undefined) {
            throw new Error(`There is no session ${String(sessionId)}.`);
        }

        if (this.#app.sessionMeta(id) === undefined) {
            throw new Error(`There is no session ${sessionId}. List them with the sessions tool.`);
        }

        this.#app.requireSee(user, id);

        return id;
    }

    /** PiP just looked at a session, and knows what it is doing. */
    #looked(pipId: ConversationId, sessionId: ConversationId | number): void {
        this.#checked.set(`${String(pipId)}:${String(sessionId)}`, Date.now());
    }

    /**
     * Refuse to act on a session PiP has not looked at lately: what it would send or stop may be what the session does
     * not need. `doing` says what in a few words ("message", "stop").
     */
    #requireLooked(pipId: ConversationId, sessionId: number, doing: string): void {
        const at = this.#checked.get(`${String(pipId)}:${String(sessionId)}`);

        if (at === undefined || Date.now() - at > CHECKED_FOR_MS) {
            throw new Error(
                `Check /s/${String(sessionId)} first with session_read (a few entries may be enough): see what it is doing now, and ${doing} it only if it needs that.`,
            );
        }
    }

    async #personsModel(pipId: ConversationId, user: User, spec: string) {
        return resolvePersonsModel(this.#app, pipId, user, spec);
    }

    async #requireNoModelChoice(pipId: ConversationId, user: User, text: string): Promise<void> {
        return requireNoModelChoice(this.#app, pipId, user, text);
    }

    /** A session's state now, in a few words, for the results of PiP's tools that act on it. */
    async status(pipId: ConversationId, sessionId: number): Promise<string> {
        const app = this.#app;
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);
        const meta = app.sessionMeta(id)!;
        // Messages not taken yet, PiP's just now among them: a session about to start is not idle.
        const waiting = (await app.harness.snapshot(InboxDoc, id, context))?.items.length ?? 0;
        const state = app.approvals
            .all()
            .some((request) => app.rootOf(request.conversationId) === id)
            ? "needs approval"
            : app.isBusy(id)
              ? "working"
              : waiting > 0
                ? "about to start"
                : "idle";

        return `/s/${String(sessionId)} now: ${state}${waiting > 0 ? `, ${String(waiting)} message${waiting === 1 ? "" : "s"} waiting` : ""}${meta.archived === true ? ", archived" : ""}, last active ${ago(meta.updatedAt, Date.now())}.`;
    }

    // ─── What PiP's tools do ────────────────────────────────────────────────

    /** The sessions PiP's person can see, newest first. */
    sessions(
        pipId: ConversationId,
        filter: { query?: string; state?: string; archived?: boolean; limit?: number } = {},
    ): { sessions: PipSession[]; more: number; folders: string[] } {
        const app = this.#app;
        const words = (filter.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const all = app.sessions().map((session): PipSession => {
            const counts = session.subagents;

            return {
                id: session.id,
                title: session.title ?? "New session",
                state: session.waiting ? "needs approval" : session.busy ? "working" : "idle",
                folder: homePath(app.cwdOf(session.id as unknown as ConversationId)),
                archived: session.archived === true,
                ...(session.model === undefined ? {} : { model: session.model }),
                ...(session.worktree === undefined ? {} : { branch: session.worktree.branch }),
                updatedAt: session.updatedAt,
                ...(counts === undefined
                    ? {}
                    : {
                          // "2 failed (1 dismissed)": failures a person dealt with need nobody now.
                          subagents: Object.entries(counts)
                              .filter(
                                  ([kind, count]) =>
                                      kind !== "dealt" && typeof count === "number" && count > 0,
                              )
                              .map(
                                  ([kind, count]) =>
                                      `${String(count)} ${kind}${kind === "failed" && counts.dealt !== undefined ? ` (${String(counts.dealt)} dismissed)` : ""}`,
                              )
                              .join(", "),
                      }),
            };
        });
        const folders = [
            ...new Set(all.filter((each) => !each.archived).map((each) => each.folder)),
        ];
        const matching = all.filter(
            (session) =>
                (filter.archived === true ? session.archived : !session.archived) &&
                (filter.state === undefined || session.state === filter.state) &&
                words.every((word) =>
                    `${session.title} ${session.folder} ${session.branch ?? ""}`
                        .toLowerCase()
                        .includes(word),
                ),
        );
        const limit =
            filter.limit !== undefined && Number.isFinite(filter.limit)
                ? Math.max(1, Math.min(Math.round(filter.limit), 100))
                : 25;

        return {
            sessions: matching.slice(0, limit),
            more: Math.max(0, matching.length - limit),
            folders: folders.slice(0, 12),
        };
    }

    async read(pipId: ConversationId, sessionId: number, entries = 40, from = 0): Promise<string> {
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        this.#looked(pipId, id);

        return readPipSession(this.#app, id, sessionId, entries, from);
    }

    /**
     * Start a session for PiP's person, in a folder (the default one when absent), with a model only when its person
     * named it. Its first message goes with `send`, so a replayed call that made the session sends it once; it is checked
     * here first (`message`), so a message that names a model nobody chose leaves no session behind.
     */
    async start(
        pipId: ConversationId,
        request: {
            folder?: string;
            repo?: string;
            title?: string;
            worktree?: boolean;
            model?: string;
            message?: string;
        },
    ): Promise<ConversationId> {
        const app = this.#app;
        const user = this.#person(pipId);
        // Before anything is made: a model that is not there, or that nobody chose, leaves no session behind.
        const model =
            request.model === undefined
                ? undefined
                : await this.#personsModel(pipId, user, request.model);

        await this.#requireNoModelChoice(
            pipId,
            user,
            `${request.title ?? ""}\n${request.message ?? ""}`,
        );

        if (request.folder !== undefined && request.repo !== undefined) {
            throw new Error("Give a folder or a repository, not both.");
        }

        this.#count(user, "start", STARTS_PER_HOUR);
        const folder =
            request.repo === undefined ? request.folder : await this.checkout(pipId, request.repo);
        const { id } = await app.commands.createSession(
            user,
            {
                ...(folder === undefined ? {} : { cwd: folder }),
                ...(request.title === undefined ? {} : { title: request.title }),
                worktree: request.worktree === true,
            },
            { projectDefaults: model === undefined },
        );

        if (model !== undefined) {
            await app.commands.configure(id, user, { model });
        }

        // PiP made it, and knows what it is doing: nothing yet.
        this.#looked(pipId, id);

        return id;
    }

    /**
     * Send a session a message for PiP's person: queued behind its work, or steering it. Once for a key: a replayed call
     * finds the message it sent.
     */
    async send(
        pipId: ConversationId,
        sessionId: number,
        message: string,
        steer: boolean,
        key: string,
        options: { started?: boolean } = {},
    ): Promise<{ requestId: string }> {
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        return {
            requestId: await this.#submit(id, user, message, key, steer, async () => {
                // The first message of a session the same call started (`started`) needs no look, there being nothing to
                // see, and was checked for model names as the session started.
                if (options.started !== true) {
                    this.#requireLooked(pipId, sessionId, "message");
                    await this.#requireNoModelChoice(pipId, user, message);
                }
            }),
        };
    }

    // ─── GitHub ─────────────────────────────────────────────────────────────

    /**
     * Where PiP's person works on a GitHub repository: the checkout a session they started works in (its `origin` is
     * the repository), or else a clone, made now, in the data folder's `repos/`. Only their own sessions' folders: one
     * a guest made could hold the guest's instructions (an AGENTS.md). Only a repository gh's account can push to:
     * someone else's would bring its own instructions into a session that can run commands. A clone is made beside its
     * place and moved there once complete, so a clone cut off midway is never taken for one.
     */
    async checkout(pipId: ConversationId, repo: string): Promise<string> {
        const user = this.#person(pipId);

        return this.#checkout.checkout(user, repo);
    }

    /** Watch a session's pull request for PiP's person: its branch's, or `pr` (a number, address, or owner/name#12). */
    async watchPr(
        pipId: ConversationId,
        sessionId: number,
        pr: string | undefined,
        key: string,
        // The tool call's own: stopped, it counts nothing and saves no watch.
        callContext: Context = context,
    ) {
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        // A replayed call finds the watch it started; anything else is looked at first.
        if ((await this.#app.watches.get(id))?.key !== key) {
            this.#requireLooked(pipId, sessionId, "watch a pull request from");
        }

        callContext.abortSignal?.throwIfAborted();
        // Counted even when refused: it asked GitHub, which the hourly count also keeps in bounds.
        this.#count(user, "act", ACTIONS_PER_HOUR);

        return this.#app.watches.start(
            id,
            user.id,
            {
                ...(pr === undefined || pr.trim() === "" ? {} : { pr }),
                byPi: true,
                key,
            },
            callContext,
        );
    }

    /** A session's PR watch, or stopping it. */
    async prWatch(pipId: ConversationId, sessionId: number, stop: boolean) {
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        if (stop) {
            this.#requireLooked(pipId, sessionId, "stop the PR watch of");
        }

        return stop ? this.#app.watches.stop(id) : this.#app.watches.get(id);
    }

    /** Watch a repository for PiP's person: what happens there comes to PiP, or to session `to`. */
    async addRepoWatch(
        pipId: ConversationId,
        request: Omit<RepoWatchRequest, "target" | "byPi" | "key"> & { to?: number },
        key: string,
        // The tool call's own: stopped, it counts nothing and saves no watch.
        callContext: Context = context,
    ): Promise<RepoWatchView> {
        const user = this.#person(pipId);
        const { to, ...rest } = request;

        // Strangers' issues and pull requests are let in by a person, in the hooks sheet, never by PiP.
        if (rest.anyone === true) {
            throw new Error(
                "Only your person can let a watch take issues and pull requests from anyone: ask them to turn it on in Menu → Webhooks and watches once the watch is made.",
            );
        }

        const target = to === undefined ? pipId : this.#session(pipId, user, to);

        // What each event will have done: no model in it that its person did not name.
        await this.#requireNoModelChoice(pipId, user, rest.instructions ?? "");

        callContext.abortSignal?.throwIfAborted();
        // Counted even when refused: it asked GitHub, which the hourly count also keeps in bounds.
        this.#count(user, "act", ACTIONS_PER_HOUR);

        return this.#app.repoWatches.add(user, { ...rest, target, byPi: true, key }, callContext);
    }

    /** PiP's person's repository watches, each with where it sends. */
    async repoWatches(pipId: ConversationId): Promise<(RepoWatchView & { to: string })[]> {
        const app = this.#app;
        const user = this.#person(pipId);

        return (await app.repoWatches.list(user))
            .filter((watch) => watch.by === user.id)
            .map((watch) => ({
                ...watch,
                to:
                    watch.target === Number(pipId)
                        ? "you"
                        : `session ${watch.target} (${quoted(app.sessionMeta(watch.target as unknown as ConversationId)?.title ?? "untitled", 80)})`,
            }));
    }

    async removeRepoWatch(pipId: ConversationId, id: string): Promise<RepoWatchView> {
        return this.#app.repoWatches.remove(this.#person(pipId), id);
    }

    /** Stop a session's run. */
    async stop(pipId: ConversationId, sessionId: number): Promise<boolean> {
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        this.#requireLooked(pipId, sessionId, "stop");
        const busy = this.#app.isBusy(id);

        await this.#app.commands.abort(id, this.#through(user));

        return busy;
    }

    /** Archive a session, or bring it back. Gives how many repeating schedules keep running in it. */
    async archive(
        pipId: ConversationId,
        sessionId: number,
        archived: boolean,
    ): Promise<{ repeating: number }> {
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        // Bringing one back hides nothing; archiving it hides what may still need its person.
        if (archived && this.#app.sessionMeta(id)?.archived !== true) {
            this.#requireLooked(pipId, sessionId, "archive");
        }

        return this.#app.commands.updateSession(id, this.#through(user), { archived });
    }

    /** The calls waiting for approval in the sessions PiP's person can see. */
    approvals(pipId: ConversationId) {
        const app = this.#app;
        const user = this.#person(pipId);

        return app.approvals
            .all()
            .filter((request) => app.canSee(user, request.conversationId))
            .map((request) => {
                const root = app.rootOf(request.conversationId);

                return {
                    id: request.id,
                    session: Number(root),
                    // Written by the session's Pi or people: quoted, as data.
                    title: quoted(app.sessionMeta(root)?.title ?? "New session"),
                    subagent: root !== request.conversationId,
                    tool: request.tool,
                    subject: quoted(request.subject, 300),
                    reason: quoted(request.reason, 200),
                };
            });
    }

    /** Deny a waiting call. PiP never allows one: that stays a person's decision. */
    async deny(pipId: ConversationId, approvalId: string): Promise<boolean> {
        const user = this.#person(pipId);

        return this.#app.answerApproval(approvalId, false, this.#through(user));
    }

    /** A session's scheduled messages; or one set up there, for PiP's person, marked as sent through PiP. */
    async schedules(pipId: ConversationId, sessionId: number) {
        const user = this.#person(pipId);

        return this.#app.schedules.list(this.#session(pipId, user, sessionId));
    }

    async schedule(
        pipId: ConversationId,
        sessionId: number,
        when: string,
        message: string,
        key: string,
        // The tool call's own: stopped, it counts nothing and saves no schedule.
        callContext: Context = context,
    ) {
        const app = this.#app;
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        // A replayed call finds the schedule it made; a new one is for a session PiP looked at, naming no model nobody
        // chose.
        if (!(await app.schedules.list(id)).some((item) => item.key === key)) {
            this.#requireLooked(pipId, sessionId, "schedule messages in");
            await this.#requireNoModelChoice(pipId, user, message);
        }

        callContext.abortSignal?.throwIfAborted();

        // A schedule is work to come, counted like a message.
        return this.countSchedule(
            id,
            key,
            () =>
                app.schedules.add(
                    id,
                    {
                        when,
                        text: `[via ${PIP_NAME}] ${message}`,
                        requestedBy: user.id,
                        key,
                    },
                    callContext,
                ),
            user,
        );
    }

    async cancelSchedule(pipId: ConversationId, sessionId: number, scheduleId: string) {
        const app = this.#app;
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);

        this.#requireLooked(pipId, sessionId, "cancel schedules in");

        return app.schedules.cancel(id, scheduleId);
    }

    /**
     * Report to PiP when a session's run ends: the answer to the message PiP sent under `requestId`, or, without one,
     * what the session says once its run ends. A session that is idle now, with no message to wait for, is answered at
     * once in `now`, rather than by a report: a report starts a run of PiP's. `key` makes the follow once, however
     * often its call runs, also after it reported.
     */
    async follow(
        pipId: ConversationId,
        sessionId: number,
        requestId: string | undefined,
        key: string,
    ): Promise<{ now?: string }> {
        const app = this.#app;
        const user = this.#person(pipId);
        const id = this.#session(pipId, user, sessionId);
        const title = app.sessionMeta(id)?.title ?? "New session";

        if (requestId === undefined && !app.isBusy(id)) {
            const now = await this.#lastWords(id, title, "is idle");

            this.#looked(pipId, id);

            return { now };
        }

        // Following a run of its own (no message of PiP's to wait for) is for a session PiP looked at: a report starts a
        // run of PiP's. A replayed call finds the follow it made.
        if (
            requestId === undefined &&
            (await app.harness.snapshot(FollowsDoc, pipId, context))?.items[key] === undefined
        ) {
            this.#requireLooked(pipId, sessionId, "follow");
        }

        await app.harness.commit(async (tx) => {
            const follows = (await tx.doc(FollowsDoc, pipId)).items;

            if (follows[key] !== undefined) {
                return;
            }

            // Forget follows that reported long ago, and any whose task ended without saying so. Reads first: a commit
            // reads the tables only before it writes one.
            const now = Date.now();
            const forget: string[] = [];

            for (const [each, follow] of Object.entries(follows)) {
                if (follow.doneAt !== undefined) {
                    if (now - follow.doneAt > FOLLOW_MEMORY_MS) {
                        forget.push(each);
                    }

                    continue;
                }

                const status = (await tx.task(follow.taskId as never))?.state.status;

                if (status === undefined || status === "terminal") {
                    forget.push(each);
                }
            }

            for (const each of forget) {
                delete follows[each];
            }

            if (
                Object.values(follows).filter((each) => each.doneAt === undefined).length >=
                MAX_FOLLOWS
            ) {
                throw new Error(
                    `You follow ${String(MAX_FOLLOWS)} runs already; wait for some to report.`,
                );
            }

            this.#count(user, "act", ACTIONS_PER_HOUR);
            const taskId = await tx.createTask(
                this.task,
                {
                    sessionId: id,
                    userId: user.id,
                    title,
                    ...(requestId === undefined ? {} : { requestId }),
                },
                { ownership: { kind: "conversation" }, background: true, conversationId: pipId },
            );

            follows[key] = { taskId: Number(taskId), session: sessionId, at: now };
        }, context);

        return {};
    }

    /**
     * Whether a session's person hears of its run's end from their PiP: a live follow waits on it, or one reported just
     * now. Its own "Pi finished" would say the same twice. Not while PiP is off or a spend limit holds it back: its
     * report would then start no run, and push nothing.
     */
    async reportsOn(sessionId: ConversationId, userId: string): Promise<boolean> {
        const app = this.#app;
        const user = app.config.userById(userId);
        const pip = this.idOf(userId);

        if (
            user === undefined ||
            pip === undefined ||
            !this.available(user) ||
            app.spend.heldBack(pip, userId) !== undefined
        ) {
            return false;
        }

        const now = Date.now();
        const follows = Object.values(
            (await app.harness.snapshot(FollowsDoc, pip, context))?.items ?? {},
        ).filter((follow) => follow.session === Number(sessionId));

        if (
            follows.some(
                (follow) =>
                    follow.doneAt !== undefined && now - follow.doneAt < REPORTED_JUST_NOW_MS,
            )
        ) {
            return true;
        }

        const waiting = follows.filter((follow) => follow.doneAt === undefined);
        let live = false;

        if (waiting.length > 0) {
            // Only a follow whose task still runs reports: one that faulted, or is gone, never will.
            await app.harness.commit(async (tx) => {
                for (const follow of waiting) {
                    const status = (await tx.task(follow.taskId as never))?.state.status;

                    live ||= status !== undefined && status !== "terminal";
                }
            }, context);
        }

        return live;
    }

    /** What PiP's person does through PiP, so activity lines and decisions say so. */
    #through(user: User): User {
        return { ...user, name: `${user.name} via ${PIP_NAME}` };
    }

    // ─── Follows ────────────────────────────────────────────────────────────

    /** A session's last words, for PiP: how its run ended, and Pi's last answer, fenced. */
    async #lastWords(id: ConversationId, title: string, state: string): Promise<string> {
        const name = `${quoted(title, 80)} (/s/${String(id)})`;
        // A run that failed with no answer of its own (its compaction failed) left the answer before it as the last:
        // the failure is what came of the run, not that answer.
        const failure = this.#app.runFailure(id);

        if (failure !== undefined) {
            return `${name} stopped with an error: ${snippet(failure, 300)}`;
        }

        const page = await (await this.#app.conversation(id)).entries({}, 16, undefined, context);
        const last = page.items
            .map((entry) => projectEntry(entry))
            .find((entry) => entry?.kind === "assistant");

        if (last?.kind !== "assistant") {
            return `${name} ${state}, with no answer from Pi yet.`;
        }

        if (last.stopReason === "aborted") {
            return `${name} was stopped.`;
        }

        if (last.error !== undefined) {
            return `${name} stopped with an error: ${snippet(last.error, 300)}`;
        }

        const text = last.blocks
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n");

        const part = answerPart(text.trim(), 0, id);
        const outcome =
            state === "finished" ? await this.#outcomeNote(id, last.id, text, last.stopReason) : "";

        return `${name} ${state}. Pi's last answer:\n${fenced(part.text)}${part.note === undefined ? "" : `\n${part.note}`}${outcome}`;
    }

    async #outcomeNote(
        id: ConversationId,
        answerId: number,
        text: string,
        stopReason: string | undefined,
    ): Promise<string> {
        const label =
            stopReason === "stop"
                ? await this.#app.classifyRunOutcome(id, answerId, text)
                : undefined;

        return label === undefined ? "" : `\nReported outcome: ${label}.`;
    }

    /**
     * Wait for the session's run to end, then go on to report what came of it. A follow that cannot wait (the session
     * is gone, a read fails) reports that instead, so PiP is never left waiting for nothing.
     */
    async #wait(input: FollowInput, runtime: FollowRuntime, context: Context): Promise<void> {
        let text: string;

        try {
            text = await this.#outcome(input, runtime, context);
        } catch (error) {
            // Stopped or closing: not a failure to report. The abort, or the next process, takes it from here.
            if (runtime.signal.aborted) {
                throw error;
            }

            text = `Could not follow ${quoted(input.title, 80)} (/s/${String(input.sessionId)}): ${snippet(describe(error), 300)}`;
        }

        await runtime.commit(
            () =>
                ({
                    status: "running",
                    checkpoint: { phase: "report", text: `${REPORT_HEAD}${text}` },
                }) as const,
            context,
        );
    }

    /** What came of the run PiP follows, once it ended. */
    async #outcome(input: FollowInput, runtime: FollowRuntime, context: Context): Promise<string> {
        const session = await runtime.conversation(input.sessionId, context);
        const name = `${quoted(input.title, 80)} (/s/${String(input.sessionId)})`;

        if (session === undefined) {
            return `${name} is gone.`;
        }

        if (input.requestId === undefined) {
            await session.waitForIdle(context);

            return this.#lastWords(input.sessionId, input.title, "finished");
        }

        const requestId = input.requestId;
        let known = false;

        await runtime.commit(async (tx) => {
            known = (await tx.submissionByRequest(input.sessionId, requestId)) !== undefined;

            return undefined;
        }, context);

        if (!known) {
            return `Your message to ${name} never arrived.`;
        }

        // The submission PiP made: a request id already known finds it without sending anything.
        const submission = await session.submit({ type: "input", content: "", requestId }, context);
        const { settled, withdrawn } = await waitOrWithdrawWhenIdle(
            await runtime.watchDoc(LiveDoc, input.sessionId, context),
            submission,
            context,
        );

        if (settled.status === "unanswered") {
            return withdrawn
                ? `${name} went idle without taking your message; send it again if it still matters.`
                : settled.reason === "aborted"
                  ? `${name} was stopped before it answered your message.`
                  : `${name} could not answer your message: ${snippet(String(settled.detail ?? settled.reason), 300)}`;
        }

        if (settled.type !== "input") {
            return `${name} took your message.`;
        }

        const answerId = settled.answer;
        let message: AssistantMessage | undefined;

        await runtime.commit(async (tx) => {
            message = (await tx.entry(AssistantEntry, answerId))?.model?.[0] as
                AssistantMessage | undefined;

            return undefined;
        }, context);

        const answer = message as AssistantMessage | undefined;
        const text = textOf(answer);
        const part = answerPart(text, 0, input.sessionId);
        const outcome = await this.#outcomeNote(
            input.sessionId,
            Number(answerId),
            text,
            answer?.stopReason,
        );

        return `${name} answered your message:\n${fenced(part.text || "(no text)")}${part.note === undefined ? "" : `\n${part.note}`}${outcome}`;
    }

    /** Mark this follow as reported in PiP's list, where it stays a while so a replayed call does not follow again. */
    async #settleFollow(tx: Tx, pipId: ConversationId, taskId: number): Promise<void> {
        const follows = (await tx.doc(FollowsDoc, pipId)).items;

        for (const follow of Object.values(follows)) {
            if (follow.taskId === taskId && follow.doneAt === undefined) {
                follow.doneAt = Date.now();
            }
        }
    }

    /**
     * Give PiP the report: as a message that it answers, or, while a spend limit holds work back, as a note it sees with
     * its next message. Either way under a request id of its own, so a restart does not send it twice.
     */
    async #report(
        input: FollowInput,
        text: string,
        runtime: FollowRuntime,
        context: Context,
    ): Promise<void> {
        const pipId = runtime.conversationId;

        // PiP turned off keeps its follows: a report waits until it is on again, as its schedules, watches, and hooks
        // do, so no run starts in its conversation without its rules and tools.
        const person = this.#app.steeringUser(pipId, input.userId);
        const canReport = () =>
            this.#app.steeringUser(input.sessionId, input.userId) !== undefined &&
            this.ownerOf(pipId) === input.userId;

        if (person === undefined || !canReport()) {
            return runtime.commit(async (tx) => {
                await this.#settleFollow(tx, pipId, Number(runtime.taskId));

                return finished;
            }, context);
        }

        if (!this.available(person)) {
            return runtime.sleepUntil(
                runtime.now() + this.holdMs,
                { phase: "report", text },
                context,
            );
        }

        const pip = await this.#app.harness.conversation(pipId, context);
        const requestId = requestFor(input.userId, `pip-report-${String(runtime.taskId)}`);

        // The report says what the session did: PiP has looked at it.
        this.#looked(pipId, input.sessionId);

        if (pip !== undefined && canReport()) {
            let off = false;

            try {
                // A Stop of PiP under way would withdraw a report that goes in now, and the follow is settled after it:
                // the report waits for the Stop (`RunQueue.gate`), and goes in after it. What it checked before is
                // asked again in the commit, as the Stop can take a while: PiP turned off, the session gone, a limit.
                await afterStops(
                    () =>
                        this.#app.harness.commit(async (tx) => {
                            const now = this.#app.steeringUser(pipId, input.userId);

                            if (now === undefined || !canReport()) {
                                return;
                            }

                            if (!this.available(now)) {
                                off = true;

                                return;
                            }

                            if (this.#app.spend.heldBack(pipId, input.userId) !== undefined) {
                                await pip.admit(tx, {
                                    type: "write",
                                    entry: {
                                        kind: NOTE_ENTRY,
                                        data: { text, by: "pip", name: PIP_NAME },
                                        model: [
                                            {
                                                role: "user",
                                                content: [{ type: "text", text }],
                                                timestamp: Date.now(),
                                            },
                                        ],
                                    },
                                    requestId,
                                });

                                return;
                            }

                            await this.#app.commands.gate(tx, pipId);
                            await pip.admit(tx, {
                                type: "input",
                                content: text,
                                whenBusy: "followUp",
                                requestId,
                            });
                        }, context),
                    context,
                );
            } catch (error) {
                // A close or an abort ends the task here, the follow kept: it reports once the server is back.
                if (context.abortSignal?.aborted === true || this.#app.isClosingError(error)) {
                    throw error;
                }

                runtime.report(new Error(`PiP's report was not delivered: ${describe(error)}`));
            }

            if (off) {
                return runtime.sleepUntil(
                    runtime.now() + this.holdMs,
                    { phase: "report", text },
                    context,
                );
            }
        }

        await runtime.commit(async (tx) => {
            await this.#settleFollow(tx, pipId, Number(runtime.taskId));

            return finished;
        }, context);
    }
}
