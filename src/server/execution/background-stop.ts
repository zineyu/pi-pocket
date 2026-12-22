/**
 * Guarded and unguarded stop orchestration for background tasks (`BackgroundTasks`).
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, Harness, Task, TaskId, Tx } from "@earendil-works/pi-durable";
import { BackgroundDoc, type BackgroundTask } from "../docs.ts";
import type { User } from "../kernel/config.ts";
import { AppError } from "../kernel/errors.ts";
import {
    currentAttempt,
    type ProcessEvidence,
    recordObservation,
    wait,
    type WatchInput,
    type WatchState,
} from "./background-core.ts";

const context = BACKGROUND_CONTEXT;

export interface BackgroundStopDeps {
    readonly harness: Pick<Harness, "abortTask" | "commit" | "snapshot">;
    readonly task: Task<WatchInput, WatchState, null, object>;
    now(): number;
    graceMs(): number;
    stored(conversationId: ConversationId, id: string): Promise<BackgroundTask | undefined>;
    processEvidence(conversationId: ConversationId, item: BackgroundTask): Promise<ProcessEvidence>;
    kill(
        conversationId: ConversationId,
        item: BackgroundTask,
        authorize?: () => void,
    ): Promise<void>;
    outputEvidence(
        conversationId: ConversationId,
        item: BackgroundTask,
    ): Pick<BackgroundTask, "outputBytes" | "lastOutputAt">;
    tellTask(tx: Tx, conversationId: ConversationId, id: string): Promise<TaskId>;
    control<T>(conversationId: ConversationId, jobKey: string, run: () => Promise<T>): Promise<T>;
    steeringUser(id: ConversationId, personId: string | undefined): User | undefined;
}

export async function stopBackgroundTask(
    deps: BackgroundStopDeps,
    conversationId: ConversationId,
    id: string,
    by: "pi" | "person",
    authorize?: () => void,
): Promise<BackgroundTask | undefined> {
    const item = await deps.stored(conversationId, id);

    authorize?.();

    if (item === undefined) {
        return undefined;
    }

    if (item.status !== "running" && item.status !== "starting") {
        const observe = () => deps.processEvidence(conversationId, item);
        let observation = await observe();

        if (observation.processAlive === true) {
            await deps.kill(conversationId, item, authorize);
            observation = await observe();
        }

        await deps.harness.commit(async (tx) => {
            const stored = (await tx.doc(BackgroundDoc, conversationId)).items[id];

            authorize?.();

            if (stored !== undefined) {
                recordObservation(stored, observation);

                if (observation.left.length > 0) {
                    stored.left = observation.left;
                } else {
                    delete stored.left;
                }
            }
        }, context);

        return deps.stored(conversationId, id);
    }

    if (
        authorize !== undefined &&
        (await deps.processEvidence(conversationId, item)).processAlive === undefined
    ) {
        throw new AppError(
            "conflict",
            "Process identity is unknown. This guarded stop did not signal the attempt.",
        );
    }

    authorize?.();

    if ((by === "person" && item.notify) || item.personStop) {
        await deps.harness.commit(async (tx) => {
            const stored = (await tx.doc(BackgroundDoc, conversationId)).items[id];

            if (stored === undefined) {
                return;
            }

            if (by === "person" && (stored.status === "running" || stored.status === "starting")) {
                stored.personStop = true;
            } else if (by !== "person") {
                delete stored.personStop;
            }
        }, context);
    }

    const stopContext: Context =
        authorize === undefined
            ? context
            : {
                  get abortSignal() {
                      try {
                          authorize();
                      } catch (error) {
                          return AbortSignal.abort(error);
                      }

                      return context.abortSignal;
                  },
                  telemetry: context.telemetry,
                  value: context.value.bind(context),
              };

    await deps.harness.abortTask(item.taskId, stopContext).catch(() => undefined);
    authorize?.();

    const until = Date.now() + deps.graceMs() + 3000;
    let now = await deps.stored(conversationId, id);

    while ((now?.status === "running" || now?.status === "starting") && Date.now() < until) {
        await wait(100);
        now = await deps.stored(conversationId, id);
    }

    if (now?.status === "running" || now?.status === "starting") {
        await deps.kill(conversationId, now, authorize);
        const observation = await deps.processEvidence(conversationId, now);

        await deps.harness.commit(async (tx) => {
            const stored = (await tx.doc(BackgroundDoc, conversationId)).items[id];

            authorize?.();

            if (stored?.status === "running" || stored?.status === "starting") {
                stored.status = "stopped";
                stored.endedAt = deps.now();
                recordObservation(stored, observation);
                Object.assign(stored, deps.outputEvidence(conversationId, stored));

                if (by === "person" && stored.personStop && stored.notify) {
                    if (stored.why === undefined) {
                        stored.by = "person";
                    }

                    stored.untold = true;
                    stored.taskId = await deps.tellTask(tx, conversationId, id);
                }

                delete stored.personStop;
            }
        }, context);
        now = await deps.stored(conversationId, id);
    }

    if (by === "person" && item.notify && now?.status === "stopped") {
        await deps.harness.commit(async (tx) => {
            const stored = (await tx.doc(BackgroundDoc, conversationId)).items[id];

            if (
                stored?.status !== "stopped" ||
                stored.toldAt !== undefined ||
                stored.by === "person" ||
                stored.why !== undefined
            ) {
                return;
            }

            stored.by = "person";
            stored.notify = true;
            stored.untold = true;
            stored.taskId = await tx.createTask(
                deps.task,
                { backgroundId: id },
                { ownership: { kind: "conversation" }, background: true, conversationId },
            );
        }, context);
        now = await deps.stored(conversationId, id);
    }

    return now;
}

export async function stopBackgroundJob(
    deps: BackgroundStopDeps,
    conversationId: ConversationId,
    jobId: string,
    expectedAttempt: string,
    requestedBy: string | undefined,
    signal?: AbortSignal,
    checkCurrent?: () => void,
): Promise<BackgroundTask> {
    const authorize = () => {
        checkCurrent?.();
        signal?.throwIfAborted();

        if (deps.steeringUser(conversationId, requestedBy) === undefined) {
            throw new AppError("forbidden", "Stopping a job needs someone who can steer here.");
        }
    };

    return deps.control(conversationId, expectedAttempt, async () => {
        authorize();
        const doc = await deps.harness.snapshot(BackgroundDoc, conversationId, context);

        authorize();
        const target = currentAttempt(doc?.items ?? {}, jobId, expectedAttempt);
        const result = await stopBackgroundTask(deps, conversationId, target.id, "pi", authorize);

        authorize();

        if (result === undefined) {
            throw new AppError("conflict", "The expected attempt is no longer available.");
        }

        return result;
    });
}
