/**
 * Background tasks: commands Pi starts and does not wait for, such as a dev server, a long build, or a test run.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type CheckpointInfo,
    type ConversationId,
    defineDocFamily,
    defineTask,
    type Harness,
    type Task,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { AppEventBus } from "../../kernel/app-events.ts";
import type { ConfigStore, User } from "../../kernel/config.ts";
import {
    BackgroundDoc,
    type BackgroundJobSummary,
    type BackgroundState,
    type BackgroundTask,
    type SessionMeta,
} from "../../docs.ts";
import { AppError } from "../../kernel/errors.ts";
import type { CommandEnvs, HiddenValues } from "../../conversation/hidden.ts";
import type { ManagedStorage } from "../../infra/managed-storage.ts";
import {
    BACKGROUND_MARKER,
    type TaskProcesses,
    type TaskRef,
    taskProcesses,
} from "../processes/index.ts";
import {
    ADVERSE_LIMIT,
    BACKGROUND_EXTENSION,
    BACKGROUND_PREFIX,
    type BackgroundJobView,
    type BackgroundLimits,
    type BackgroundStart,
    type BackgroundView,
    type ByteRange,
    currentAttempt,
    DEFAULT_BACKGROUND_LIMITS,
    duration,
    finished,
    GATHER_MS,
    isLiveBackgroundTask,
    JOB_LIMIT,
    type LiveBackgroundTaskState,
    liveBackgroundTaskState,
    type LiveBackgroundTaskStateDeps,
    MAX_COMMAND,
    outcome,
    type ProcessEvidence,
    recentAdverse,
    recordObservation,
    type Runtime,
    SEGMENT_BYTES,
    StartCutOff,
    summary,
    wait,
    type WatchInput,
    type WatchState,
    WRAPPER,
} from "./core.ts";
import { BackgroundLogs } from "./logs.ts";
import { stopBackgroundJob, stopBackgroundTask } from "./stop.ts";
import { BackgroundTell } from "./tell.ts";
import { BackgroundTurns } from "./turns.ts";
import { watchBackgroundTask } from "./watch.ts";

export {
    BACKGROUND_EXTENSION,
    BACKGROUND_MARKER,
    BACKGROUND_PREFIX,
    DEFAULT_BACKGROUND_LIMITS,
    duration,
    isLiveBackgroundTask,
    liveBackgroundTaskState,
    outcome,
    StartCutOff,
    wait,
    type BackgroundJobSummary,
    type BackgroundJobView,
    type BackgroundLimits,
    type BackgroundStart,
    type BackgroundTask,
    type BackgroundView,
    type ByteRange,
    type LiveBackgroundTaskState,
    type LiveBackgroundTaskStateDeps,
};

const context = BACKGROUND_CONTEXT;

const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/** One compact receipt per keyed start. Trimming task rows or logs never permits a second launch. */
export const BackgroundCallDoc = defineDocFamily<{ attemptId: string; requestedBy?: string }, null>(
    {
        kind: "pocket.background-call",
        version: 1,
        ...rebased,
        family: true,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        initial: () => ({ attemptId: "" }),
    },
);

export interface BackgroundTasksDeps {
    readonly dataDir: string;
    readonly harness: Pick<Harness, "snapshot" | "commit" | "abortTask">;
    readonly managedStorage: Pick<ManagedStorage, "root">;
    readonly config: Pick<ConfigStore, "extensionSettings">;
    readonly loader: { extensionNames(): readonly string[] };
    readonly attribution: { requesterOf(id: ConversationId): string | undefined };
    readonly spend: {
        heldBack(id: ConversationId, requestedBy?: string): string | undefined;
        onLimitsChanged(listener: () => void): () => void;
    };
    readonly events: Pick<AppEventBus, "on">;
    readonly commands: { gate(tx: Tx, id: ConversationId): Promise<void> };
    readonly hidden: Pick<HiddenValues, "replace" | "safe">;
    readonly commandEnvs: Pick<CommandEnvs, "for">;
    now(): number;
    activeOwner(id: ConversationId, personId: string | undefined): User | undefined;
    backgroundFolder(id: ConversationId, create?: boolean): string | undefined;
    hasRunningBackground(id: ConversationId): boolean;
    conversationTitle(id: ConversationId): Promise<string>;
    scheduleSessions(): void;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    cwdOf(id: ConversationId): string;
    workspaceScheme(cwd: string): string | undefined;
}

export class BackgroundTasks {
    readonly #app: BackgroundTasksDeps;
    /** What the owner set in Extensions; the background extension writes it. */
    readonly limits: BackgroundLimits = { ...DEFAULT_BACKGROUND_LIMITS };
    /** How the watches and stops pace themselves, and how long logs grow; tests shorten them. */
    timing = { look: 1000, grace: 4000, starting: 60_000, sweep: 5000, gather: GATHER_MS };
    sizes = {
        maxLog: 50 * 1024 * 1024,
        segment: SEGMENT_BYTES,
        keepEnded: 20,
        /** Past those, how many tasks not yet told stay for their message: as many as can run at once. */
        keepUntold: 50,
        /** More output than this in one tick stops the task: about 800 MB a second. */
        runaway: 200 * 1024 * 1024,
        /** More output than this many logs' worth in `SUSTAINED_MS` stops it too: 500 MB in 10 seconds. */
        sustained: 10,
    };
    /** Tests only: run before a process starts, and between its start and its record, to cut a start off there. */
    beforeSpawn: (() => Promise<void>) | undefined;
    beforeRecord: (() => Promise<void>) | undefined;
    #sweeper: ReturnType<typeof setInterval> | undefined;
    /** Whether `split` was found. */
    #split = false;
    /** The count of turns last written to `heavy.turns`. */
    #sharedTurns: number | undefined;
    readonly #procs: TaskProcesses = taskProcesses();
    readonly #controls = new Map<string, Promise<void>>();
    readonly #launching = new Set<string>();
    readonly #logs: BackgroundLogs;
    readonly #tellHelper: BackgroundTell;
    readonly #turnsHelper: BackgroundTurns;
    /** The durable task behind each background command; the background extension installs it. */
    readonly task: Task<WatchInput, WatchState, null, object>;

