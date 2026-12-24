import { TASK_STATUSES, type TaskStatusValue } from "@pi-pocket/shared";

export { TASK_STATUSES };
export type TaskStatus = TaskStatusValue;

export interface TaskCheckpoint {
    get<T = unknown>(): T | undefined;
    set(value: unknown): void;
}

export interface TaskContext<TInput = unknown> {
    readonly taskId: string;
    readonly kind: string;
    readonly phase: string;
    readonly input: TInput;
    readonly signal: AbortSignal;
    readonly checkpoint: TaskCheckpoint;
    sleepUntil(wakeAt: number, nextPhase: string): void;
    transition(nextPhase: string, patch?: Record<string, unknown>): void;
    complete(result?: unknown): void;
    fail(error: unknown): void;
}

export type PhaseHandler<TInput = unknown> = (ctx: TaskContext<TInput>) => void | Promise<void>;

export interface TaskDescription {
    label: string;
    detail?: string;
    sessionId?: string;
}

export interface TaskSnapshot<TInput = unknown, TResult = unknown> {
    id: string;
    kind: string;
    status: TaskStatus;
    phase: string | null;
    input: TInput;
    checkpoint: unknown;
    wakeAt: number | null;
    result: TResult | undefined;
    error: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface TaskDefinition<TInput = unknown, TResult = unknown> {
    readonly kind: string;
    readonly phases: Readonly<Record<string, PhaseHandler<TInput>>>;
    readonly onAbort?: (task: TaskSnapshot<TInput, TResult>) => void | Promise<void>;
    readonly describe?: (task: TaskSnapshot<TInput, TResult>) => TaskDescription;
}

export interface TaskBoardEntry {
    id: string;
    kind: string;
    status: TaskStatus;
    phase: string | null;
    label: string;
    detail?: string;
    sessionId?: string;
    wakeAt: number | null;
    createdAt: number;
    updatedAt: number;
}

export interface TaskRow {
    id: string;
    kind: string;
    status: TaskStatus;
    input_json: string;
    checkpoint_json: string;
    wake_at: number | null;
    created_at: number;
    updated_at: number;
    phase: string | null;
    result_json: string | null;
    error: string | null;
}

export type AnyDefinition = TaskDefinition<unknown, unknown>;
export type FieldValue = string | number | null;

export function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isTerminal(status: TaskStatus): boolean {
    return status === "completed" || status === "failed" || status === "aborted";
}

export function rowToSnapshot(row: TaskRow): TaskSnapshot {
    return {
        id: row.id,
        kind: row.kind,
        status: row.status,
        phase: row.phase,
        input: parseJson(row.input_json),
        checkpoint: parseJson(row.checkpoint_json),
        wakeAt: row.wake_at,
        result: row.result_json === null ? undefined : parseJson(row.result_json),
        error: row.error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}
