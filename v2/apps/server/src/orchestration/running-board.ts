import type { RunningTask } from "@pi-pocket/shared";
import type { DurableRunner } from "../durable/runner.ts";

/**
 * Declarative Running Board projection. DurableRunner.listActive() resolves each
 * task through its registered describe(task) callback, so new task kinds need no edits here.
 */
export function listRunningBoard(durable: DurableRunner): RunningTask[] {
    return durable.listActive().map((task) => ({
        id: task.id,
        kind: task.kind,
        status: task.status,
        phase: task.phase,
        label: task.label,
        ...(task.detail === undefined ? {} : { detail: task.detail }),
        ...(task.sessionId === undefined ? {} : { sessionId: task.sessionId }),
        wakeAt: task.wakeAt,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
    }));
}
