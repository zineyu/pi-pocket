/**
 * Watch loop for a running background task: monitors process liveness, runaway/quiet limits, and exit adoption.
 */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { User } from "../../kernel/config.ts";
import { BackgroundDoc, type BackgroundState, type BackgroundTask } from "../../docs.ts";
import {
    CPU_LOOK_MS,
    CPU_SHARE,
    duration,
    finished,
    type ProcessEvidence,
    recordObservation,
    type Runtime,
    SUSTAINED_MS,
    TICK_MS,
    wait,
} from "./core.ts";
import type { TaskRef } from "../processes/index.ts";

export interface BackgroundWatchDeps {
    readonly timing: { look: number; grace: number; starting: number };
    readonly sizes: { maxLog: number; runaway: number; sustained: number };
    now(): number;
    scheduleSessions(): void;
    commit<T>(fn: (tx: Tx) => Promise<T>, context: Context): Promise<T>;
    stored(conversationId: ConversationId, id: string): Promise<BackgroundTask | undefined>;
    recover(runtime: Runtime, item: BackgroundTask, context: Context): Promise<boolean>;
    end(conversationId: ConversationId, item: BackgroundTask): number;
    trimLog(conversationId: ConversationId, id: string): void;
    outputEvidence(
        conversationId: ConversationId,
        item: BackgroundTask,
    ): Pick<BackgroundTask, "outputBytes" | "lastOutputAt">;
    removeFiles(conversationId: ConversationId, ids: readonly string[] | undefined): void;
    queued(conversationId: ConversationId, item: BackgroundTask): boolean;
    ref(conversationId: ConversationId, item: BackgroundTask): TaskRef;
    cpu?: (task: TaskRef) => Promise<number | undefined>;
    shareTurns(): number;
    alive(
        conversationId: ConversationId,
        item: BackgroundTask,
        fresh?: boolean,
    ): Promise<boolean | undefined>;
    kill(
        conversationId: ConversationId,
        item: BackgroundTask,
        authorize?: () => void,
    ): Promise<void>;
    steeringUser(id: ConversationId, personId: string | undefined): User | undefined;
    signal(
        conversationId: ConversationId,
        item: BackgroundTask,
        name: "SIGTERM" | "SIGKILL",
    ): Promise<void>;
    exitCodes(
        conversationId: ConversationId,
        id: string,
    ): { code: number; log: number; at: number } | undefined;
    processEvidence(conversationId: ConversationId, item: BackgroundTask): Promise<ProcessEvidence>;
    ended(
        stored: BackgroundTask,
        codes: { code: number; log: number; at: number } | undefined,
        left?: number[],
    ): void;
    prune(doc: BackgroundState, conversationId: ConversationId): Promise<string[]>;
}

