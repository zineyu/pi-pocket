import { randomUUID } from "node:crypto";
import { AppError } from "@pi-pocket/shared";
import type { DurableRunner, TaskContext } from "../durable/runner.ts";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";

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
    readonly durable: DurableRunner;
    readonly sessions: SessionsService;
    readonly inbox: InboxService;
}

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
    readonly #durable: DurableRunner;
    readonly #sessions: SessionsService;
    readonly #inbox: InboxService;
    readonly #intervalMs: number;
    readonly #thresholdMs: number;
    readonly #now: () => number;
    readonly #taskId: string;

    constructor(deps: StallWatchServiceDeps, options: StallWatchOptions = {}) {
        this.#durable = deps.durable;
        this.#sessions = deps.sessions;
        this.#inbox = deps.inbox;
        this.#intervalMs = Math.max(1, options.intervalMs ?? DEFAULT_STALL_CHECK_INTERVAL_MS);
        this.#thresholdMs = Math.max(1, options.thresholdMs ?? DEFAULT_STALL_THRESHOLD_MS);
        this.#now = options.now ?? Date.now;

        this.#durable.registerTask<StallWatchTaskInput, unknown>({
            kind: STALL_WATCH_TASK_KIND,
            phases: {
                scan: async (ctx) => {
                    await this.#scheduledScan(ctx);
                },
            },
            describe: (task) => ({
                label: "Stall supervision",
                detail: `quiet > ${Math.round(task.input.thresholdMs / 1000)}s`,
            }),
        });

        const existing = this.#durable
            .listActive()
            .find((entry) => entry.kind === STALL_WATCH_TASK_KIND);

        if (existing) {
            this.#taskId = existing.id;
        } else {
            this.#taskId = `stall-watch:${randomUUID()}`;
            this.#durable.createTask<StallWatchTaskInput>(
                STALL_WATCH_TASK_KIND,
                { intervalMs: this.#intervalMs, thresholdMs: this.#thresholdMs },
                { id: this.#taskId },
            );
        }
    }

    get taskId(): string {
        return this.#taskId;
    }

    /** Run one supervision pass immediately (also used by tests and manual checks). */
    async scanNow(): Promise<number> {
        const task = this.#durable.getTask(this.#taskId);

        if (!task) {
            throw new AppError("not_found", `Stall watch task ${this.#taskId} not found`);
        }

        const checkpoint = normalizeCheckpoint(task.checkpoint);
        const count = await this.#scan(checkpoint, null);

        this.#durable.setTaskCheckpoint(this.#taskId, checkpoint);

        return count;
    }

    async #scheduledScan(ctx: TaskContext<StallWatchTaskInput>): Promise<void> {
        const checkpoint = normalizeCheckpoint(ctx.checkpoint.get<unknown>());

        await this.#scan(checkpoint, ctx);

        if (!ctx.signal.aborted) {
            ctx.sleepUntil(this.#now() + this.#intervalMs, "scan");
        }
    }

    async #scan(
        checkpoint: StallCheckpoint,
        ctx: TaskContext<StallWatchTaskInput> | null,
    ): Promise<number> {
        const now = this.#now();
        const active = this.#durable.listActive();
        const activeKeys = new Set<string>();
        let alerts = 0;
        let changed = false;

        for (const task of active) {
            if (task.kind !== "agent.turn" || task.status !== "running" || !task.sessionId) {
                continue;
            }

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

            const key = `${worker.id}:${task.id}`;

            activeKeys.add(key);

            if (checkpoint.alerted[key] !== undefined) {
                continue;
            }

            if (now - task.updatedAt < this.#thresholdMs) {
                continue;
            }

            const tag =
                worker.roleKind === "team_member" ? "linked-session-message" : "subagent-report";
            const quietSeconds = Math.max(1, Math.round((now - task.updatedAt) / 1000));
            const content = `Stall alert: ${worker.title} (${worker.id}) has not made progress for ${quietSeconds}s while running task ${task.id}.`;

            try {
                const result = await this.#inbox.deliver(worker.parentSessionId, {
                    trust: "internal",
                    idempotencyKey: `stall-watch:${key}`,
                    content,
                    tag,
                    attrs: {
                        kind: "stall-alert",
                        "child-session-id": worker.id,
                        "task-id": task.id,
                    },
                    mode: "followUp",
                });

                if (result.status !== "delivered" && result.status !== "duplicate") {
                    continue;
                }

                checkpoint.alerted[key] = now;
                alerts += 1;
                changed = true;

                if (ctx !== null) {
                    ctx.checkpoint.set(checkpoint);
                }
            } catch {
                // A transient inbox/session failure is retried on the next supervision pass.
            }
        }

        for (const key of Object.keys(checkpoint.alerted)) {
            if (!activeKeys.has(key)) {
                delete checkpoint.alerted[key];
                changed = true;
            }
        }

        if (changed && ctx !== null) {
            ctx.checkpoint.set(checkpoint);
        }

        return alerts;
    }
}
