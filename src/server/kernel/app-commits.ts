/**
 * Commit/document observation, startup state recovery, and session-state projection for the kernel app.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    AgentDoc,
    type AgentState,
    type CommitPublication,
    type ConversationId,
    type Cursor,
    type DocumentCommitChange,
    type EntryId,
    type Harness,
    InboxDoc,
    type InboxState,
    LiveDoc,
    type LiveState,
    type Storage,
    type SubmissionRecord,
    UsageDoc,
    type UsageState,
} from "@earendil-works/pi-durable";
import {
    AuthorsDoc,
    BackgroundDoc,
    type BackgroundTask,
    DeletedDoc,
    FolderFavoritesDoc,
    MemoryDoc,
    type RemovedSession,
    RunFailureDoc,
    type RunStop,
    type SessionMeta,
    SessionsDoc,
    SpendDoc,
    SubagentsDoc,
    SurfacesDoc,
} from "../docs.ts";
import { describe } from "./errors.ts";
import type { User } from "./config.ts";
import type { AppEventBus } from "./app-events.ts";
import type { ApprovalRequest } from "../extension-host/host.ts";
import {
    type Client,
    reportingOf,
    ROOM_DOCS,
    type SubagentModel,
    subagentView,
} from "../conversation/room.ts";
import type { Missing } from "../conversation/attribution.ts";
import type { Surface } from "../surfaces/types.ts";
import {
    type AppState,
    failureText,
    type SubagentEntry,
    type SubagentsValue,
} from "./app-types.ts";

const context = BACKGROUND_CONTEXT;
const FAILED_RUN = new Set(["model_error", "no_model", "faulted", "interrupted"]);

export interface AppCommitsDeps {
    readonly alerts: {
        runChanged(
            id: ConversationId,
            busy: boolean,
            failure: string | undefined,
            aborted: boolean,
        ): void;
        announceSurfaces(id: ConversationId, items: Record<string, Surface> | undefined): void;
    };
    readonly approvals: { all(): readonly ApprovalRequest[] };
    readonly assistantTurns: { notify(id: ConversationId): void };
    readonly attribution: {
        recover(storage: Storage, id: ConversationId, authors: unknown): Promise<Missing[]>;
        repair(unrecorded: Map<ConversationId, Missing[]>): Promise<void>;
        submissionCommitted(value: unknown): void;
    };
    readonly background: {
        readonly running: boolean;
        alive(id: ConversationId, item: BackgroundTask): boolean;
    };
    readonly cacheKeeper: { runEnded(id: number): void };
    readonly events: Pick<AppEventBus, "emit">;
    readonly folderFavorites: {
        committed(value: { users: Record<string, string[]> } | null): void;
    };
    readonly harness: Pick<Harness, "commit" | "snapshot">;
    readonly limits: { waits(): readonly { conversationId: number; view: { until: number } }[] };
    readonly memory: { committed(): void };
    readonly pipCompaction: { runEnded(id: ConversationId): void };
    readonly providers: {
        runFailed(detail: unknown): void;
        runAnswered(provider: string): void;
    };
    readonly seen: { forgetSession(id: number): void };
    readonly spend: {
        usageChanged(id: ConversationId, state: UsageState | null, alreadyPaid: boolean): void;
        teamRoot(id: ConversationId): ConversationId;
        runEnded(id: ConversationId): void;
    };
    readonly surfacePending: {
        free(id: ConversationId): void;
        note(id: ConversationId, items: Record<string, Surface> | undefined): void;
    };
    readonly transcriptRecall: { observeCommit(publication: CommitPublication): void };
    canSee(user: User, id: ConversationId): boolean;
    disposeWorkspace(cwd: string): void;
    evict(client: Client, message: string): void;
    isClosingError(error: unknown): boolean;
    log(line: string): void;
    now(): number;
    rootOf(id: ConversationId): ConversationId;
    scheduleSessions(): void;
    subagentModel(id: ConversationId): SubagentModel | undefined;
    unpeek(client: Client, id: ConversationId): void;
}

export async function recoverAppState(
    state: AppState,
    deps: AppCommitsDeps,
    storage: Storage,
): Promise<ConversationId[]> {
    const newest = await storage.scanTasks({ order: "descending" }, 1, undefined, context);

    state.restoredThrough = Number(newest.items[0]?.id ?? 0);
    noteRemoved(state, (await deps.harness.snapshot(DeletedDoc, context))?.items);
    state.sessions = { ...((await deps.harness.snapshot(SessionsDoc, context))?.items ?? {}) };
    rebuildLinkedChildren(state);
    const conversations: ConversationId[] = [];
    const unrecorded = new Map<ConversationId, Missing[]>();
    let cursor: Cursor | undefined;

    do {
        const page = await deps.harness.commit(
            (tx) => tx.scanConversations({}, 256, cursor),
            context,
        );

        for (const { id } of page.items) {
            conversations.push(id);
            const live = await deps.harness.snapshot(LiveDoc, id, context);

            if (live?.run !== undefined) {
                state.busy.set(id, live.run.taskId);
                const started = await storageEntryTime(storage, live.run.first);

                if (started !== undefined) {
                    state.runAt.set(id, started);
                    state.runFirst.set(id, live.run.first!);
                }
            }

            if (state.sessions[String(id)] !== undefined) {
                const failure = await failureOf(state, deps, storage, id, live);

                if (failure !== undefined) {
                    state.failed.set(id, failure);
                }
            }

            if ((live?.compactions?.length ?? 0) > 0) {
                state.compacting.add(id);
            }

            const agent = await deps.harness.snapshot(AgentDoc, id, context);

            if (agent !== undefined) {
                state.agents.set(id, agent as AgentState);
            }

            const missing = await deps.attribution.recover(
                storage,
                id,
                await deps.harness.snapshot(AuthorsDoc, id, context),
            );

            if (missing.length > 0) {
                unrecorded.set(id, missing);
            }

            noteSubagents(state, id, await deps.harness.snapshot(SubagentsDoc, id, context));
            noteBackground(
                state,
                deps,
                id,
                await deps.harness.snapshot(BackgroundDoc, id, context),
            );
            const surfaces = (await deps.harness.snapshot(SurfacesDoc, id, context))?.items;

            deps.surfacePending.note(id, surfaces);
            noteCards(state, id, surfaces);
            noteInbox(state, id, await deps.harness.snapshot(InboxDoc, id, context));
        }

        cursor = page.next;
    } while (cursor !== undefined);

    await deps.attribution.repair(unrecorded);

    return conversations;
}

export function handleCommitted(
    state: AppState,
    deps: AppCommitsDeps,
    publication: CommitPublication,
): void {
    let sessionsChanged = false;
    let alreadyPaid = false;
    const failedNow = new Map<ConversationId, string>();
    const abortedNow = new Set<ConversationId>();
    const settledNow = new Map<ConversationId, Set<number>>();
    const entryTimes = new Map<EntryId, number>();
    const touched = new Set<ConversationId>();

    for (const change of publication.changes) {
        if (change.type === "entry") {
            touched.add(change.value.conversationId);
            const at = (change.value.model?.[0] as { timestamp?: number } | undefined)?.timestamp;

            if (typeof at === "number" && Number.isFinite(at)) {
                entryTimes.set(change.value.id, at);
            }
        } else if (change.type === "document" && change.conversationId !== undefined) {
            touched.add(change.conversationId);
        }

        if (change.type !== "submission") {
            continue;
        }

        touched.add(change.value.conversationId);

        if (change.value.status === "done" || change.value.status === "unanswered") {
            const settled = settledNow.get(change.value.conversationId) ?? new Set<number>();

            settled.add(Number(change.value.id));
            settledNow.set(change.value.conversationId, settled);
        }

        const text = failureText(change.value.status, change.value.reason, change.value.detail);

        if (text !== undefined) {
            failedNow.set(change.value.conversationId, text);
        } else if (change.value.status === "unanswered" && change.value.reason === "aborted") {
            abortedNow.add(change.value.conversationId);
        }
    }

    for (const change of publication.changes) {
        if (
            change.type === "document" &&
            change.record.kind === SpendDoc.definition.kind &&
            change.kind === "change"
        ) {
            alreadyPaid = true;
        }
    }

    for (const change of publication.changes) {
        if (
            change.type === "document" &&
            change.record.kind === UsageDoc.definition.kind &&
            change.conversationId !== undefined
        ) {
            deps.spend.usageChanged(
                change.conversationId,
                change.kind === "change" ? (change.value as UsageState) : null,
                alreadyPaid,
            );

            const root = deps.rootOf(change.conversationId);
            const top = deps.spend.teamRoot(root);

            if (top !== root && state.sessions[String(top)]?.budget !== undefined) {
                void state.rooms.get(top)?.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }
        }
    }

    for (const change of publication.changes) {
        if (change.type === "document") {
            if (
                handleDocumentCommitted(
                    state,
                    deps,
                    change,
                    failedNow,
                    abortedNow,
                    settledNow,
                    entryTimes,
                )
            ) {
                sessionsChanged = true;
            }
        } else if (change.type === "submission") {
            deps.attribution.submissionCommitted(change.value);

            if (change.value.status === "unanswered" && change.value.reason === "model_error") {
                deps.providers.runFailed(change.value.detail);
            } else if (change.value.status === "done") {
                const provider = state.agents.get(change.value.conversationId)?.model?.provider;

                if (provider !== undefined) {
                    deps.providers.runAnswered(provider);
                }
            }

            const text = failedNow.get(change.value.conversationId);

            if (
                text !== undefined &&
                state.sessions[String(change.value.conversationId)] !== undefined &&
                !state.failed.has(change.value.conversationId)
            ) {
                state.failed.set(change.value.conversationId, text);
                storeRunFailure(state, deps, change.value.conversationId, text);
                sessionsChanged = true;
            }
        }
    }

    if (sessionsChanged) {
        deps.scheduleSessions();
    }

    deps.transcriptRecall.observeCommit(publication);

    for (const id of touched) {
        if (state.sessions[String(id)]?.pip !== undefined) {
            deps.assistantTurns.notify(id);
        }
    }
}

export function handleMovedUp(
    state: AppState,
    deps: AppCommitsDeps,
    id: ConversationId,
    at: number,
): void {
    if (state.closing !== undefined) {
        return;
    }

    const prev = state.pendingMoveUp.get(id) ?? 0;

    if (at > prev) {
        state.pendingMoveUp.set(id, at);
    }

    if (state.moveUpTimer !== undefined) {
        return;
    }

    state.moveUpTimer = setTimeout(() => {
        state.moveUpTimer = undefined;

        if (state.closing !== undefined || state.pendingMoveUp.size === 0) {
            state.pendingMoveUp.clear();

            return;
        }

        const batch = [...state.pendingMoveUp];

        state.pendingMoveUp.clear();

        const needed = batch.filter(([cid, when]) => {
            const meta = state.sessions[String(cid)];

            return meta !== undefined && meta.updatedAt < when;
        });

        if (needed.length === 0) {
            return;
        }

        void deps.harness
            .commit(async (tx) => {
                const items = (await tx.doc(SessionsDoc)).items;
                const now = Date.now();

                for (const [cid, when] of needed) {
                    const meta = items[String(cid)];

                    if (meta !== undefined && meta.updatedAt < when) {
                        meta.updatedAt = now;
                    }
                }
            }, context)
            .catch((error: unknown) => {
                if (!deps.isClosingError(error)) {
                    deps.log(`session not moved up: ${describe(error)}`);
                }
            });
    }, 100);
}

function handleDocumentCommitted(
    state: AppState,
    deps: AppCommitsDeps,
    change: Extract<DocumentCommitChange, { type: "document" }>,
    failedNow: ReadonlyMap<ConversationId, string>,
    abortedNow: ReadonlySet<ConversationId>,
    settledNow: ReadonlyMap<ConversationId, ReadonlySet<number>>,
    entryTimes: ReadonlyMap<EntryId, number>,
): boolean {
    const kind = change.record.kind;
    const id = change.conversationId;
    const value = change.kind === "change" ? change.value : null;
    let sessionsChanged = false;

    if (
        kind === BackgroundDoc.definition.kind &&
        id !== undefined &&
        noteBackground(state, deps, id, value as { items: Record<string, BackgroundTask> } | null)
    ) {
        sessionsChanged = true;
    }

    if (
        kind === InboxDoc.definition.kind &&
        id !== undefined &&
        noteInbox(state, id, value as InboxState | null)
    ) {
        sessionsChanged = true;
    }

    if (kind === RunFailureDoc.definition.kind && id !== undefined) {
        const stop = (value as { stop?: RunStop } | null)?.stop;

        if (stop === undefined) {
            state.stopping.delete(id);
        } else {
            state.stopping.set(id, stop);
        }
    }

    if (kind === "pi.live" && id !== undefined) {
        const run = (value as LiveState | null)?.run;
        const wasBusy = state.busy.has(id);
        const busy = run !== undefined;

        if (run !== undefined) {
            state.busy.set(id, run.taskId);

            if (!wasBusy) {
                state.runAt.set(id, Date.now());
            }

            readRunStart(state, deps, id, run, entryTimes);
        } else {
            state.busy.delete(id);
            state.runAt.delete(id);
            state.runFirst.delete(id);
        }

        if (((value as LiveState | null)?.compactions?.length ?? 0) > 0) {
            state.compacting.add(id);
        } else {
            state.compacting.delete(id);
        }

        if (busy !== wasBusy) {
            const session = Number(deps.rootOf(id));
            const failure = busy ? undefined : (failedNow.get(id) ?? state.failed.get(id));
            const outcome =
                failure !== undefined ? "failed" : abortedNow.has(id) ? "aborted" : "done";
            const recorded = state.stopping.get(id);
            const stop =
                outcome === "aborted" &&
                recorded !== undefined &&
                recorded.at >= (state.endedAt.get(id) ?? 0)
                    ? recorded
                    : undefined;

            if (stop === undefined) {
                state.stopped.delete(id);
            } else {
                state.stopped.set(id, stop);
            }

            if (!busy && state.sessions[String(id)] !== undefined) {
                const at = Date.now();

                state.endedAt.set(id, at);
                state.endedBy.set(id, { at, settled: settledNow.get(id) ?? new Set() });
            }

            if (state.sessions[String(session)]?.pip === undefined) {
                deps.events.emit(busy ? "run.started" : "run.ended", {
                    conversationId: Number(id),
                    session,
                    ...(busy
                        ? {}
                        : {
                              outcome,
                              ...(failure === undefined ? {} : { failure }),
                              ...(stop === undefined ? {} : { stop }),
                          }),
                });
            }

            if (busy) {
                state.steps.delete(id);
                state.failed.delete(id);
                state.stopped.delete(id);
                storeRunFailure(state, deps, id, undefined, deps.now());

                if (state.sessions[String(id)] !== undefined) {
                    handleMovedUp(state, deps, id, Date.now());
                }
            }

            sessionsChanged = true;
            deps.alerts.runChanged(id, busy, failure, outcome === "aborted");

            if (!busy) {
                deps.surfacePending.free(id);
                deps.spend.runEnded(id);
                deps.cacheKeeper.runEnded(Number(id));
                deps.pipCompaction.runEnded(id);
            }

            for (const pending of state.rooms.values()) {
                void pending.then((room) => {
                    if (
                        Object.values(room.subagents).some((record) => record.conversationId === id)
                    ) {
                        room.schedule();
                    }
                });
            }
        }
    } else if (kind === "pi.agent" && id !== undefined) {
        if (value !== null) {
            state.agents.set(id, value as AgentState);
        }

        const parent = state.parents.get(id);

        if (parent !== undefined) {
            void state.rooms.get(parent)?.then(
                (room) => room.schedule(),
                () => {},
            );
        }

        sessionsChanged = true;
    } else if (kind === SessionsDoc.definition.kind) {
        const before = state.sessions;

        state.sessions = {
            ...((value as { items?: Record<string, SessionMeta> } | null)?.items ?? {}),
        };

        for (const key of Object.keys(before)) {
            if (!Object.hasOwn(state.sessions, key)) {
                const num = Number(key);

                state.steps.delete(num as unknown as ConversationId);
                deps.seen.forgetSession(num);
            }
        }

        rebuildLinkedChildren(state);
        sessionsChanged = true;
        handleSessionEvents(deps, before, state.sessions);

        for (const pending of state.rooms.values()) {
            void pending.then(
                (room) => room.schedule(),
                () => {},
            );
        }
    } else if (kind === DeletedDoc.definition.kind) {
        noteRemoved(state, (value as { items?: Record<string, RemovedSession> } | null)?.items);

        for (const client of [...state.clients]) {
            if (
                client.conversationId !== undefined &&
                !deps.canSee(client.user, client.conversationId)
            ) {
                deps.evict(client, "This session was removed.");
            }

            for (const peek of client.peeks ?? []) {
                if (!deps.canSee(client.user, peek)) {
                    client.peeks?.delete(peek);
                    deps.unpeek(client, peek);
                }
            }
        }
    } else if (kind === FolderFavoritesDoc.definition.kind) {
        deps.folderFavorites.committed(value as { users: Record<string, string[]> } | null);
    } else if (kind === MemoryDoc.definition.kind) {
        deps.memory.committed();
    } else if (ROOM_DOCS.has(kind) && id !== undefined) {
        if (kind === SurfacesDoc.definition.kind) {
            const items = (value as { items?: Record<string, Surface> } | null)?.items;

            deps.alerts.announceSurfaces(id, items);
            deps.surfacePending.note(id, items);

            if (noteCards(state, id, items)) {
                sessionsChanged = true;
            }
        } else if (kind === SubagentsDoc.definition.kind) {
            noteSubagents(state, id, value as SubagentsValue | null);
            sessionsChanged = true;
        }

        void state.rooms.get(id)?.then(
            (room) => room.setDoc(kind, value as Record<string, unknown> | null),
            () => {},
        );
    }

    return sessionsChanged;
}

export function handleSessionEvents(
    deps: Pick<AppCommitsDeps, "events" | "disposeWorkspace">,
    before: Record<string, SessionMeta>,
    after: Record<string, SessionMeta>,
): void {
    const deactivated = new Set<string>();

    for (const [key, meta] of Object.entries(before)) {
        if (after[key] === undefined && meta.pip === undefined) {
            deps.events.emit("session.removed", { conversationId: Number(key) });

            if (meta.cwd !== undefined) {
                deactivated.add(meta.cwd);
            }
        }
    }

    for (const [key, meta] of Object.entries(after)) {
        const was = before[key];
        const conversationId = Number(key);

        if (meta.pip !== undefined) {
            continue;
        }

        if (was === undefined) {
            deps.events.emit("session.created", {
                conversationId,
                cwd: meta.cwd,
                ...(meta.createdBy === undefined ? {} : { createdBy: meta.createdBy }),
                ...(meta.forkedFrom === undefined ? {} : { forkedFrom: meta.forkedFrom.id }),
                ...(meta.linkedFrom === undefined ? {} : { linkedFrom: meta.linkedFrom.id }),
            });
            continue;
        }

        if ((meta.title ?? "") !== (was.title ?? "") && meta.title !== undefined) {
            deps.events.emit("session.renamed", { conversationId, title: meta.title });
        }

        if ((meta.archived === true) !== (was.archived === true)) {
            deps.events.emit("session.archived", {
                conversationId,
                archived: meta.archived === true,
            });

            if (meta.archived === true && meta.cwd !== undefined) {
                deactivated.add(meta.cwd);
            }
        }
    }

    if (deactivated.size > 0) {
        const activeCwds = new Set(
            Object.values(after)
                .filter((meta) => meta.pip === undefined && meta.archived !== true)
                .map((meta) => meta.cwd),
        );

        for (const cwd of deactivated) {
            if (!activeCwds.has(cwd)) {
                deps.disposeWorkspace(cwd);
            }
        }
    }
}

function noteBackground(
    state: AppState,
    deps: Pick<AppCommitsDeps, "background">,
    id: ConversationId,
    doc: { items: Record<string, BackgroundTask> } | null | undefined,
): boolean {
    const watched = deps.background.running;
    const running = Object.values(doc?.items ?? {}).filter(
        (item) =>
            (item.status === "running" || item.status === "starting") &&
            (watched || deps.background.alive(id, item)),
    ).length;

    if (running === (state.background.get(id) ?? 0)) {
        return false;
    }

    if (running === 0) {
        state.background.delete(id);
    } else {
        state.background.set(id, running);
    }

    return true;
}

function noteCards(
    state: AppState,
    id: ConversationId,
    items: Record<string, Surface> | undefined,
): boolean {
    let oldest: { title: string; at: number } | undefined;

    for (const surface of Object.values(items ?? {})) {
        if (
            surface.status === "open" &&
            surface.wait !== undefined &&
            (oldest === undefined || surface.createdAt < oldest.at)
        ) {
            oldest = { title: surface.title, at: surface.createdAt };
        }
    }

    const kept = state.cards.get(id);

    if (kept?.title === oldest?.title && kept?.at === oldest?.at) {
        return false;
    }

    if (oldest === undefined) {
        state.cards.delete(id);
    } else {
        state.cards.set(id, oldest);
    }

    return true;
}

function noteInbox(
    state: AppState,
    id: ConversationId,
    doc: InboxState | null | undefined,
): boolean {
    const count = (doc?.items ?? []).filter((item) => item.mode !== "write").length;

    if (count === (state.inbox.get(id) ?? 0)) {
        return false;
    }

    if (count === 0) {
        state.inbox.delete(id);
    } else {
        state.inbox.set(id, count);
    }

    return true;
}

function readRunStart(
    state: AppState,
    deps: Pick<AppCommitsDeps, "harness" | "scheduleSessions">,
    id: ConversationId,
    run: NonNullable<LiveState["run"]>,
    entryTimes: ReadonlyMap<EntryId, number>,
): void {
    const first = run.first;

    if (first === undefined || state.runFirst.get(id) === first) {
        return;
    }

    state.runFirst.set(id, first);
    const committedAt = entryTimes.get(first);

    if (committedAt !== undefined) {
        state.runAt.set(id, committedAt);

        return;
    }

    setImmediate(() => {
        if (state.closing !== undefined) {
            return;
        }

        void entryTime(deps.harness, first).then((at) => {
            if (
                at !== undefined &&
                state.closing === undefined &&
                state.runFirst.get(id) === first &&
                state.busy.has(id)
            ) {
                state.runAt.set(id, at);
                deps.scheduleSessions();
            }
        });
    });
}

function rebuildLinkedChildren(state: AppState): void {
    state.linkedChildren.clear();

    for (const [key, meta] of Object.entries(state.sessions)) {
        if (meta.pip !== undefined || meta.linkedFrom === undefined) {
            continue;
        }

        const parent = meta.linkedFrom.id;
        let children = state.linkedChildren.get(parent);

        if (children === undefined) {
            children = new Set<number>();
            state.linkedChildren.set(parent, children);
        }

        children.add(Number(key));
    }
}

async function storageEntryTime(
    storage: Storage,
    entry: EntryId | undefined,
): Promise<number | undefined> {
    if (entry === undefined) {
        return undefined;
    }

    const at = await storage.entry(entry, context).then(
        (record) => (record?.entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp,
        () => undefined,
    );

    return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

async function entryTime(
    harness: Pick<Harness, "commit">,
    entry: EntryId | undefined,
): Promise<number | undefined> {
    if (entry === undefined) {
        return undefined;
    }

    const at = await harness
        .commit(
            async (tx) =>
                ((await tx.entry(entry))?.model?.[0] as { timestamp?: number } | undefined)
                    ?.timestamp,
            context,
        )
        .catch(() => undefined);

    return typeof at === "number" && Number.isFinite(at) ? at : undefined;
}

function noteSubagents(
    state: AppState,
    id: ConversationId,
    doc: SubagentsValue | null | undefined,
): void {
    const previous = state.subagents.get(id)?.agents;

    if (previous !== undefined) {
        for (const record of Object.values(previous)) {
            state.subagentMeta.delete(record.conversationId);
        }
    }

    const agents = doc?.agents ?? {};

    for (const [name, record] of Object.entries(agents)) {
        state.parents.set(record.conversationId, id);
        state.subagentMeta.set(record.conversationId, {
            name,
            ...(record.stall === undefined ? {} : { stall: record.stall }),
        });
    }

    if (Object.keys(agents).length === 0) {
        state.subagents.delete(id);
    } else {
        state.subagents.set(id, { agents: { ...agents }, reporting: reportingOf(doc) });
    }
}

export function subagentsBySession(
    state: AppState,
    deps: Pick<AppCommitsDeps, "approvals" | "limits" | "rootOf" | "subagentModel">,
): Map<string, SubagentEntry[]> {
    const asks = new Map<ConversationId, ApprovalRequest>();

    for (const approval of deps.approvals.all()) {
        if (!asks.has(approval.conversationId)) {
            asks.set(approval.conversationId, approval);
        }
    }

    const sessions = new Map<string, SubagentEntry[]>();
    const limited = new Map(
        deps.limits.waits().map((wait) => [wait.conversationId, wait.view.until]),
    );

    for (const [parent, { agents, reporting }] of state.subagents) {
        const session = String(deps.rootOf(parent));

        if (state.sessions[session] === undefined) {
            continue;
        }

        const list = sessions.get(session) ?? [];

        for (const [name, record] of Object.entries(agents)) {
            const ask = asks.get(record.conversationId);

            list.push({
                id: Number(session),
                ...subagentView(
                    name,
                    record,
                    state.busy.has(record.conversationId),
                    reporting.has(name),
                    limited.get(Number(record.conversationId)),
                    deps.subagentModel(record.conversationId),
                ),
                ...(ask === undefined
                    ? {}
                    : {
                          waiting: true,
                          approval: { tool: ask.tool, subject: ask.subject.slice(0, 200) },
                      }),
            });
        }

        sessions.set(session, list);
    }

    return sessions;
}

function noteRemoved(state: AppState, items: Record<string, RemovedSession> | undefined): void {
    state.removed = new Map();
    state.removedForks = new Map();

    for (const [key, record] of Object.entries(items ?? {})) {
        state.removed.set(key, record.folders?.background?.[key]);

        for (const each of record.conversations) {
            state.removed.set(String(each), record.folders?.background?.[String(each)]);
        }

        state.removedForks.set(key, record.forkedFrom);
    }
}

async function failureOf(
    state: AppState,
    deps: Pick<AppCommitsDeps, "harness" | "log">,
    storage: Storage,
    id: ConversationId,
    live: { run?: { taskId: unknown } } | null | undefined,
): Promise<string | undefined> {
    const failure = await deps.harness.snapshot(RunFailureDoc, id, context);
    const stored = failure?.text;
    const stop = failure?.stop;

    if (live?.run !== undefined) {
        if (stop !== undefined) {
            state.stopping.set(id, stop);
        }

        if (stored !== undefined) {
            storeRunFailure(state, deps, id, undefined);
        }

        return undefined;
    }

    let record: SubmissionRecord | undefined;
    let cursor: Cursor | undefined;

    do {
        const page = await storage.scanSubmissions(
            { conversationId: id, order: "descending" },
            64,
            cursor,
            context,
        );

        record = page.items.find(
            (each) =>
                each.type === "input" &&
                (each.entry !== undefined ||
                    (each.status === "unanswered" && FAILED_RUN.has(each.reason))),
        );
        cursor = record === undefined ? page.next : undefined;
    } while (cursor !== undefined);

    const text =
        record?.status === "unanswered"
            ? failureText(record.status, record.reason, record.detail)
            : undefined;
    const taken =
        stop === undefined || record?.entry === undefined
            ? undefined
            : await storageEntryTime(storage, record.entry);

    if (
        stop !== undefined &&
        record?.status === "unanswered" &&
        record.reason === "aborted" &&
        stop.at >= (taken ?? 0)
    ) {
        state.stopping.set(id, stop);
        state.stopped.set(id, stop);
    }

    if (text !== stored) {
        storeRunFailure(state, deps, id, text);
    }

    return text;
}

function storeRunFailure(
    state: AppState,
    deps: Pick<AppCommitsDeps, "harness" | "log">,
    id: ConversationId,
    text: string | undefined,
    startedAt?: number,
): void {
    if (state.sessions[String(id)] === undefined) {
        return;
    }

    setImmediate(() => {
        deps.harness
            .commit(async (tx) => {
                const record = await tx.doc(RunFailureDoc, id);

                if (text === undefined) {
                    delete record.text;
                } else {
                    record.text = text;
                }

                if (
                    startedAt !== undefined &&
                    record.stop !== undefined &&
                    record.stop.at < startedAt
                ) {
                    delete record.stop;
                }
            }, context)
            .catch((error: unknown) => deps.log(`run failure not stored: ${describe(error)}`));
    });
}