export async function watchBackgroundTask(
    deps: BackgroundWatchDeps,
    id: string,
    runtime: Runtime,
    context: Context,
): Promise<void> {
    const conversationId = runtime.conversationId;
    const aborted = context.abortSignal;

    const stop = () => {
        if (aborted?.aborted) {
            throw aborted.reason ?? new Error("aborted");
        }
    };

    let item = await deps.stored(conversationId, id);

    // Reserved, and its process not recorded yet: the start is under way, or a crash cut it off.
    while (item?.status === "starting") {
        stop();

        if (deps.now() - item.startedAt > deps.timing.starting) {
            // Found ended, it is recorded with the step after in one commit: nothing is lost to a restart.
            if (await deps.recover(runtime, item, context)) {
                return;
            }
        }

        await wait(deps.timing.look, aborted);
        item = await deps.stored(conversationId, id);
    }

    // Ended elsewhere (a stop), or gone. A person's stop is still to be told (`stop`).
    if (item === undefined || item.status !== "running") {
        const tell = item?.notify === true && item.untold === true;

        return runtime.commit(
            () => (tell ? { status: "running", checkpoint: { phase: "tell" } } : finished),
            context,
        );
    }

    const watched = item;

    // Its log is kept short at each tick, apart from the looks at its processes: a command that writes faster than
    // the log can be kept (more than `runaway` bytes in a tick) is stopped, before it fills the disk.
    const tick = Math.min(TICK_MS, deps.timing.look);
    let written = deps.end(conversationId, watched);
    let measured = Date.now();
    // How far its output got, over the last `SUSTAINED_MS`: a writer slower than a burst, but steady, is stopped
    // once it wrote more than `sustained` times the log's limit in that time, whatever the machine's speed.
    const history: { at: number; end: number }[] = [{ at: measured, end: written }];
    let looked = Date.now();
    let lastObservation = 0;
    let wasQueued = deps.queued(conversationId, watched);
    let completion: ProcessEvidence | undefined;
    let timeoutPending = watched.timedOut === true;
    let runaway: string | undefined;
    // When its output last grew: one quiet for longer than its limit is stopped, and Pi is told. A heavy task that
    // waits for its turn is not quiet, nor is one at work that prints nothing: its CPU time grows.
    let grew = performance.now();
    const quietMs = watched.quietMs ?? 0;
    const cpuEvery = Math.min(CPU_LOOK_MS, quietMs / 4);
    const ref = deps.ref(conversationId, watched);
    let cpu =
        quietMs > 0 && deps.cpu !== undefined
            ? { at: performance.now(), used: await deps.cpu(ref) }
            : undefined;

    for (;;) {
        stop();

        if (timeoutPending) {
            await deps.kill(conversationId, watched, stop);
            break;
        }

        if (deps.steeringUser(conversationId, watched.requestedBy) === undefined) {
            runaway = "its requester can no longer steer here";
            await deps.kill(conversationId, watched);
            break;
        }

        deps.trimLog(conversationId, watched.id);

        // How fast it writes, over the time that passed (a server slowed down makes a tick longer, not its output
        // faster): more than `runaway` bytes in a tick's time is more than its log can be kept for.
        const now = deps.end(conversationId, watched);
        const elapsed = Math.max(Date.now() - measured, tick);

        history.push({ at: Date.now(), end: now });

        while (history.length > 1 && Date.now() - history[0]!.at > SUSTAINED_MS) {
            history.shift();
        }

        const steady = now - history[0]!.end > deps.sizes.maxLog * deps.sizes.sustained;

        if (steady || (now - written) / elapsed > deps.sizes.runaway / tick) {
            runaway = steady
                ? `it wrote more than ${Math.round((deps.sizes.maxLog * deps.sizes.sustained) / 1024 / 1024)} MB of output in ${SUSTAINED_MS / 1000} seconds, more than its log can keep`
                : `it wrote more than ${Math.round(deps.sizes.runaway / 1024 / 1024)} MB of output in ${tick} ms, faster than its log can be kept`;
            // At once, with no grace: a writer that took its time to stop would write on all the while.
            await deps.signal(conversationId, watched, "SIGKILL");

            for (
                let wait_ = 0;
                wait_ < 20 && (await deps.alive(conversationId, watched, true));
                wait_++
            ) {
                deps.trimLog(conversationId, watched.id);
                await wait(50);
            }

            break;
        }

        const waiting = deps.queued(conversationId, watched);

        if (waiting !== wasQueued) {
            wasQueued = waiting;
            deps.scheduleSessions();
        }

        if (waiting) {
            deps.shareTurns();
        }

        if (now !== written || waiting) {
            grew = performance.now();
        }

        // Read again before a stop for quiet too, so CPU time of the last few seconds counts.
        if (
            cpu !== undefined &&
            performance.now() - cpu.at >=
                (performance.now() - grew >= quietMs ? Math.min(1000, cpuEvery) : cpuEvery)
        ) {
            const used = await deps.cpu?.(ref);
            const at = performance.now();

            if (
                used !== undefined &&
                cpu.used !== undefined &&
                used - cpu.used >= ((at - cpu.at) / 1000) * CPU_SHARE
            ) {
                grew = at;
            }

            cpu = { at, used };
        }

        const quietDue = quietMs > 0 && performance.now() - grew >= quietMs;

        written = now;
        measured = Date.now();

        if (quietDue || Date.now() - looked >= deps.timing.look) {
            looked = Date.now();
            const observationDue = looked - lastObservation >= 15_000;
            let alive: boolean | undefined = await deps.alive(
                conversationId,
                watched,
                quietDue || observationDue,
            );

            // A child can still be starting its program when the wrapper writes its exit code.
            if (alive === false) {
                await wait(Math.min(200, deps.timing.look * 2), aborted);
                const fresh = await deps.processEvidence(conversationId, watched);

                if (fresh.group === false) {
                    completion = fresh;
                    break;
                }

                alive = fresh.group;
            }

            // Commit the decision before the signal. A recovered watch finishes the same attempt's stop.
            if (quietDue && alive === true) {
                await runtime.commit(async (tx) => {
                    const stored = (await tx.doc(BackgroundDoc, conversationId)).items[id];

                    if (stored?.status === "running" && deps.end(conversationId, stored) === now) {
                        stored.timedOut = true;
                        stored.why = `it printed nothing${cpu?.used === undefined ? "" : " and used almost no CPU"} for ${duration(quietMs)}, its quiet limit`;
                        timeoutPending = true;
                    }

                    return undefined;
                }, context);

                if (timeoutPending) {
                    continue;
                }
            }

            if (observationDue) {
                lastObservation = Date.now();
                const at = deps.now();
                const evidence = deps.outputEvidence(conversationId, watched);

                await runtime.commit(async (tx) => {
                    const stored = (await tx.doc(BackgroundDoc, conversationId)).items[id];

                    if (stored?.status === "running") {
                        Object.assign(stored, evidence);
                        recordObservation(stored, {
                            processAlive: alive,
                            processObservedAt: at,
                        });
                    }

                    return undefined;
                }, context);
            }
        }

        await wait(tick, aborted);
    }

    stop();
    deps.trimLog(conversationId, watched.id);

    // The wrapper's file: a command stopped or killed with its wrapper leaves none.
    const codes = deps.exitCodes(conversationId, id);
    const observation = completion ?? (await deps.processEvidence(conversationId, watched));
    let pruned: string[] = [];

    await runtime.commit(async (tx) => {
        const doc = await tx.doc(BackgroundDoc, conversationId);
        const stored = doc.items[id];

        if (stored === undefined) {
            return finished;
        }

        if (stored.status !== "running") {
            return finished;
        }

        deps.ended(stored, codes, observation.left);
        Object.assign(stored, deps.outputEvidence(conversationId, stored));
        recordObservation(stored, observation);

        if (stored.timedOut) {
            stored.status = "stopped";
        }

        if (runaway !== undefined) {
            stored.status = "stopped";
            stored.why = runaway;
        }

        pruned = await deps.prune(doc, conversationId);

        return stored.notify
            ? ({ status: "running", checkpoint: { phase: "tell" } } as const)
            : finished;
    }, context);

    deps.removeFiles(conversationId, pruned);
}
