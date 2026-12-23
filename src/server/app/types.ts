/**
 * Shared types, constants, and mutable runtime state for the kernel app.
 */
import { createRequire } from "node:module";
import type { ModelRuntime, ProviderConfig } from "@earendil-works/pi-coding-agent";
import type {
    AgentState,
    ConversationId,
    EntryId,
    LiveState,
    Registry,
    Storage,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools, createCodingTools } from "@earendil-works/pi-durable/tools";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import type { ManagedFolderProof } from "../infra/managed-storage.ts";
import type { RunStop, SessionMeta, SubagentRecord } from "../docs.ts";
import { describe } from "../kernel/errors.ts";
import type { ModelRequestShaper, WorkspaceProvider } from "../extension-host/host.ts";
import type { LimitTuning } from "../limits/limit-gate.ts";
import type { ReserveModel } from "../conversation/compaction.ts";
import type { WorktreeInjection, WorktreeRuntime } from "../workspace/worktrees/runtime.ts";
import type { Client, Room, subagentView } from "../conversation/room.ts";
import {
    subagentState,
    type SubagentState,
    whyUnanswered,
} from "../orchestration/subagent-runs.ts";

/** How other devices reach this server, as reported by the launcher (`bin/pi-pocket.js`). */
export type AccessInfo = {
    mode: string;
    label: string;
    /** The address other devices should use, such as a tunnel's public https URL. */
    url?: string;
};

/** How long the server waits, when it stops, for extension modules' cleanups that wait. */
export const CLEANUP_LIMIT_MS = 3000;
export const BROWSER_EXTENSION = "pocket-browser";
/** The internal module that runs Lancet Guard on tool calls. */
export const GUARD_FILE = "guard.ts";

/**
 * The most conversations a tab gets live peeks for at once: the sessions on its screen, and the subagents working
 * there, each row asking for its own as the tiles do.
 */
export const MAX_PEEKS = 20;

/**
 * How a run that failed leaves its messages: the model or its provider answered with an error, no model was there to
 * ask, the run broke, or the server stopped while the model answered and no retry was left (`interrupted`, since Pi
 * Durable 1.5). Stopped (`aborted`), cleared (`reset`), and replaced (`stale`) runs did not fail.
 */
const FAILED_RUN = new Set(["model_error", "no_model", "faulted", "interrupted"]);

/** The session list goes to every tab on each change: these bound what it carries. */
const FAILURE_TEXT = 120;

/** The short failure line the session list and extensions share, or none when the run did not fail. */
export function failureText(
    status: string,
    reason: string | undefined,
    detail: unknown,
): string | undefined {
    if (status !== "unanswered" || reason === undefined || !FAILED_RUN.has(reason)) {
        return undefined;
    }

    return whyUnanswered(reason, detail).slice(0, FAILURE_TEXT);
}

export const ASK_SUBJECT = 200;
export const ASK_REASON = 200;

export type SessionAsk = {
    id: string;
    conversationId: number;
    tool: string;
    subject: string;
    reason: string;
    requestedBy?: string;
    form?: true;
    at: number;
    count: number;
};

/** A conversation's subagents document, as far as the app reads it. */
export type SubagentsValue = {
    agents?: Record<string, SubagentRecord>;
    outbox?: readonly { name: string }[];
    sending?: { reports: readonly { name: string }[] };
};

export type SubagentsOf = { agents: Record<string, SubagentRecord>; reporting: Set<string> };

export type { ArtifactOverviewEntry } from "../artifacts/reads.ts";
export { subagentState, type SubagentState };

/** One subagent on the subagents board: the subagents bar's view, the session it works in, and the call it waits on. */
export type SubagentEntry = ReturnType<typeof subagentView> & {
    id: number;
    waiting?: true;
    approval?: { tool: string; subject: string };
};

export type { WorktreeInjection, WorktreeRuntime };

