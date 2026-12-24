import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError, describeError } from "@pi-pocket/shared";
import {
    isRecord,
    isTerminal,
    parseJson,
    rowToSnapshot,
    type AnyDefinition,
    type FieldValue,
    type TaskBoardEntry,
    type TaskContext,
    type TaskDefinition,
    type TaskRow,
    type TaskSnapshot,
} from "./model.ts";

export * from "./model.ts";

export interface DurableRunnerOptions {
    readonly onChange?: (tasks: TaskBoardEntry[]) => void;
}

/** SQLite-backed task runner with durable checkpoints, sleep wakeups, and restart recovery. */
export class DurableRunner {
    readonly #db: DatabaseSync;
    readonly #registry = new Map<string, AnyDefinition>();
    readonly #running = new Map<string, { controller: AbortController; promise: Promise<void> }>();
    readonly #onChange: ((tasks: TaskBoardEntry[]) => void) | undefined;
    #wakeTimer: ReturnType<typeof setTimeout> | null = null;
    #started = false;
    #changeScheduled = false;

    constructor(db: DatabaseSync, options: DurableRunnerOptions = {}) {
        this.#db = db;
        this.#onChange = options.onChange;
    }

    registerTask<TInput, TResult>(definition: TaskDefinition<TInput, TResult>): void {
        if (Object.keys(definition.phases).length === 0) {
            throw new AppError("invalid", `Task ${definition.kind} needs at least one phase`);
        }
        if (this.#registry.has(definition.kind)) {
            throw new AppError("conflict", `Task kind ${definition.kind} is already registered`);
        }
        this.#registry.set(definition.kind, definition as unknown as AnyDefinition);
    }

    createTask<TInput = unknown>(
        kind: string,
        input: TInput,
        options: { id?: string } = {},
    ): TaskSnapshot {
        const definition = this.#registry.get(kind);
        if (!definition) {
            throw new AppError("invalid", `Unknown task kind: ${kind}`);
        }
        const id = options.id ?? randomUUID();
        const now = Date.now();
        const phase = Object.keys(definition.phases)[0] ?? null;
        this.#db
            .prepare(
                `INSERT INTO durable_tasks (id, kind, status, input_json, checkpoint_json, wake_at, created_at, updated_at, phase) VALUES (?, ?, 'queued', ?, 'null', NULL, ?, ?, ?)`,
            )
            .run(id, kind, JSON.stringify(input ?? null), now, now, phase);
        this.#notifyChange();
        if (this.#started) {
            queueMicrotask(() => this.#launch(id));
        }
        return this.getTask(id)!;
    }

    getTask(taskId: string): TaskSnapshot | null {
        const row = this.#getRow(taskId);
        return row ? rowToSnapshot(row) : null;
    }

    #describeRow(row: TaskRow): TaskBoardEntry {
        const description = this.#registry.get(row.kind)?.describe?.(rowToSnapshot(row)) ?? {
            label: row.kind,
        };