    constructor(app: BackgroundTasksDeps) {
        this.#app = app;
        this.#logs = new BackgroundLogs(
            app,
            (cid, id) => this.#stored(cid, id),
            (cid, item) => this.#current(cid, item),
            () => this.sizes.maxLog,
        );
        this.#tellHelper = new BackgroundTell(app, () => this.timing.gather, this.#logs);
        this.#turnsHelper = new BackgroundTurns(
            app,
            (cid, create) => this.#logs.dir(cid, create),
            (cid, id) => this.#exitCodes(cid, id),
            (cid, id) => this.#stored(cid, id),
        );
        this.task = defineTask<WatchInput, WatchState, null>({
            name: "pocket.background",
            version: 1,
            initial: () => ({ phase: "watch" }),
            phases: {
                watch: (task, runtime, context) =>
                    this.#watch(task.input.backgroundId, runtime, context),
                tell: (task, runtime, context) =>
                    this.#tellHelper.tell(task.input.backgroundId, runtime, context),
            },
            // Stopped from Pi's tool or Running now: the processes go too.
            abort: async (task, runtime, context) => {
                const conversationId = runtime.conversationId;
                const id = task.input.backgroundId;
                const item = await this.#stored(conversationId, id);

                // A start under way has a process too, maybe: its marker finds it.
                if (item?.status === "running" || item?.status === "starting") {
                    await this.#kill(conversationId, item);
                }

                const observation =
                    item === undefined
                        ? undefined
                        : await this.#processEvidence(conversationId, item);
                let pruned: string[] = [];

                await runtime.commit(async (tx) => {
                    const doc = await tx.doc(BackgroundDoc, conversationId);
                    const stored = doc.items[id];

                    if (stored?.status === "running" || stored?.status === "starting") {
                        stored.status = "stopped";
                        stored.endedAt = this.#app.now();

                        if (observation !== undefined) {
                            recordObservation(stored, observation);
                        }

                        Object.assign(stored, this.#logs.outputEvidence(conversationId, stored));

                        if (stored.personStop && stored.notify) {
                            // A person stopped it, and Pi may wait for it: told in this commit, so a restart loses
                            // no message. A quiet limit or runaway output that stopped it first keeps its reason.
                            if (stored.why === undefined) {
                                stored.by = "person";
                            }

                            stored.untold = true;
                            stored.taskId = await this.#tellTask(tx, conversationId, id);
                        } else {
                            // Stopped by Pi, so no message about it is needed.
                            stored.notify = false;
                        }
                    } else if (
                        stored !== undefined &&
                        stored.taskId === task.id &&
                        stored.notify &&
                        stored.untold === true &&
                        stored.toldAt === undefined
                    ) {
                        // It ended by itself, and this watch went on to tell Pi, before the stop reached it: another
                        // task tells Pi now (a batch it saved goes again under its own id, which Pi Durable places once).
                        stored.taskId = await this.#tellTask(tx, conversationId, id);
                    }

                    if (stored !== undefined) {
                        delete stored.personStop;
                    }

                    pruned = await this.#prune(doc, conversationId);

                    return { status: "terminal", outcome: { status: "aborted" } } as const;
                }, context);

                this.#logs.removeFiles(conversationId, pruned);
            },
        });
    }

    /** A new watch for task `id` that goes straight to telling Pi that it ended (`#watch` finds it ended). */
    #tellTask(tx: Tx, conversationId: ConversationId, id: string): Promise<TaskId> {
        return tx.createTask(
            this.task,
            { backgroundId: id },
            { ownership: { kind: "conversation" }, background: true, conversationId },
        );
    }

    /** Whether background tasks run now: their extension is on. */
    get running(): boolean {
        return this.#app.loader.extensionNames().includes(BACKGROUND_EXTENSION);
    }

    /** The quiet limit of Pi's commands (`deadline.ts`): the owner's setting, kept while this extension is off too. */
    get commandQuietMs(): number {
        if (this.running) {
            return this.limits.commandQuietMs;
        }

        const stored = this.#app.config.extensionSettings("background").commandQuietMinutes;

        return typeof stored === "number"
            ? stored * 60_000
            : DEFAULT_BACKGROUND_LIMITS.commandQuietMs;
    }

    /** After recovery, keep logs short even while their extension is off. */
    startSweeping(): void {
        if (this.#sweeper === undefined) {
            this.#sweeper = setInterval(() => void this.sweep().catch(() => {}), this.timing.sweep);
            this.#sweeper.unref?.();
        }
    }

    /** Stop the sweep: the server closes. Its tasks' processes run on. */
    close(): void {
        clearInterval(this.#sweeper);
        this.#procs.close();
        this.#sweeper = undefined;
    }

    queuedCount(conversationId: ConversationId): number {
        return this.#turnsHelper.queuedCount(conversationId);
    }

    activeHeavyTurns(): number {
        return this.#turnsHelper.activeHeavyTurns();
    }

    holdsTurn(conversationId: ConversationId, item: BackgroundTask): boolean {
        return this.#turnsHelper.holdsTurn(conversationId, item);
    }

    async heavyTurns(
        source: ConversationId,
        viewer: string | undefined,
    ): Promise<{ title?: string; since: number }[]> {
        return this.#turnsHelper.heavyTurns(source, viewer);
    }

    takesTurns(): boolean {
        return this.#turnsHelper.takesTurns();
    }

    #marker(conversationId: ConversationId, id: string): string {
        return `${this.#app.dataDir}#${String(conversationId)}/${id}`;
    }

    async #stored(conversationId: ConversationId, id: string): Promise<BackgroundTask | undefined> {
        const items = (await this.#app.harness.snapshot(BackgroundDoc, conversationId, context))
            ?.items;

        return items !== undefined && Object.hasOwn(items, id) ? items[id] : undefined;
    }

    #ref(conversationId: ConversationId, item: BackgroundTask): TaskRef {
        // POSIX needs no path. Windows checks its pid files on use, including after asynchronous process scans.
        const files = () => join(this.#logs.dir(conversationId), item.id);

        return {
            pid: item.pid,
            ...(item.startTicks === undefined ? {} : { startTicks: item.startTicks }),
            ...(item.boot === undefined ? {} : { boot: item.boot }),
            marker: this.#marker(conversationId, item.id),
            get files() {
                return files();
            },
            startedAt: item.startedAt,
        };
    }

    /**
     * Whether a task still runs: any process of its group. A process that left the group (a daemon, `setsid`) does not
     * keep it running, or a build tool's daemon would hold one of the session's places for good and its end would never
     * be told; it is named when the task ends (`#left`), and a stop ends it, also after.
     */
    async #alive(
        conversationId: ConversationId,
        item: BackgroundTask,
        fresh = false,
    ): Promise<boolean | undefined> {
        if (item.neverSpawned) {
            return false;
        }

        const members = await this.#procs.members(this.#ref(conversationId, item), fresh);

        return members === undefined ? undefined : members.length > 0;
    }

    async #processEvidence(
        conversationId: ConversationId,
        item: BackgroundTask,
    ): Promise<ProcessEvidence> {
        const group = await this.#alive(conversationId, item, true);
        const left = await this.#left(conversationId, item);

        return {
            group,
            left,
            processAlive: left.length > 0 || group,
            processObservedAt: this.#app.now(),
        };
    }

    /** The processes with a task's marker that still run outside its group: what it left behind. */
    #left(conversationId: ConversationId, item: BackgroundTask): Promise<number[]> {
        return item.neverSpawned
            ? Promise.resolve([])
            : this.#procs.left(this.#ref(conversationId, item));
    }

    /** Send a signal to every process of a task: its group, and each process with its marker, found afresh. */
    #signal(
        conversationId: ConversationId,
        item: BackgroundTask,
        name: "SIGTERM" | "SIGKILL",
        authorize?: () => void,
    ): Promise<void> {
        return this.#procs.signal(this.#ref(conversationId, item), name, authorize);
    }

    /** Ask every process of a task to stop, and force what is left after the grace period. */
    async #kill(
        conversationId: ConversationId,
        item: BackgroundTask,
        authorize?: () => void,
    ): Promise<void> {
        authorize?.();
        await this.#signal(conversationId, item, "SIGTERM", authorize);

        const until = Date.now() + this.timing.grace;

        while (
            Date.now() < until &&
            ((await this.#alive(conversationId, item, true)) ||
                (await this.#left(conversationId, item)).length > 0)
        ) {
            await wait(100);
        }

        authorize?.();
        await this.#signal(conversationId, item, "SIGKILL", authorize);
    }

    /** Wait while any process of the task runs, then record how it ended. */
    async #watch(id: string, runtime: Runtime, context: Context): Promise<void> {
        return watchBackgroundTask(
            {
                timing: this.timing,
                sizes: this.sizes,
                now: () => this.#app.now(),
                scheduleSessions: () => this.#app.scheduleSessions(),
                commit: (fn, ctx) => this.#app.harness.commit(fn, ctx),
                stored: (cid, taskId) => this.#stored(cid, taskId),
                recover: (rt, item, ctx) => this.#recover(rt, item, ctx),
                end: (cid, item) => this.#logs.end(cid, item),
                trimLog: (cid, taskId) => this.#logs.trimLog(cid, taskId),
                outputEvidence: (cid, item) => this.#logs.outputEvidence(cid, item),
                removeFiles: (cid, ids) => this.#logs.removeFiles(cid, ids),
                queued: (cid, item) => this.#turnsHelper.queued(cid, item),
                ref: (cid, item) => this.#ref(cid, item),
                ...(this.#procs.cpu === undefined
                    ? {}
                    : { cpu: (taskRef: TaskRef) => this.#procs.cpu!(taskRef) }),
                shareTurns: () => this.#shareTurns(),
                alive: (cid, item, fresh) => this.#alive(cid, item, fresh),
                kill: (cid, item, authorize) => this.#kill(cid, item, authorize),
                activeOwner: (cid, personId) => this.#app.activeOwner(cid, personId),
                signal: (cid, item, name) => this.#signal(cid, item, name),
                exitCodes: (cid, taskId) => this.#exitCodes(cid, taskId),
                processEvidence: (cid, item) => this.#processEvidence(cid, item),
                ended: (stored, codes, left) => this.#ended(stored, codes, left),
                prune: (doc, cid) => this.#prune(doc, cid),
            },
            id,
            runtime,
            context,
        );
    }

    /**
     * Record how a task ended, from the codes its wrapper wrote (with none, it is lost), when (the time of that file:
     * a task that ended while the server was down ended then), and what it left running. Runs inside a commit.
     */
    #ended(
        stored: BackgroundTask,
        codes: { code: number; log: number; at: number } | undefined,
        left: number[] = [],
    ): void {
        stored.status = codes === undefined ? "lost" : "exited";
        stored.endedAt = Math.min(codes?.at ?? Infinity, this.#app.now());

        if (stored.notify) {
            stored.untold = true;
        }

        if (left.length > 0) {
            stored.left = left;
        }

        if (codes !== undefined) {
            stored.code = codes.code;

            if (codes.log !== 0) {
                stored.logFailed = codes.log;
            }
        }
    }

    /** The exit codes the wrapper wrote, the command's and its log's; undefined while there are none. */
    #exitCodes(
        conversationId: ConversationId,
        id: string,
    ): { code: number; log: number; at: number } | undefined {
        try {
            const path = this.#logs.exitFile(conversationId, id);
            const text = readFileSync(path, "utf8").trim();
            const codes = /^(\d+)(?: (\d+))?$/.exec(text);

            return codes === null
                ? undefined
                : {
                      code: Number(codes[1]),
                      log: Number(codes[2] ?? 0),
                      at: statSync(path).mtimeMs,
                  };
        } catch {
            return undefined;
        }
    }

    /**
     * A start a crash cut off before its process was recorded. Its processes, found by their marker, are adopted: the
     * group's leader, or what is left of the group. With none, its exit code tells that it ran and ended; with neither,
     * how it went cannot be known (it may have run and ended without its code, or never started).
     */
    async #recover(runtime: Runtime, item: BackgroundTask, context: Context): Promise<boolean> {
        const conversationId = runtime.conversationId;

        // Slow preparation or assignment is not a crash. Only the local launcher can release its gate.
        if (this.#launching.has(this.#marker(conversationId, item.id))) {
            return false;
        }

        const found = await this.#procs.find(this.#ref(conversationId, item));

        if (found === undefined) {
            return false;
        }

        if (found !== null) {
            await this.#app.harness.commit(async (tx) => {
                const stored = (await tx.doc(BackgroundDoc, conversationId)).items[item.id];

                if (stored?.status !== "starting") {
                    return;
                }

                stored.status = "running";
                stored.pid = found.pid;
                stored.processAlive = true;
                stored.processObservedAt = this.#app.now();

                if (found.start !== undefined) {
                    stored.startTicks = found.start;
                }
            }, context);

            return false;
        }

        const codes = this.#exitCodes(conversationId, item.id);
        const observation = await this.#processEvidence(conversationId, item);

        if (observation.processAlive !== false) {
            return false;
        }

        let pruned: string[] = [];

        await runtime.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, conversationId);
            const stored = doc.items[item.id];

            if (stored?.status !== "starting") {
                return finished;
            }

            this.#ended(stored, codes, observation.left);
            Object.assign(stored, this.#logs.outputEvidence(conversationId, stored));
            recordObservation(stored, observation);
            pruned = await this.#prune(doc, conversationId);

            return stored.notify
                ? ({ status: "running", checkpoint: { phase: "tell" } } as const)
                : finished;
        }, context);

        this.#logs.removeFiles(conversationId, pruned);

        return true;
    }

    summarizeEnd(
        prefix: string,
        summarize: (
            tail: string,
            id: string,
            item: BackgroundTask,
            conversationId: ConversationId,
        ) => string | undefined,
    ): () => void {
        return this.#tellHelper.summarizeEnd(prefix, summarize);
    }

    describe(conversationId: ConversationId, item: BackgroundTask, max = 120): string {
        return this.#tellHelper.describe(conversationId, item, max);
    }

    async sweep(): Promise<void> {
        let folders: string[];

        try {
            folders = readdirSync(this.#app.managedStorage.root("background"));
        } catch {
            return;
        }

        for (const folder of folders) {
            if (!/^[1-9]\d*$/.test(folder) || !Number.isSafeInteger(Number(folder))) {
                continue;
            }

            const conversationId = Number(folder) as unknown as ConversationId;
            let names: string[] = [];

            try {
                names = readdirSync(this.#logs.dir(conversationId));
            } catch {
                continue;
            }

            // Files of a task no longer recorded (a crash between its record going and its files): they go, once a
            // minute old, so a start whose files come just before its record is left alone.
            // A document that cannot be read leaves every file alone: only trimming goes on.
            let items: Record<string, BackgroundTask> | undefined;

            try {
                items =
                    (await this.#app.harness.snapshot(BackgroundDoc, conversationId, context))
                        ?.items ?? {};
            } catch {
                items = undefined;
            }

            const ids = new Set<string>();

            for (const name of names) {
                const id = /^(\w+)\.(?:log(?:\.[a-z]{6})?|exit|queued)$/.exec(name)?.[1];

                if (id === undefined) {
                    continue;
                }

                if (items !== undefined && !Object.hasOwn(items, id)) {
                    try {
                        const path = join(this.#logs.dir(conversationId), name);

                        if (Date.now() - statSync(path).mtimeMs > 60_000) {
                            rmSync(path, { force: true });
                        }
                    } catch {
                        // Gone already.
                    }

                    continue;
                }

                ids.add(id);
            }

            for (const id of ids) {
                this.#logs.trimLog(conversationId, id);
            }

            if (items !== undefined && Object.keys(items).length > this.sizes.keepEnded) {
                await this.#retireDaemons(conversationId, items);
            }
        }
    }

    #needsStopHandle(item: BackgroundTask): boolean {
        return !!item.left?.length || (item.processAlive ?? item.processObservedAt !== undefined);
    }

    /** Release a terminal stop handle only after a fresh scan. Never scan processes inside a transaction. */
    async #retireDaemons(conversationId: ConversationId, items: Record<string, BackgroundTask>) {
        const cleared = new Map<string, number>();

        for (const item of Object.values(items)) {
            if (
                item.status === "starting" ||
                item.status === "running" ||
                !this.#needsStopHandle(item)
            ) {
                continue;
            }

            const observation = await this.#processEvidence(conversationId, item);

            if (observation.processAlive === false) {
                cleared.set(item.id, observation.processObservedAt);
            }
        }

        if (cleared.size === 0) {
            return;
        }

        const pruned = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, conversationId);

            for (const [id, at] of cleared) {
                const row = doc.items[id];

                if (row !== undefined && row.processObservedAt === items[id]!.processObservedAt) {
                    delete row.left;
                    row.processAlive = false;
                    row.processObservedAt = at;
                }
            }

            return this.#prune(doc, conversationId);
        }, context);

        this.#logs.removeFiles(conversationId, pruned);
    }

    /** Keep one task's log under the limit: its oldest segments go while more than the limit is left, but the last two. */
    /**
     * Ended tasks past the last few leave the document; their files go once the commit holds (`#removeFiles`). One not
     * yet told stays for its message, which a batch gathers; up to `keepUntold`, so a message that never goes keeps none
     * for good.
     */
    async #prune(doc: BackgroundState, conversationId: ConversationId): Promise<string[]> {
        const items = doc.items;
        let untold = 0;
        const ended = Object.values(items)
            .filter(
                (item) =>
                    item.status !== "running" &&
                    item.status !== "starting" &&
                    !this.#launching.has(this.#marker(conversationId, item.id)) &&
                    !this.#needsStopHandle(item),
            )
            .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
            .slice(this.sizes.keepEnded)
            .filter((item) => item.untold !== true || ++untold > this.sizes.keepUntold);

        for (const item of ended) {
            delete items[item.id];
        }

        if (ended.length > 0) {
            doc.adverse = recentAdverse([
                ...ended.map((item) => summary(item)),
                ...(doc.adverse ?? []),
            ]);
        }

        return ended.map((item) => item.id);
    }

    #check(conversationId: ConversationId): void {
        if (!this.running) {
            throw new AppError("conflict", "Background tasks are turned off in Extensions.");
        }

        const meta = this.#app.sessionMeta(conversationId);

        if (meta === undefined) {
            throw new AppError("invalid", "Only sessions can run background tasks, not subagents.");
        }

        if (meta.pip !== undefined) {
            throw new AppError("invalid", "PiP does not run commands.");
        }
    }

    /** A stop and a resume of one observed attempt cannot overlap. Nothing needs unlocking after a crash. */
    async #control<T>(
        conversationId: ConversationId,
        expectedAttempt: string,
        act: () => Promise<T>,
    ): Promise<T> {
        const key = `${conversationId}:${expectedAttempt}`;
        const previous = this.#controls.get(key);
        const { promise, resolve } = Promise.withResolvers<void>();

        this.#controls.set(key, promise);

        try {
            await previous;

            return await act();
        } finally {
            resolve();

            if (this.#controls.get(key) === promise) {
                this.#controls.delete(key);
            }
        }
    }

    /**
     * Start a command in the background. Throws an AppError Pi can act on when it may not start. A start that `signal`
     * cancels before its process starts leaves nothing behind.
     */
    async start(
        conversationId: ConversationId,
        request: BackgroundStart,
        signal?: AbortSignal,
    ): Promise<BackgroundView> {
        const start = () => this.#start(conversationId, request, signal);

        return request.expectedAttempt === undefined
            ? start()
            : this.#control(conversationId, request.expectedAttempt, start);
    }

    /** A guarded tool mutation stays bound to the requester who started this call. */
    async controlJob(
        conversationId: ConversationId,
        control: { jobId: string; expectedAttempt: string } & (
            ({ action: "start" } & Omit<BackgroundStart, "requestedBy">) | { action: "stop" }
        ),
        signal?: AbortSignal,
    ): Promise<BackgroundView> {
        const requestedBy = this.#app.attribution.requesterOf(conversationId);

        if (requestedBy === undefined) {
            throw new AppError("forbidden", "A job control needs a current requester.");
        }

        const authorize = () => {
            signal?.throwIfAborted();

            if (
                this.#app.attribution.requesterOf(conversationId) !== requestedBy ||
                this.#app.activeOwner(conversationId, requestedBy) === undefined
            ) {
                throw new AppError("forbidden", "The current requester cannot control this job.");
            }
        };

        authorize();

        if (control.action === "stop") {
            return this.stopJob(
                conversationId,
                control.jobId,
                control.expectedAttempt,
                requestedBy,
                signal,
                authorize,
            );
        }

        const result = await this.#control(conversationId, control.expectedAttempt, () =>
            this.#start(conversationId, { ...control, requestedBy }, signal, authorize),
        );

        authorize();

        return result;
    }

    async #start(
        conversationId: ConversationId,
        request: BackgroundStart,
        signal?: AbortSignal,
        authorize?: () => void,
    ): Promise<BackgroundView> {
        const app = this.#app;

        this.#check(conversationId);

        const requireRequester = () => {
            authorize?.();

            if (app.activeOwner(conversationId, request.requestedBy) === undefined) {
                throw new AppError(
                    "forbidden",
                    "A background task needs someone who can steer here.",
                );
            }
        };

        requireRequester();
        const command = request.command.trim();

        if (command === "") {
            throw new AppError("invalid", "Say what command to run.");
        }

        if (command.length > MAX_COMMAND) {
            throw new AppError(
                "too_large",
                `A command can have ${MAX_COMMAND} characters at most.`,
            );
        }

        const cwd = app.cwdOf(conversationId);

        // A workspace URI (`ssh://…`) names another machine: a process here cannot run there.
        if (app.workspaceScheme(cwd) !== undefined) {
            throw new AppError(
                "invalid",
                "Background tasks are not available for remote workspaces.",
            );
        }

        // Where a task's processes cannot be told from others that took their ids, a stop could hit those: none starts.
        const unsupported = await this.#procs.unsupported();

        if (unsupported !== undefined) {
            throw new AppError("not_implemented", unsupported);
        }

        if (!existsSync(cwd)) {
            throw new AppError("invalid", `The session's folder is not there: ${cwd}`);
        }

        signal?.throwIfAborted();

        if ((request.jobId === undefined) !== (request.expectedAttempt === undefined)) {
            throw new AppError("invalid", "A resume needs both jobId and expectedAttempt.");
        }

        // Probe outside the transaction. The reservation rechecks the exact immutable attempt inside it.
        const observed =
            request.expectedAttempt === undefined
                ? undefined
                : await this.#stored(conversationId, request.expectedAttempt);
        const cannotConfirmEmpty =
            observed !== undefined &&
            observed.requestedBy === request.requestedBy &&
            observed.jobId === request.jobId &&
            !observed.superseded &&
            observed.status !== "running" &&
            observed.status !== "starting" &&
            ((await this.#alive(conversationId, observed, true)) !== false ||
                (await this.#left(conversationId, observed)).length !== 0);

        // Reserved with its watch in one commit: the limit and the key hold for starts at the same time.
        const reserved = await app.harness.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, conversationId);

            const items = Object.values(doc.items);
            const receipt =
                request.key === undefined
                    ? undefined
                    : await tx.doc(
                          BackgroundCallDoc,
                          conversationId,
                          createHash("sha256").update(request.key).digest("hex"),
                          null,
                      );
            const same =
                receipt === undefined
                    ? undefined
                    : receipt.attemptId !== ""
                      ? doc.items[receipt.attemptId]
                      : items.find((item) => item.key === request.key);

            requireRequester();

            if (
                (same !== undefined && same.requestedBy !== request.requestedBy) ||
                (receipt?.attemptId && receipt.requestedBy !== request.requestedBy)
            ) {
                throw new AppError("forbidden", "The original requester must replay this launch.");
            }

            if (same !== undefined) {
                if (
                    same.resumedFrom !== request.expectedAttempt ||
                    (request.jobId !== undefined && same.jobId !== request.jobId)
                ) {
                    throw new AppError(
                        "conflict",
                        "This launch key belongs to a different attempt.",
                    );
                }

                return { item: JSON.parse(JSON.stringify(same)) as BackgroundTask, fresh: false };
            }

            if (receipt?.attemptId) {
                throw new AppError(
                    "gone",
                    `Attempt ${receipt.attemptId} is no longer retained. This call will not start it again.`,
                );
            }

            const previous =
                request.jobId === undefined
                    ? undefined
                    : currentAttempt(doc.items, request.jobId, request.expectedAttempt!);

            if (previous !== undefined && previous.requestedBy !== request.requestedBy) {
                throw new AppError("forbidden", "Only the original requester can resume this job.");
            }

            if (
                previous !== undefined &&
                (previous.status === "starting" ||
                    previous.status === "running" ||
                    this.#launching.has(this.#marker(conversationId, previous.id)) ||
                    observed?.endedAt === undefined ||
                    cannotConfirmEmpty)
            ) {
                throw new AppError(
                    "conflict",
                    "Cannot confirm the expected attempt ended with no remaining processes. Check jobs before resuming.",
                );
            }

            const busy = items.filter(
                (item) => item.status === "running" || item.status === "starting",
            ).length;

            if (busy >= this.limits.running) {
                throw new AppError(
                    "conflict",
                    `A session can run ${this.limits.running} background tasks at once. Stop one first.`,
                );
            }

            const serial = doc.nextAttemptId ?? 0x1000000;
            const id = serial.toString(16).padStart(6, "0");

            if (!Number.isSafeInteger(serial) || Object.hasOwn(doc.items, id)) {
                throw new AppError("conflict", "Cannot reserve a new background attempt safely.");
            }

            doc.nextAttemptId = serial + 1;

            if (previous !== undefined) {
                previous.superseded = true;
            }

            if (receipt !== undefined) {
                receipt.attemptId = id;

                if (request.requestedBy !== undefined) {
                    receipt.requestedBy = request.requestedBy;
                }
            }

            const taskId = await tx.createTask(
                this.task,
                { backgroundId: id },
                { ownership: { kind: "conversation" }, background: true, conversationId },
            );
            const item: BackgroundTask = {
                id,
                jobId: previous === undefined ? randomUUID() : previous.jobId,
                attempt: previous === undefined ? 1 : (previous.attempt ?? 1) + 1,
                ...(previous === undefined ? {} : { resumedFrom: previous.id }),
                command,
                cwd,
                pid: 0,
                ...(this.#procs.boot === undefined ? {} : { boot: this.#procs.boot }),
                segment: this.sizes.segment,
                startedAt: app.now(),
                status: "starting",
                notify: request.notify !== false,
                quietMs:
                    request.quietMinutes === undefined
                        ? this.limits.taskQuietMs
                        : Math.max(0, request.quietMinutes) * 60_000,
                ...(request.requestedBy === undefined ? {} : { requestedBy: request.requestedBy }),
                taskId,
                ...(request.key === undefined ? {} : { key: request.key }),
                read: 0,
            };

            authorize?.();
            doc.items[id] = item;

            return { item: JSON.parse(JSON.stringify(item)) as BackgroundTask, fresh: true };
        }, context);

        // A call run again finds what it reserved, and never starts it twice: a start cut off is recovered by its watch.
        if (!reserved.fresh) {
            authorize?.();

            return this.#current(conversationId, reserved.item);
        }

        const item = reserved.item;
        const launch = this.#marker(conversationId, item.id);

        this.#launching.add(launch);
        let spawnAttempted = false;

        try {
            const added = await app.commandEnvs.for(
                { conversationId: Number(conversationId), command, cwd },
                signal,
            );

            signal?.throwIfAborted();

            // Stopped while its environment was made: it does not start. (A stop after this look still finds it: the
            // record below sees the stop, and ends the process.)
            await this.beforeSpawn?.();

            if ((await this.#stored(conversationId, item.id))?.status !== "starting") {
                throw new AppError("conflict", "The task was stopped before it started.");
            }

            signal?.throwIfAborted();
            requireRequester();
            this.#needsSplit();

            const turn = request.heavy === true && this.takesTurns();
            const env = this.#spawnEnv(conversationId, item, added, turn);
            const ref = this.#ref(conversationId, item);

            // The adapter can throw after it creates a process but before it returns a PID.
            spawnAttempted = true;
            const { pid: spawned, start } = await this.#procs
                .spawn(WRAPPER, item.cwd, env, ref, authorize)
                .catch((error: Error) => {
                    authorize?.();

                    throw new AppError("internal", error.message);
                });

            item.pid = spawned;

            if (start !== undefined && Number.isFinite(start)) {
                item.startTicks = start;
            }

            await this.beforeRecord?.();

            const recorded = await app.harness.commit(async (tx) => {
                const stored = (await tx.doc(BackgroundDoc, conversationId)).items[item.id];

                authorize?.();

                // Stopped while it started: it does not run on.
                if (stored?.status !== "starting") {
                    return false;
                }

                stored.status = "running";
                stored.pid = spawned;

                if (item.startTicks !== undefined) {
                    stored.startTicks = item.startTicks;
                }

                return true;
            }, context);

            if (!recorded) {
                await this.#forget(conversationId, item, true, false);
            } else if (turn) {
                await this.#turnsHelper.turnTaken(
                    conversationId,
                    item,
                    this.#marker(conversationId, item.id),
                );
            }

            return this.#current(
                conversationId,
                (await this.#stored(conversationId, item.id)) ?? item,
            );
        } catch (error) {
            if (!(error instanceof StartCutOff)) {
                await this.#forget(conversationId, item, signal?.aborted === true, !spawnAttempted);
            }

            throw error;
        } finally {
            this.#launching.delete(launch);
        }
    }

    /** Throws when `split`, which writes the logs, is not on this machine; looked for again until it is found. */
    #needsSplit(): void {
        const shell = this.#procs.shell();

        this.#split ||=
            shell !== undefined &&
            spawnSync(shell, ["-p", "-c", "command -v split"], {
                stdio: "ignore",
                windowsHide: true,
            }).status === 0;

        if (!this.#split) {
            throw new AppError(
                "internal",
                "Background tasks need the split command (coreutils), and it is not on this machine's PATH.",
            );
        }
    }

    #spawnEnv(
        conversationId: ConversationId,
        item: BackgroundTask,
        added: Record<string, string>,
        turn: boolean,
    ): NodeJS.ProcessEnv {
        this.#logs.dir(conversationId, true);

        return {
            ...process.env,
            ...added,
            [BACKGROUND_MARKER]: this.#marker(conversationId, item.id),
            PI_POCKET_BACKGROUND_COMMAND: item.command,
            PI_POCKET_BACKGROUND_EXIT: this.#logs.exitFile(conversationId, item.id),
            PI_POCKET_BACKGROUND_LOG: this.#logs.logPrefix(conversationId, item.id),
            PI_POCKET_BACKGROUND_SEGMENT: String(item.segment ?? SEGMENT_BYTES),
            // Empty unless it is heavy: never one from the server's own environment.
            PI_POCKET_BACKGROUND_TURN: turn
                ? join(this.#app.managedStorage.root("background"), "heavy")
                : "",
            PI_POCKET_BACKGROUND_TURNS: String(turn ? this.#shareTurns() : 1),
        };
    }

    /** Write the owner's count of turns where waiting wrappers read it (`TURN`), when it changed; returns it. */
    #shareTurns(): number {
        const turns = Math.max(1, Math.floor(this.limits.heavy));

        if (turns !== this.#sharedTurns) {
            try {
                writeFileSync(
                    join(this.#app.managedStorage.root("background"), "heavy.turns"),
                    `${turns}\n`,
                );
                this.#sharedTurns = turns;
            } catch {
                // The wrappers keep the count they started with.
            }
        }

        return turns;
    }

    /** Finish a failed reservation and keep the replacement in its job's history. */
    async #forget(
        conversationId: ConversationId,
        item: BackgroundTask,
        cancelled: boolean,
        neverSpawned: boolean,
    ): Promise<void> {
        if (!neverSpawned) {
            if (item.pid > 0) {
                await this.#procs
                    .killSpawned(this.#ref(conversationId, item), item.pid)
                    .catch(() => undefined);
            }

            await this.#signal(conversationId, item, "SIGKILL").catch(() => undefined);
        }

        const observation = neverSpawned
            ? { processAlive: false, processObservedAt: this.#app.now(), left: [] }
            : await this.#processEvidence(conversationId, item).catch(() => ({
                  processAlive: undefined,
                  processObservedAt: this.#app.now(),
                  left: [],
              }));
        const removed = await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(BackgroundDoc, conversationId);
            const stored = doc.items[item.id];

            if (stored !== undefined) {
                if (neverSpawned) {
                    stored.neverSpawned = true;
                } else if (item.pid > 0) {
                    stored.pid = item.pid;

                    if (item.startTicks !== undefined) {
                        stored.startTicks = item.startTicks;
                    } else {
                        delete stored.startTicks;
                    }
                }

                recordObservation(stored, observation);

                if (observation.left.length > 0) {
                    stored.left = observation.left;
                }
            }

            if (stored?.status === "starting") {
                stored.status = cancelled ? "stopped" : "lost";
                stored.endedAt = this.#app.now();
                stored.notify = false;

                if (!cancelled) {
                    stored.launchFailed = true;
                }

                if (stored.resumedFrom === undefined && observation.processAlive === false) {
                    // Only a proved-empty initial failure can give up its stop handle.
                    doc.adverse = recentAdverse([summary(stored), ...(doc.adverse ?? [])]);
                    delete doc.items[item.id];
                }
            }

            const pruned = await this.#prune(doc, conversationId);

            // A retained attempt still needs its Windows identity and completion records.
            return doc.items[item.id] === undefined ? [item.id, ...pruned] : pruned;
        }, context);

        await this.#app.harness.abortTask(item.taskId, context).catch(() => undefined);
        this.#logs.removeFiles(conversationId, removed);
    }

    async read(
        conversationId: ConversationId,
        id: string,
        pin?: (range: ByteRange) => Promise<ByteRange>,
    ): Promise<{ item: BackgroundView; text: string; skipped: number } | undefined> {
        return this.#logs.read(conversationId, id, pin);
    }

    async head(
        conversationId: ConversationId,
        id: string,
        bytes = 32_768,
    ): Promise<{ item: BackgroundView; text: string } | undefined> {
        return this.#logs.head(conversationId, id, bytes);
    }

    async lines(
        conversationId: ConversationId,
        id: string,
        from: number,
        bytes = 1_048_576,
    ): Promise<{ item: BackgroundView; text: string; to: number; gone: number } | undefined> {
        return this.#logs.lines(conversationId, id, from, bytes);
    }

    async output(
        conversationId: ConversationId,
        id: string,
        options: { from?: number; chars?: number } = {},
    ): Promise<
        | { item: BackgroundView; text: string; from: number; to: number; skipped: number }
        | undefined
    > {
        return this.#logs.output(conversationId, id, options);
    }

    #stopDeps() {
        return {
            harness: this.#app.harness,
            task: this.task,
            now: () => this.#app.now(),
            graceMs: () => this.timing.grace,
            stored: (cid: ConversationId, id: string) => this.#stored(cid, id),
            processEvidence: (cid: ConversationId, item: BackgroundTask) =>
                this.#processEvidence(cid, item),
            kill: (cid: ConversationId, item: BackgroundTask, authorize?: () => void) =>
                this.#kill(cid, item, authorize),
            outputEvidence: (cid: ConversationId, item: BackgroundTask) =>
                this.#logs.outputEvidence(cid, item),
            tellTask: (tx: Tx, cid: ConversationId, id: string) => this.#tellTask(tx, cid, id),
            control: <T>(cid: ConversationId, key: string, run: () => Promise<T>) =>
                this.#control(cid, key, run),
            activeOwner: (cid: ConversationId, personId: string | undefined) =>
                this.#app.activeOwner(cid, personId),
        };
    }

    async stop(
        conversationId: ConversationId,
        id: string,
        by: "pi" | "person" = "pi",
    ): Promise<BackgroundTask | undefined> {
        return this.#stop(conversationId, id, by);
    }

    async #stop(
        conversationId: ConversationId,
        id: string,
        by: "pi" | "person",
        authorize?: () => void,
    ): Promise<BackgroundTask | undefined> {
        return stopBackgroundTask(this.#stopDeps(), conversationId, id, by, authorize);
    }

    async stopJob(
        conversationId: ConversationId,
        jobId: string,
        expectedAttempt: string,
        requestedBy: string | undefined,
        signal?: AbortSignal,
        checkCurrent?: () => void,
    ): Promise<BackgroundTask> {
        return stopBackgroundJob(
            this.#stopDeps(),
            conversationId,
            jobId,
            expectedAttempt,
            requestedBy,
            signal,
            checkCurrent,
        );
    }

    async jobs(conversationId: ConversationId): Promise<{
        jobs: BackgroundJobView[];
        recentAdverse: BackgroundJobSummary[];
        truncated: boolean;
    }> {
        const doc = await this.#app.harness.snapshot(BackgroundDoc, conversationId, context);
        const items = Object.values(doc?.items ?? {});
        const active = (row: BackgroundTask) =>
            Number(row.status === "starting" || row.status === "running");
        const heads = items
            .filter((row) => !row.superseded)
            .sort(
                (a, b) =>
                    active(b) - active(a) ||
                    (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt),
            );
        const jobs = heads.slice(0, JOB_LIMIT).map((item) => ({
            ...summary(item),
            ...(this.#turnsHelper.queued(conversationId, item) ? { queued: true as const } : {}),
        }));
        const adverse = [...items.map((item) => summary(item)), ...(doc?.adverse ?? [])].filter(
            (item) => item.outcome !== undefined && item.outcome !== "exited",
        );

        return {
            jobs,
            recentAdverse: recentAdverse(adverse),
            truncated: heads.length > JOB_LIMIT || adverse.length > ADVERSE_LIMIT,
        };
    }

    /** A session's background tasks: running ones first, then the latest to end. */
    async list(conversationId: ConversationId): Promise<BackgroundView[]> {
        const items = Object.values(
            (await this.#app.harness.snapshot(BackgroundDoc, conversationId, context))?.items ?? {},
        );
        const live = (item: BackgroundTask) =>
            Number(item.status === "running" || item.status === "starting");

        return (await Promise.all(items.map((item) => this.#current(conversationId, item)))).sort(
            (a, b) => live(b) - live(a) || (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt),
        );
    }

    /**
     * A task as it is now: of what it left running when it ended, only what still runs (by its marker, so a pid used
     * again by another process does not count).
     */
    async #current(conversationId: ConversationId, item: BackgroundTask): Promise<BackgroundView> {
        const view: BackgroundView = this.#turnsHelper.queued(conversationId, item)
            ? { ...item, queued: true }
            : item;

        if (view.left === undefined) {
            return view;
        }

        const left = await this.#procs.stillLeft(this.#ref(conversationId, item), view.left);
        const { left: _was, ...rest } = view;

        return left.length === 0 ? rest : { ...view, left };
    }

    /** A task by its durable task's id, for Running now. */
    async byTask(
        conversationId: ConversationId,
        taskId: string,
    ): Promise<BackgroundView | undefined> {
        return (await this.list(conversationId)).find((item) => String(item.taskId) === taskId);
    }

    /** From what is known at once: for a count, tests, and checks. */
    alive(conversationId: ConversationId, item: BackgroundTask): boolean {
        return !item.neverSpawned && this.#procs.aliveSync(this.#ref(conversationId, item));
    }

    /** From a fresh look. */
    aliveNow(conversationId: ConversationId, item: BackgroundTask): Promise<boolean | undefined> {
        return this.#alive(conversationId, item, true);
    }
}