export interface OpenOptions {
    dataDir: string;
    defaultCwd: string;
    supervised: boolean;
    log?: (line: string) => void;
    rotateOwnerToken?: boolean;
    /** Tests register scripted providers here. */
    configureModels?: (models: ModelRuntime) => void;
    /** Tests shorten the limit gate's waits (`limit-gate.ts`). */
    limits?: Partial<LimitTuning>;
    /** Tests inject a fetch for on-demand subscription usage refreshes (`usage.ts`). */
    usageFetch?: typeof fetch;
    /** The clock durable work runs by, such as scheduled messages. Tests move it ahead. */
    now?: () => number;
    /** How often to look whether the clock jumped ahead, in milliseconds (`watchClock`). Tests make it short. */
    clockCheckMs?: number;
    /** The browser to run for the Browser panel and tool; null for none. Undefined finds one on this machine. */
    browser?: string | null;
    /** The home folder, whose `.agents/skills/` every session has. Undefined is Pi's: `$HOME`. Tests use their own. */
    home?: string;
    /** Restart the server, as Menu → Restart server does (`main.ts`); undefined where nothing can (tests). */
    restart?: () => void;
    /** Where Pi Pocket's own code is, for its updates; tests give a checkout of their own. */
    appRoot?: string;
    /** Tests add synthetic internal modules from here; the app never reads user-supplied modules. */
    extraModuleDir?: string;
    /** Inject explicit worktree git, cleanup seams, and read-only probes (tests and embedded harnesses). */
    worktree?: WorktreeInjection;
}

export interface AppState {
    pipTuned: boolean;
    websTimer: NodeJS.Timeout | undefined;
    readonly clients: Set<Client>;
    readonly rooms: Map<ConversationId, Promise<Room>>;
    readonly envs: Map<string, ExecutionEnv>;
    readonly workspaceProviders: Map<string, { token: symbol; provider: WorkspaceProvider }[]>;
    readonly busy: Map<ConversationId, NonNullable<LiveState["run"]>["taskId"]>;
    readonly endedAt: Map<ConversationId, number>;
    readonly endedBy: Map<ConversationId, { at: number; settled: ReadonlySet<number> }>;
    readonly failed: Map<ConversationId, string>;
    readonly stopping: Map<ConversationId, RunStop>;
    readonly stopped: Map<ConversationId, RunStop>;
    readonly background: Map<ConversationId, number>;
    readonly runAt: Map<ConversationId, number>;
    readonly runFirst: Map<ConversationId, EntryId>;
    readonly cards: Map<ConversationId, { title: string; at: number }>;
    readonly inbox: Map<ConversationId, number>;
    readonly steps: Map<ConversationId, NonNullable<SessionMeta["step"]>>;
    readonly agents: Map<ConversationId, AgentState>;
    readonly parents: Map<ConversationId, ConversationId>;
    readonly subagents: Map<ConversationId, SubagentsOf>;
    readonly subagentMeta: Map<
        ConversationId,
        { name: string; stall?: { since: number; told?: boolean } }
    >;
    readonly linkedChildren: Map<number, Set<number>>;
    sessions: Record<string, SessionMeta>;
    removed: Map<string, ManagedFolderProof | undefined>;
    removedForks: Map<string, SessionMeta["forkedFrom"]>;
    sessionsTimer: NodeJS.Timeout | undefined;
    usageTimer: NodeJS.Timeout | undefined;
    pipTuneTimer: NodeJS.Timeout | undefined;
    seenPruneTimer: NodeJS.Timeout | undefined;
    clockTimer: NodeJS.Timeout | undefined;
    wakeAt: number | undefined;
    wakeTimer: NodeJS.Timeout | undefined;
    resumed: boolean;
    moveUpTimer: NodeJS.Timeout | undefined;
    readonly pendingMoveUp: Map<ConversationId, number>;
    registry: Registry | undefined;
    unsubscribeCommits: (() => void) | undefined;
    unsetComponents: (() => void) | undefined;
    unsubscribeRunEnds: (() => void) | undefined;
    unsubscribeApprovals: (() => void) | undefined;
    unsubscribeBrowsers: (() => void) | undefined;
    stopWebWatch: (() => void) | undefined;
    readonly compacting: Set<ConversationId>;
    releaseLock: (() => void) | undefined;
    db: NodeSqliteDatabase | undefined;
    dbPath: string | undefined;
    storage: Storage | undefined;
    openingStorage: Storage | undefined;
    restoredThrough: number;
    closing: Promise<void> | undefined;
    readonly shapers: ModelRequestShaper[];
    modelCache:
        { models: readonly ReserveModel[]; providers: readonly unknown[]; at: number } | undefined;
    readonly modelProviders: Map<string, { token: symbol; config: ProviderConfig }[]>;
}