        return {
            id: row.id,
            kind: row.kind,
            status: row.status,
            phase: row.phase,
            label: description.label,
            ...(description.detail === undefined ? {} : { detail: description.detail }),
            ...(description.sessionId === undefined ? {} : { sessionId: description.sessionId }),
            wakeAt: row.wake_at,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
        };
    }

    describe(taskId: string): TaskBoardEntry | null {
        const row = this.#getRow(taskId);
        return row ? this.#describeRow(row) : null;
    }

    listActive(): TaskBoardEntry[] {
        const rows = this.#db
            .prepare(
                `SELECT * FROM durable_tasks
                 WHERE status IN ('queued', 'running', 'sleeping')
                 ORDER BY created_at ASC, id ASC`,
            )
            .all() as unknown as TaskRow[];

        return rows.map((row) => this.#describeRow(row));
    }

    touchTask(taskId: string): void {
        this.#db
            .prepare(
                `UPDATE durable_tasks SET updated_at = ?
                 WHERE id = ? AND status IN ('queued', 'running')`,
            )
            .run(Date.now(), taskId);
    }

    setTaskCheckpoint(taskId: string, value: unknown): void {
        this.#db
            .prepare(
                `UPDATE durable_tasks SET checkpoint_json = ?, updated_at = ?
                 WHERE id = ?`,
            )
            .run(JSON.stringify(value ?? null), Date.now(), taskId);
    }

    start(): void {
        if (this.#started) {
            return;
        }
        this.#started = true;
        const rows = this.#db
            .prepare(
                `SELECT id FROM durable_tasks WHERE status IN ('queued', 'running') OR (status = 'sleeping' AND wake_at IS NOT NULL AND wake_at <= ?) ORDER BY created_at ASC`,
            )
            .all(Date.now()) as unknown as Array<{ id: string }>;
        for (const row of rows) {
            this.#launch(row.id);
        }
        this.#armWakeTimer();
    }

    async abort(taskId: string): Promise<TaskSnapshot> {
        const row = this.#getRow(taskId);
        if (!row) {
            throw new AppError("not_found", `Task ${taskId} not found`);
        }
        if (isTerminal(row.status)) {
            return rowToSnapshot(row);
        }
        this.#update(taskId, { status: "aborted", wake_at: null });
        this.#notifyChange();
        this.#running.get(taskId)?.controller.abort("abort");
        if (this.#started) {
            this.#armWakeTimer();
        }
        await this.#registry.get(row.kind)?.onAbort?.(this.getTask(taskId)!);
        return this.getTask(taskId)!;
    }

    async stop(): Promise<void> {
        this.#started = false;
        if (this.#wakeTimer !== null) {
            clearTimeout(this.#wakeTimer);
            this.#wakeTimer = null;
        }
        const pending = [...this.#running.values()];
        for (const entry of pending) {
            entry.controller.abort("stop");
        }
        await Promise.allSettled(pending.map((entry) => entry.promise));
    }

    #notifyChange(): void {
        if (this.#onChange === undefined || this.#changeScheduled) {
            return;
        }

        this.#changeScheduled = true;
        queueMicrotask(() => {
            this.#changeScheduled = false;
            this.#onChange?.(this.listActive());
        });
    }

    #getRow(taskId: string): TaskRow | undefined {
        return this.#db.prepare("SELECT * FROM durable_tasks WHERE id = ?").get(taskId) as
            TaskRow | undefined;
    }

    #update(taskId: string, fields: Record<string, FieldValue>): void {
        const entries = Object.entries(fields);
        const assignments = entries.map(([column]) => `${column} = ?`).join(", ");
        this.#db
            .prepare(`UPDATE durable_tasks SET ${assignments}, updated_at = ? WHERE id = ?`)
            .run(...entries.map(([, value]) => value), Date.now(), taskId);
    }

    #failRow(taskId: string, message: string): void {
        this.#update(taskId, {
            status: "failed",
            result_json: null,
            error: message,
            wake_at: null,
        });
        this.#notifyChange();
    }

    #launch(taskId: string): void {
        if (!this.#started || this.#running.has(taskId)) {
            return;
        }
        const row = this.#getRow(taskId);
        if (!row || isTerminal(row.status)) {
            return;
        }
        const definition = this.#registry.get(row.kind);
        if (!definition) {
            this.#failRow(taskId, `Unknown task kind: ${row.kind}`);
            return;
        }
        const phase = row.phase ?? Object.keys(definition.phases)[0] ?? null;
        if (phase === null || !definition.phases[phase]) {
            this.#failRow(taskId, `Unknown phase: ${phase ?? "(none)"}`);
            return;
        }
        this.#update(taskId, { status: "running", wake_at: null, phase });
        this.#notifyChange();
        const controller = new AbortController();
        const promise = this.#runPhases(taskId, definition, controller)
            .catch((error) => {
                if (!controller.signal.aborted && this.#started) {
                    this.#failRow(taskId, describeError(error));
                }
            })
            .finally(() => {
                if (this.#running.get(taskId)?.controller === controller) {
                    this.#running.delete(taskId);
                }
            });
        this.#running.set(taskId, { controller, promise });
    }

    async #runPhases(
        taskId: string,
        definition: AnyDefinition,
        controller: AbortController,
    ): Promise<void> {
        while (!controller.signal.aborted) {
            const row = this.#getRow(taskId);
            if (!row || row.status !== "running") {
                return;
            }
            const phase = row.phase ?? Object.keys(definition.phases)[0] ?? null;
            const handler = phase === null ? undefined : definition.phases[phase];
            if (phase === null || !handler) {
                this.#failRow(taskId, `Unknown phase: ${phase ?? "(none)"}`);
                return;
            }
            let input = parseJson(row.input_json);
            let settled = false;
            let next: "done" | "sleep" | "continue" | null = null;
            const requirePhase = (name: string): void => {
                if (!definition.phases[name]) {
                    throw new Error(`Unknown phase ${name} for task kind ${definition.kind}`);
                }
            };
            const settle = (
                kind: "done" | "sleep" | "continue",
                fields: Record<string, FieldValue>,
            ): void => {
                if (settled || controller.signal.aborted) {
                    return;
                }
                this.#update(taskId, fields);
                settled = true;
                next = kind;
                this.#notifyChange();
            };
            const context: TaskContext = {
                taskId,
                kind: definition.kind,
                phase,
                input,
                signal: controller.signal,
                checkpoint: {
                    get: <T = unknown>() => {
                        const value = parseJson(this.#getRow(taskId)?.checkpoint_json ?? "null");
                        return value === null ? undefined : (value as T);
                    },
                    set: (value) => {
                        if (!controller.signal.aborted) {
                            this.#update(taskId, {
                                checkpoint_json: JSON.stringify(value ?? null),
                            });
                        }
                    },
                },
                sleepUntil: (wakeAt, nextPhase) => {
                    requirePhase(nextPhase);
                    settle("sleep", { status: "sleeping", wake_at: wakeAt, phase: nextPhase });
                },
                transition: (nextPhase, patch) => {
                    requirePhase(nextPhase);
                    if (patch !== undefined) {
                        input = isRecord(input) ? { ...input, ...patch } : { ...patch };
                    }
                    settle("continue", {
                        status: "running",
                        wake_at: null,
                        input_json: JSON.stringify(input ?? null),
                        phase: nextPhase,
                    });
                },
                complete: (result) => {
                    settle("done", {
                        status: "completed",
                        result_json: JSON.stringify(result ?? null),
                        error: null,
                        wake_at: null,
                    });
                },
                fail: (error) => {
                    settle("done", {
                        status: "failed",
                        result_json: null,
                        error: describeError(error),
                        wake_at: null,
                    });
                },
            };
            try {
                await handler(context);
            } catch (error) {
                if (!settled && !controller.signal.aborted) {
                    this.#failRow(taskId, describeError(error));
                    return;
                }
            }
            if (controller.signal.aborted) {
                return;
            }
            if (!settled) {
                this.#update(taskId, {
                    status: "completed",
                    result_json: "null",
                    error: null,
                    wake_at: null,
                });
                this.#notifyChange();
                return;
            }
            if (next === "continue") {
                continue;
            }
            if (next === "sleep") {
                this.#armWakeTimer();
            }
            return;
        }
    }

    #armWakeTimer(): void {
        if (this.#wakeTimer !== null) {
            clearTimeout(this.#wakeTimer);
            this.#wakeTimer = null;
        }
        if (!this.#started) {
            return;
        }
        const row = this.#db
            .prepare(
                "SELECT MIN(wake_at) AS nextWake FROM durable_tasks WHERE status = 'sleeping' AND wake_at IS NOT NULL",
            )
            .get() as { nextWake: number | null };
        if (row.nextWake === null) {
            return;
        }
        this.#wakeTimer = setTimeout(
            () => {
                this.#wakeTimer = null;
                this.#wakeDue();
            },
            Math.max(0, row.nextWake - Date.now()),
        );
    }

    #wakeDue(): void {
        if (!this.#started) {
            return;
        }
        const rows = this.#db
            .prepare(
                `SELECT id FROM durable_tasks WHERE status = 'sleeping' AND wake_at IS NOT NULL AND wake_at <= ? ORDER BY wake_at ASC`,
            )
            .all(Date.now()) as unknown as Array<{ id: string }>;
        for (const row of rows) {
            this.#launch(row.id);
        }
        this.#armWakeTimer();
    }
}
