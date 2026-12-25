import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, defineTask, type Task } from "@earendil-works/pi-durable";
import { LINKED_SESSION_MESSAGE_TAG, SUBAGENT_REPORT_TAG } from "@pi-pocket/shared";
import type { PiBridge } from "../agent/pi-bridge.ts";
import type { PiRuntime } from "../agent/pi-runtime.ts";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { TaskService } from "../tasks/service.ts";

const STALL_WATCH_TASK_KIND = "orchestration.stall-watch";

export const DEFAULT_STALL_CHECK_INTERVAL_MS = 15_000;
export const DEFAULT_STALL_THRESHOLD_MS = 5 * 60_000;

export interface StallWatchOptions {
    readonly intervalMs?: number;
    readonly thresholdMs?: number;
    readonly now?: () => number;
}

export interface StallWatchTaskInput {
    readonly intervalMs: number;
    readonly thresholdMs: number;
}

interface StallCheckpoint {
    alerted: Record<string, number>;
}

export interface StallWatchServiceDeps {
    readonly tasks: TaskService;
    readonly runtime: PiRuntime;
    readonly bridge: PiBridge;
    readonly sessions: SessionsService;
    readonly inbox: InboxService;
}

export const StallCheckpointDoc = defineDoc<{ alerted: Record<string, number> }>({
    kind: "pocket.stall-watch",
    version: 1,
    scope: "session",
    initial: () => ({ alerted: {} }),
    checkpointWhen: () => false,
});

function normalizeCheckpoint(value: unknown): StallCheckpoint {
    if (typeof value !== "object" || value === null || !("alerted" in value)) {
        return { alerted: {} };
    }

    const alerted = (value as { alerted?: unknown }).alerted;

    if (typeof alerted !== "object" || alerted === null || Array.isArray(alerted)) {
        return { alerted: {} };
    }

    const next: Record<string, number> = {};

    for (const [key, at] of Object.entries(alerted)) {
        if (typeof at === "number" && Number.isFinite(at)) {
            next[key] = at;
        }
    }

    return { alerted: next };
}

/**
 * One generic durable supervision task for all child sessions (subagents and team members).
 * A stalled active worker is reported to its parent through the unified inbox, at most once
 * per child/task pair; delivery idempotency and durable checkpoints survive restarts.
 */
export class StallWatchService {
    readonly #tasks: TaskService;
    readonly #runtime: PiRuntime;
    readonly #bridge: PiBridge;
    readonly #sessions: SessionsService;
    readonly #inbox: InboxService;
    readonly #intervalMs: number;
    readonly #thresholdMs: number;
    readonly #now: () => number;
    readonly #definition: Task<StallWatchTaskInput, { phase: "scan" }, unknown, object>;
    #taskId = "0";

    constructor(deps: StallWatchServiceDeps, options: StallWatchOptions = {}) {
        this.#tasks = deps.tasks;
        this.#runtime = deps.runtime;
        this.#bridge = deps.bridge;
        this.#sessions = deps.sessions;
        this.#inbox = deps.inbox;
        this.#intervalMs = Math.max(1, options.intervalMs ?? DEFAULT_STALL_CHECK_INTERVAL_MS);
        this.#thresholdMs = Math.max(1, options.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS);
        this.#now = options.now ?? Date.now;

        this.#definition = defineTask<StallWatchTaskInput, { phase: "scan" }, unknown, object>({
            name: STALL_WATCH_TASK_KIND,
            version: 1,
            initial: () => ({ phase: "scan" }),
            phases: {
                scan: async (_task, runtime, context) => {
                    const stored = await runtime.snapshot(StallCheckpointDoc, context);
                    const checkpoint = normalizeCheckpoint(stored);
                    const before = JSON.stringify(checkpoint);

                    await this.#scan(checkpoint);

                    const changed = JSON.stringify(checkpoint) !== before;

                    await runtime.commit(async (tx) => {
                        if (changed) {
                            const doc = await tx.doc(StallCheckpointDoc);

                            doc.alerted = checkpoint.alerted;
                        }

                        return {
                            status: "sleeping",
                            until: this.#now() + this.#intervalMs,
                            checkpoint: { phase: "scan" },
                        };
                    }, context);
                },
            },
            abort: async (_task, runtime, context) => {
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                );
            },
        });
        this.#tasks.registerTask(this.#definition, ({ input }) => ({
            label: "Stall supervision",
            detail: `quiet > ${Math.round(input.thresholdMs / 1000)}s`,
        }));
    }

    async init(): Promise<void> {
        const existing = await this.#tasks.findActive(STALL_WATCH_TASK_KIND);

        if (existing !== undefined) {
            this.#taskId = String(existing.record.id);

            return;
        }

        const taskId = await this.#tasks.createTask(this.#definition, {
            intervalMs: this.#intervalMs,
            thresholdMs: this.#thresholdMs,
        });

        this.#taskId = String(taskId);
    }

    get taskId(): string {
        return this.#taskId;
    }

    /** Run one supervision pass immediately (also used by tests and manual checks). */
    async scanNow(): Promise<number> {
        const stored = await this.#runtime.harness.snapshot(StallCheckpointDoc, BACKGROUND_CONTEXT);
        const checkpoint = normalizeCheckpoint(stored);
        const before = JSON.stringify(checkpoint);
        const count = await this.#scan(checkpoint);

        if (JSON.stringify(checkpoint) !== before) {
            await this.#runtime.harness.commit(async (tx) => {
                const doc = await tx.doc(StallCheckpointDoc);

                doc.alerted = checkpoint.alerted;
            }, BACKGROUND_CONTEXT);
        }

        return count;
    }

    async #scan(checkpoint: StallCheckpoint): Promise<number> {
        const now = this.#now();
        const active = this.#bridge.runningSessions();
        const activeKeys = new Set<string>();
        let alerts = 0;

        for (const task of active) {
            let worker;

            try {
                worker = this.#sessions.get(task.sessionId);
            } catch {
                continue;
            }

            if (
                (worker.roleKind !== "subagent" && worker.roleKind !== "team_member") ||
                worker.parentSessionId === null
            ) {
                continue;
            }

            const key = `${worker.id}:${task.taskId}`;

            activeKeys.add(key);

            if (checkpoint.alerted[key] !== undefined) {
                continue;
            }

            if (now - task.updatedAt < this.#thresholdMs) {
                continue;
            }

            const tag =
                worker.roleKind === "team_member"
                    ? LINKED_SESSION_MESSAGE_TAG
                    : SUBAGENT_REPORT_TAG;
            const quietSeconds = Math.max(1, Math.round((now - task.updatedAt) / 1000));
            const content = `Stall alert: ${worker.title} (${worker.id}) has not made progress for ${quietSeconds}s while running task ${task.taskId}.`;

            try {
                const result = await this.#inbox.deliver(worker.parentSessionId, {
                    trust: "internal",
                    idempotencyKey: `stall-watch:${key}`,
                    content,
                    tag,
                    attrs: {
                        kind: "stall-alert",
                        "child-session-id": worker.id,
                        "task-id": String(task.taskId),
                    },
                    mode: "followUp",
                });

                if (result.status !== "delivered" && result.status !== "duplicate") {
                    continue;
                }

                checkpoint.alerted[key] = now;
                alerts += 1;
            } catch {
                // A transient inbox/session failure is retried on the next supervision pass.
            }
        }

        for (const key of Object.keys(checkpoint.alerted)) {
            if (!activeKeys.has(key)) {
                delete checkpoint.alerted[key];
            }
        }

        return alerts;
    }
}
