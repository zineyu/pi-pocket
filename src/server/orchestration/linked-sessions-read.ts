/**
 * Family listing, activity snapshots, same-file change tracking, and transcript reading for `LinkedSessions`.
 */
import { resolve } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type AgentState,
    type Conversation,
    type ConversationId,
    type EntryId,
    type Harness,
    LiveDoc,
} from "@earendil-works/pi-durable";
import type { User } from "../kernel/config.ts";
import type { HiddenValues } from "../conversation/hidden.ts";
import type { LinkedActivity, LinkedSession } from "../extension-host/host.ts";
import type { RequestActor } from "../extension-host/extension-request.ts";
import {
    type BackgroundTask,
    LinkedSessionPeersDoc,
    type RunStop,
    type SessionMeta,
} from "../docs.ts";
import { AppError } from "../kernel/errors.ts";
import { callTimeoutMs, progressOf, recentWork, waitingOn } from "./stall-facts.ts";
import {
    CHANGED_MS,
    INVISIBLE,
    MAX_ETA_MINUTES,
    MAX_READ_SLICE,
    MAX_STEP,
    placeOf,
    trim,
} from "./linked-sessions-core.ts";

const context = BACKGROUND_CONTEXT;

export interface LinkedSessionsReadDeps {
    readonly approvals: { forConversation(id: ConversationId): readonly unknown[] };
    readonly attribution: { requesterOf(id: ConversationId): string | undefined };
    readonly background: { list(id: ConversationId): Promise<readonly BackgroundTask[]> };
    readonly commands: {
        abort(
            id: ConversationId,
            user: User,
            options?: { by?: "deadline" | "lead" | "person"; note?: string },
        ): Promise<{ withdrawn: number }>;
    };
    readonly harness: Pick<Harness, "commit" | "snapshot">;
    readonly hidden: Pick<HiddenValues, "replace">;
    readonly limits: { waits(): readonly { conversationId: number }[] };
    agentState(id: ConversationId): Promise<AgentState | undefined>;
    backgroundCount(id: ConversationId): number;
    canSee(user: User, id: ConversationId): boolean;
    conversation(id: ConversationId): Promise<Conversation>;
    cwdOf(id: ConversationId): string;
    inboxCount(id: ConversationId): number;
    isBusy(id: ConversationId): boolean;
    isIsolatedConversation(id: ConversationId): boolean;
    linkedFamilyIds(source: ConversationId, user: User): number[];
    now(): number;
    requireSee(user: User, id: ConversationId): void;
    runAt(id: ConversationId): number | undefined;
    runFailure(id: ConversationId): string | undefined;
    runStop(id: ConversationId): RunStop | undefined;
    scheduleRoom(id: ConversationId): void;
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
        background?: number;
        worktree?: { branch: string; path: string };
        linkedFrom?: { id: number; by?: string };
        step?: SessionMeta["step"];
        failure?: string;
        stopped?: RunStop;
    }[];
    setStep(id: ConversationId, step: SessionMeta["step"]): void;
    steeringUser(id: ConversationId, userId?: string): User | undefined;
    stopToolCall(id: ConversationId, callId: string): Promise<boolean>;
    workspaceScheme(cwd: string): string | undefined;
    stopToolCall(id: ConversationId, callId: string): Promise<boolean>;
    waitingForPerson(id: ConversationId): boolean;
}