export function createAppState(): AppState {
    return {
        pipTuned: false,
        websTimer: undefined,
        clients: new Set(),
        rooms: new Map(),
        envs: new Map(),
        workspaceProviders: new Map(),
        busy: new Map(),
        endedAt: new Map(),
        endedBy: new Map(),
        failed: new Map(),
        stopping: new Map(),
        stopped: new Map(),
        background: new Map(),
        runAt: new Map(),
        runFirst: new Map(),
        cards: new Map(),
        inbox: new Map(),
        steps: new Map(),
        agents: new Map(),
        parents: new Map(),
        subagents: new Map(),
        subagentMeta: new Map(),
        linkedChildren: new Map(),
        sessions: {},
        removed: new Map(),
        removedForks: new Map(),
        sessionsTimer: undefined,
        usageTimer: undefined,
        pipTuneTimer: undefined,
        seenPruneTimer: undefined,
        clockTimer: undefined,
        wakeAt: undefined,
        wakeTimer: undefined,
        resumed: false,
        moveUpTimer: undefined,
        pendingMoveUp: new Map(),
        registry: undefined,
        unsubscribeCommits: undefined,
        unsetComponents: undefined,
        unsubscribeRunEnds: undefined,
        unsubscribeApprovals: undefined,
        unsubscribeBrowsers: undefined,
        stopWebWatch: undefined,
        compacting: new Set(),
        releaseLock: undefined,
        db: undefined,
        dbPath: undefined,
        storage: undefined,
        openingStorage: undefined,
        restoredThrough: 0,
        closing: undefined,
        shapers: [],
        modelCache: undefined,
        modelProviders: new Map(),
    };
}

/**
 * Continue on the runtime's calls: after Pi and the caller shaped a request, each shaper may replace the payload, the
 * last one closest to the wire. With no shaper, the call goes on untouched. A shaper may answer with a promise. One
 * that throws is logged and skipped: a faulty module must not fail the model call. A shaped call sends its whole
 * request: an Anthropic thread continuation would leave out the system blocks and tools a shaper may have changed.
 */
export function installRequestShaping(
    models: { streamSimple: ModelRuntime["streamSimple"] },
    shapers: readonly ModelRequestShaper[],
    log: (line: string) => void,
): void {
    const stream = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        if (shapers.length === 0) {
            return stream(model, context, options);
        }

        return stream(model, context, {
            ...options,
            disableContinuation: true,
            onPayload: async (payload, payloadModel) => {
                const asked = await options?.onPayload?.(payload, payloadModel);
                let next = asked ?? payload;
                let shaped = asked;

                for (const shape of [...shapers]) {
                    try {
                        const replaced = await shape(next, model);

                        if (replaced !== undefined) {
                            next = replaced;
                            shaped = replaced;
                        }
                    } catch (error) {
                        log(`A model request shaper failed and was skipped: ${describe(error)}`);
                    }
                }

                return shaped;
            },
        });
    };
}

/**
 * Pi Durable's coding tools, whose `read` shrinks and converts images with Photon, in a worker thread that exits when
 * idle. Without Photon's WebAssembly, `read` sends only images that fit the model's limits as they are.
 */
export async function codingTools(log: (line: string) => void) {
    try {
        const node = import.meta.resolve("@earendil-works/pi-durable/images/node");

        // Where Pi Durable loads it from, so a missing package shows now and not on the first image.
        createRequire(node).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm");

        return createCodingTools({ images: await createNodePhotonImages() });
    } catch (error) {
        log(`read cannot shrink images, Photon is missing: ${describe(error)}`);

        return CodingTools;
    }
}