export class LinkedSessionsRead {
    readonly #app: LinkedSessionsReadDeps;
    readonly #person: (source: ConversationId, by?: string) => User;
    readonly #addresses: (
        source: ConversationId,
        targets: readonly number[],
        actor?: RequestActor,
    ) => Promise<Map<number, string>>;
    readonly #address: (
        source: ConversationId,
        target: number,
        actor?: RequestActor,
    ) => Promise<string>;
    readonly #leads: (source: ConversationId, target: ConversationId) => boolean;
    readonly #changes = new Map<string, { id: ConversationId; at: number }>();
    readonly #noted = new Map<string, { at: number }>();

    constructor(
        app: LinkedSessionsReadDeps,
        person: (source: ConversationId, by?: string) => User,
        addresses: (
            source: ConversationId,
            targets: readonly number[],
            actor?: RequestActor,
        ) => Promise<Map<number, string>>,
        address: (source: ConversationId, target: number, actor?: RequestActor) => Promise<string>,
        leads: (source: ConversationId, target: ConversationId) => boolean,
    ) {
        this.#app = app;
        this.#person = person;
        this.#addresses = addresses;
        this.#address = address;
        this.#leads = leads;
    }

    async activity(source: ConversationId): Promise<LinkedActivity[]> {
        const app = this.#app;
        const led = this.family(source, this.#person(source)).filter(
            (each) =>
                each.busy === true && this.#leads(source, each.id as unknown as ConversationId),
        );
        const addresses = await this.#addresses(
            source,
            led.map((each) => each.id),
        );
        const found: LinkedActivity[] = [];

        for (const each of led) {
            const id = each.id as unknown as ConversationId;
            const live = await app.harness.snapshot(LiveDoc, id, context);

            if (live?.run === undefined) {
                continue;
            }

            // Waiting for a person to allow a call, or for a provider's limit to clear, is no stall; it is still at work.
            if (
                app.approvals.forConversation(id).length > 0 ||
                app.limits.waits().some((wait) => wait.conversationId === Number(id))
            ) {
                found.push({
                    address: addresses.get(each.id)!,
                    progress: "",
                    waiting: "an approval or a limit",
                    paused: true,
                });
                continue;
            }

            const on = waitingOn(live);
            // A value the owner hid never goes to a classifier either.
            const hide = (text: string) => app.hidden.replace(text, id);
            const { at, timeoutMs, recent } = await app.harness.commit(async (tx) => {
                const page = await tx.scanEntries({ conversationId: id, order: "descending" }, 20);
                const messages = page.items.flatMap((entry) => entry.model ?? []);
                const times = messages
                    .map((message) => message.timestamp)
                    .filter((time) => typeof time === "number" && Number.isFinite(time));

                return {
                    at: times.length === 0 ? undefined : Math.max(...times),
                    timeoutMs:
                        on.callId === undefined ? undefined : callTimeoutMs(messages, on.callId),
                    recent: recentWork(messages, live, hide),
                };
            }, context);

            found.push({
                address: addresses.get(each.id)!,
                progress: progressOf(live),
                recent,
                ...(at === undefined ? {} : { at }),
                waiting: on.what,
                ...(on.callId === undefined
                    ? { run: Number(live.run.taskId) }
                    : { callId: on.callId }),
                ...(timeoutMs === undefined ? {} : { timeoutMs }),
            });
        }

        return found;
    }

    /**
     * Stop one stuck call of a session `source` leads, by its address; its run goes on. With no `callId`, stop the run
     * itself while it is still the task `run` that `activity` saw stuck: its lead hears that it made no progress for
     * `quiet`. False: no such call or run.
     */
    async stopCall(
        source: ConversationId,
        request: { to: string; callId?: string; run?: number; quiet?: string },
    ): Promise<boolean> {
        const peers =
            (await this.#app.harness.snapshot(LinkedSessionPeersDoc, source, context))?.peers ?? {};
        const target = Object.hasOwn(peers, request.to) ? peers[request.to] : undefined;

        const by = this.#app.attribution.requesterOf(source);

        if (
            target === undefined ||
            !this.#leads(source, target as unknown as ConversationId) ||
            !this.#app.steeringUser(source, by) ||
            !this.#app.steeringUser(target as unknown as ConversationId, by)
        ) {
            return false;
        }

        const id = target as unknown as ConversationId;

        if (request.callId !== undefined) {
            return this.#app.stopToolCall(id, request.callId);
        }

        const live = await this.#app.harness.snapshot(LiveDoc, id, context);

        if (live?.run === undefined || Number(live.run.taskId) !== request.run) {
            return false;
        }

        await this.#app.commands.abort(id, this.#app.steeringUser(id, by)!, {
            by: "deadline",
            ...(request.quiet === undefined ? {} : { note: request.quiet }),
        });

        return true;
    }

    /**
     * Note that `source` changed the file at `path` with `edit` or `write`. Returns the other member of its team that
     * changed the same file in the last hour, by `source`'s address for it: once for each file and pair, and only one
     * that the person Pi works for sees in this family; its title only when all who see `source` see it too. Paths count
     * from the top folder of their repository, so two worktrees of one repository match. Kept in memory: a restart
     * forgets older changes.
     */
    async changed(
        source: ConversationId,
        path: string,
    ): Promise<{ address: string; title?: string; at: number } | undefined> {
        const app = this.#app;
        const meta = app.sessionMeta(source);
        const cwd = app.cwdOf(source);

        if (meta === undefined || app.workspaceScheme(cwd) !== undefined) {
            return undefined;
        }

        const key = `${String(meta.linkedFrom?.id ?? source)}:${placeOf(resolve(cwd, path))}`;
        const now = app.now();
        const last = this.#changes.get(key);

        // Newest last, so `trim` drops the oldest first.
        this.#changes.delete(key);
        this.#changes.set(key, { id: source, at: now });
        trim(this.#changes, now);
        trim(this.#noted, now);

        const pair = `${key}:${String(source)}:${String(last?.id)}`;

        if (
            last === undefined ||
            last.id === source ||
            now - last.at > CHANGED_MS ||
            this.#noted.has(pair)
        ) {
            return undefined;
        }

        const user = this.#person(source);

        if (!this.inFamily(source, Number(last.id), user)) {
            return undefined;
        }

        this.#noted.set(pair, { at: now });

        return {
            address: await this.#address(source, Number(last.id)),
            title: app.sessionMeta(last.id)?.title ?? "New session",
            at: last.at,
        };
    }

    /** Record that `source` changed `path` (for committed worktree files, including `bash` edits) without consuming `#noted`. */
    recordChanged(source: ConversationId, path: string): void {
        const app = this.#app;
        const meta = app.sessionMeta(source);
        const cwd = app.cwdOf(source);

        if (meta === undefined || app.workspaceScheme(cwd) !== undefined) {
            return;
        }

        const key = `${String(meta.linkedFrom?.id ?? source)}:${placeOf(resolve(cwd, path))}`;
        const now = app.now();

        this.#changes.delete(key);
        this.#changes.set(key, { id: source, at: now });
        trim(this.#changes, now);
    }

    /**
     * Store the step that `source` says it is at, as one line of `MAX_STEP` characters at most, with `eta`, the minutes
     * left when it knows them, as a time. Kept in volatile memory on the app (cleared on run end) so `team step`
     * never bloats or rewrites `SessionsDoc`.
     */
    async step(source: ConversationId, request: { text: string; eta?: number }): Promise<void> {
        const app = this.#app;
        // A session where Pi works for someone who may still steer it, as for every other call here.
        const given = request as { text?: unknown; eta?: unknown } | undefined;
        const line = String(given?.text ?? "")
            .replace(/\s+/g, " ")
            .replace(INVISIBLE, "")
            .replace(/ {2,}/g, " ")
            .trim();
        // Cut by characters, not UTF-16 units: no half of a pair is stored.
        const text = Array.from(line).slice(0, MAX_STEP).join("").trim();
        const eta = given?.eta;

        this.#person(source);

        if (text === "") {
            throw new AppError("invalid", "A step needs one line of text.");
        }

        if (
            eta !== undefined &&
            (typeof eta !== "number" || !Number.isFinite(eta) || eta < 0 || eta > MAX_ETA_MINUTES)
        ) {
            throw new AppError(
                "invalid",
                `eta is the minutes left: a number from 0 to ${String(MAX_ETA_MINUTES)}.`,
            );
        }

        const meta = app.sessionMeta(source);

        if (meta === undefined || meta.pip !== undefined) {
            throw new AppError("not_found", "Only a session in the list has a step.");
        }

        const at = app.now();

        app.setStep(source, {
            text,
            at,
            ...(eta === undefined ? {} : { eta: at + Math.round(eta * 60_000) }),
        });
    }

    /** What `source` is in a team, for its prompt (`LinkedSessionsApi.role`). */
    role(source: ConversationId): "lead" | "worker" | "isolated" {
        if (this.#app.isIsolatedConversation(source)) {
            return "isolated";
        }

        return this.#app.sessionMeta(source)?.linkedFrom === undefined ? "lead" : "worker";
    }

    /** Only visible sessions connect a family. Names show only when the source's whole audience sees them. */
    async list(source: ConversationId): Promise<LinkedSession[]> {
        const peers = this.family(source, this.#person(source)).filter(
            (each) => each.id !== Number(source),
        );
        const addresses = await this.#addresses(
            source,
            peers.map((each) => each.id),
        );

        return Promise.all(
            peers.map(async (each) => {
                const id = each.id as unknown as ConversationId;

                return {
                    address: addresses.get(each.id)!,
                    title: each.title,
                    cwd: each.cwd,
                    busy: each.busy,
                    archived: each.archived,
                    ...(each.failed === undefined ? {} : { failed: each.failed }),
                    ...(await this.#state(id, each)),
                };
            }),
        );
    }

    /** What a lead reads of a team member's state beyond busy and failed: why it stopped, what waits, what runs. */
    async #state(
        id: ConversationId,
        each: { busy?: boolean; waiting?: boolean; jobs?: number },
    ): Promise<Partial<LinkedSession>> {
        const app = this.#app;
        const stopped = app.runStop(id);
        const queued = app.inboxCount(id);
        const live = each.busy === true ? await app.harness.snapshot(LiveDoc, id, context) : null;
        const since = each.busy === true ? app.runAt(id) : undefined;

        return {
            ...(stopped === undefined ? {} : { stopped }),
            ...(each.waiting === true ? { waiting: true as const } : {}),
            ...(queued === 0 ? {} : { queued }),
            ...((each.jobs ?? 0) === 0 ? {} : { jobs: each.jobs }),
            ...(typeof since === "number" ? { since } : {}),
            ...(live === null || live === undefined ? {} : { doing: waitingOn(live).what }),
        };
    }

    inFamily(source: ConversationId, target: number, user: User): boolean {
        if (typeof this.#app.linkedFamilyIds === "function") {
            return this.#app.linkedFamilyIds(source, user).includes(target);
        }

        return this.family(source, user).some((each) => each.id === target);
    }

    family(source: ConversationId, user: User) {
        const app = this.#app;

        if (typeof app.linkedFamilyIds === "function") {
            return app
                .linkedFamilyIds(source, user)
                .map((id) => {
                    const conversationId = id as unknown as ConversationId;
                    const meta = app.sessionMeta(conversationId);
                    const jobs = app.backgroundCount(conversationId);

                    return {
                        id,
                        title: meta?.title ?? "New session",
                        cwd: meta?.cwd,
                        busy: app.isBusy(conversationId),
                        archived: meta?.archived === true,
                        failed: app.runFailure(conversationId),
                        waiting: app.waitingForPerson(conversationId) ? true : undefined,
                        jobs: jobs === 0 ? undefined : jobs,
                        updatedAt: meta?.updatedAt ?? 0,
                    };
                })
                .sort((a, b) => b.updatedAt - a.updatedAt)
                .map(({ updatedAt: _updatedAt, ...rest }) => rest);
        }

        const sessions = app.sessions();
        const found = new Set([Number(source)]);
        let changed = true;

        while (changed) {
            changed = false;

            for (const session of sessions) {
                const origin = session.linkedFrom?.id;

                if (origin !== undefined && (found.has(session.id) || found.has(origin))) {
                    for (const id of [session.id, origin]) {
                        if (!found.has(id)) {
                            found.add(id);
                            changed = true;
                        }
                    }
                }
            }
        }

        return sessions
            .filter((each) => found.has(each.id))
            .map((each) => ({
                id: each.id,
                title: each.title ?? "New session",
                cwd: each.cwd,
                busy: each.busy,
                archived: each.archived === true,
                failed: each.failure,
                waiting: each.waiting,
                jobs: each.background,
            }));
    }

    /**
     * Synchronously check that `source` is authorized to read `target`'s answer right now:
     * the live requester still matches `expectedRequesterId` (avoiding fallback to a different
     * user), can still steer `source` and see both non-PiP sessions in the same linked family,
     * and every current viewer of `source` can see `target`.
     */
    requireReadAccess(source: ConversationId, target: number, expectedRequesterId: string): User {
        const app = this.#app;
        const currentRequesterId = app.attribution.requesterOf(source);

        if (currentRequesterId === undefined || currentRequesterId !== expectedRequesterId) {
            throw new AppError(
                "forbidden",
                "Linked sessions need a session where Pi works for someone.",
            );
        }

        const user = this.#person(source, currentRequesterId);

        if (user.id !== expectedRequesterId) {
            throw new AppError(
                "forbidden",
                "Linked sessions need a session where Pi works for someone.",
            );
        }

        const id = target as unknown as ConversationId;
        const targetMeta = app.sessionMeta(id);

        if (
            targetMeta === undefined ||
            targetMeta.pip !== undefined ||
            !app.canSee(user, id) ||
            !this.inFamily(source, target, user)
        ) {
            throw new AppError(
                "not_found",
                "That session is not linked here, or not shared with the person Pi works for.",
            );
        }

        return user;
    }

    /**
     * Read a bounded slice of a linked peer's finished assistant answer, without waking it.
     * When `report` is given (`r-<entryId>` from a clipped report notice), reads that exact answer entry
     * scoped to the target conversation and marks `superseded: true` if a newer finished answer exists.
     * Requires the requester to see both sessions and every viewer of `source` to see the target,
     * both before reading and again after the final await before returning any answer text,
     * so a private peer's text is never copied into a shared transcript.
     */
    async read(
        source: ConversationId,
        request: { to: string; report?: string; from?: number; limit?: number },
    ): Promise<{
        report?: string;
        text: string;
        total: number;
        from: number;
        end: number;
        more: boolean;
        superseded?: boolean;
    }> {
        const app = this.#app;
        const requesterId = app.attribution.requesterOf(source);

        if (requesterId === undefined) {
            throw new AppError(
                "forbidden",
                "Linked sessions need a session where Pi works for someone.",
            );
        }

        const initialUser = this.#person(source, requesterId);

        if (initialUser.id !== requesterId) {
            throw new AppError(
                "forbidden",
                "Linked sessions need a session where Pi works for someone.",
            );
        }

        const peers =
            (await app.harness.snapshot(LinkedSessionPeersDoc, source, context))?.peers ?? {};
        const target = Object.hasOwn(peers, request.to) ? peers[request.to] : undefined;

        if (target === undefined || target === Number(source)) {
            throw new AppError("not_found", "No linked session has that address here.");
        }

        this.requireReadAccess(source, target, requesterId);

        let pinnedEntryId: number | undefined;

        if (request.report !== undefined) {
            const match = /^r-(\d+)$/.exec(request.report.trim());
            const entryId = match === null ? Number.NaN : Number(match[1]);

            if (!Number.isSafeInteger(entryId) || entryId <= 0) {
                throw new AppError("invalid", "Invalid report reference.");
            }

            pinnedEntryId = entryId;
        }

        const id = target as unknown as ConversationId;
        const conversation = await app.conversation(id);
        const view = await conversation.context(context);
        let pinnedPage: Awaited<ReturnType<typeof conversation.entries>> | undefined;

        if (pinnedEntryId !== undefined) {
            this.requireReadAccess(source, target, requesterId);
            pinnedPage = await conversation.entries(
                {
                    minEntryId: pinnedEntryId as unknown as EntryId,
                    maxEntryId: pinnedEntryId as unknown as EntryId,
                },
                1,
                undefined,
                context,
            );
        }

        // Re-check requester, family, and every current source viewer synchronously after the final
        // await so no mid-flight permission or audience change can return target answer text.
        this.requireReadAccess(source, target, requesterId);

        let latestAnswer: AssistantMessage | undefined;
        let latestEntryId: number | undefined;

        for (let i = view.entries.length - 1; i >= 0; i--) {
            const candidate = view.contributions[i]?.findLast(
                (message) => message.role === "assistant" && message.stopReason === "stop",
            ) as AssistantMessage | undefined;

            if (candidate !== undefined) {
                latestAnswer = candidate;
                latestEntryId = Number(view.entries[i]!.id);
                break;
            }
        }

        let selected: AssistantMessage | undefined = latestAnswer;
        let reportRef: string | undefined =
            latestEntryId === undefined ? undefined : `r-${String(latestEntryId)}`;
        let superseded = false;

        if (pinnedEntryId !== undefined) {
            const entry = pinnedPage?.items[0];
            const pinned =
                entry !== undefined && Number(entry.conversationId) === Number(id)
                    ? (entry.model?.findLast(
                          (message) =>
                              message.role === "assistant" && message.stopReason === "stop",
                      ) as AssistantMessage | undefined)
                    : undefined;

            if (pinned === undefined) {
                throw new AppError(
                    "not_found",
                    "No finished answer matches that report reference in that linked session.",
                );
            }

            selected = pinned;
            reportRef = `r-${String(pinnedEntryId)}`;
            superseded = latestEntryId !== undefined && latestEntryId !== pinnedEntryId;
        }

        const full = (selected?.content ?? [])
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("")
            .trim();
        const total = full.length;
        const start =
            typeof request.from === "number" && Number.isFinite(request.from)
                ? Math.max(0, Math.min(total, Math.floor(request.from)))
                : 0;
        const size =
            typeof request.limit === "number" && Number.isFinite(request.limit)
                ? Math.max(1, Math.min(MAX_READ_SLICE, Math.floor(request.limit)))
                : MAX_READ_SLICE;
        const end = Math.min(total, start + size);

        return {
            ...(reportRef === undefined ? {} : { report: reportRef }),
            text: full.slice(start, end),
            total,
            from: start,
            end,
            more: end < total,
            ...(superseded ? { superseded: true } : {}),
        };
    }

    /** One call makes the session and sends its first message; its record makes a repeat do neither again. */
}
