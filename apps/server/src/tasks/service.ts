import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    defineExtension,
    type AnyTask,
    type Conversation,
    type ConversationId,
    type Observation,
    type Task,
    type TaskGraph,
    type TaskId,
    type TaskInspection,
    type TaskRecord,
} from "@earendil-works/pi-durable";
import type { RunningTask, TaskStatusValue } from "@pi-pocket/shared";
import type { PiRuntime } from "../agent/pi-runtime.ts";

export interface TaskPanelDescription {
    readonly label: string;
    readonly detail?: string;
    readonly sessionId?: string;
}

export type TaskPanelDescribe<TInput = unknown> = (info: {
    readonly input: TInput;
    readonly phase: string | null;
}) => TaskPanelDescription;

interface TaskTimes {
    readonly createdAt: number;
    updatedAt: number;
    lastState: string;
}

export interface TaskServiceOptions {
    readonly runtime: PiRuntime;
    readonly onChange?: (tasks: RunningTask[]) => void;
}

function liveStatus(status: string): TaskStatusValue {
    switch (status) {
        case "pending":
            return "queued";
        case "running":
            return "running";
        case "sleeping":
        case "waiting":
            return "sleeping";
        case "completing":
            return "running";
        default:
            return "running";
    }
}

function terminalStatus(outcome: string): TaskStatusValue {
    switch (outcome) {
        case "completed":
            return "completed";
        case "aborted":
            return "aborted";
        default:
            return "failed";
    }
}

function phaseOf(checkpoint: unknown): string | null {
    if (
        typeof checkpoint === "object" &&
        checkpoint !== null &&
        "phase" in checkpoint &&
        typeof (checkpoint as { phase?: unknown }).phase === "string"
    ) {
        return (checkpoint as { phase: string }).phase;
    }

    return null;
}

function stateKey(record: TaskRecord<unknown, unknown, unknown>): string {
    const state = record.state;

    if (state.status === "terminal" || state.status === "completing") {
        return `${state.status}:${state.outcome.status}`;
    }

    return `${state.status}:${phaseOf(state.checkpoint) ?? ""}:${state.status === "sleeping" ? (state.until ?? "") : ""}`;
}

/** Native pi-durable task registry, scheduler facade, and Running Board projection. */
export class TaskService {
    readonly #runtime: PiRuntime;
    readonly #harness: PiRuntime["harness"];
    readonly #onChange: ((tasks: RunningTask[]) => void) | undefined;
    readonly #descriptions = new Map<string, TaskPanelDescribe>();
    readonly #names = new Set<string>();
    readonly #times = new Map<number, TaskTimes>();
    #observation: Observation<TaskGraph> | undefined;
    #refreshScheduled = false;
    #closed = false;

    constructor(options: TaskServiceOptions) {
        this.#runtime = options.runtime;
        this.#harness = options.runtime.harness;
        this.#onChange = options.onChange;
    }

    async init(): Promise<void> {
        this.#observation = await this.#harness.observeTaskGraph(
            {
                advance: (call) => {
                    if (call.kind === "value") {
                        this.#noteGraph(call.value);
                        this.#scheduleRefresh();
                    }
                },
                end: () => {},
            },
            BACKGROUND_CONTEXT,
        );
        this.#noteGraph(this.#observation.value);
    }

    registerTask<I, S extends { phase: string }, R, H extends object>(
        definition: Task<I, S, R, H>,
        describe?: TaskPanelDescribe<I>,
    ): void {
        const name = definition.definition.name;

        if (this.#names.has(name)) {
            throw new Error(`Task ${name} is already registered`);
        }

        this.#names.add(name);

        if (describe !== undefined) {
            this.#descriptions.set(name, describe as TaskPanelDescribe);
        }

        this.#runtime.registry.install(
            defineExtension({
                name: `pocket-task:${name}`,
                tasks: [definition as unknown as AnyTask],
            }),
        );
    }

    start(): void {
        this.#harness.resume();
    }

    async stop(): Promise<void> {
        this.#closed = true;
        this.#observation?.detach();
    }

    async createTask<I, S extends { phase: string }, R, H extends object>(
        definition: Task<I, S, R, H>,
        input: I,
        options: { conversationId?: ConversationId; background?: boolean } = {},
    ): Promise<TaskId<R>> {
        const conversationId = options.conversationId ?? this.#runtime.systemConversationId;

        return this.#harness.commit(
            async (tx) =>
                tx.createTask(definition, input, {
                    ownership: { kind: "conversation" },
                    conversationId,
                    ...(options.background === true ? { background: true } : {}),
                }),
            BACKGROUND_CONTEXT,
        );
    }

    async createInConversation<I, S extends { phase: string }, R, H extends object>(
        conversation: Conversation,
        definition: Task<I, S, R, H>,
        input: I,
        options: { background?: boolean } = {},
    ): Promise<TaskId<R>> {
        return conversation.commit(
            async (tx) =>
                tx.createTask(definition, input, {
                    ownership: { kind: "conversation" },
                    conversationId: conversation.id,
                    ...(options.background === true ? { background: true } : {}),
                }),
            BACKGROUND_CONTEXT,
        );
    }

    async abort(taskId: string | number): Promise<void> {
        const id = this.#taskId(taskId);

        await this.#harness.abortTask(id, BACKGROUND_CONTEXT);
        await this.#harness.waitForTask(id, BACKGROUND_CONTEXT);
    }

    async getTask(
        taskId: string | number,
    ): Promise<TaskRecord<unknown, unknown, unknown> | undefined> {
        return this.#harness.getTask(this.#taskId(taskId), BACKGROUND_CONTEXT);
    }

    async findActive(kind: string): Promise<TaskInspection | undefined> {
        const inspection = await this.#harness.inspect(BACKGROUND_CONTEXT);

        return inspection.tasks.find((task) => task.record.kind === kind);
    }

    async listActive(): Promise<RunningTask[]> {
        const inspection = await this.#harness.inspect(BACKGROUND_CONTEXT);

        return inspection.tasks
            .map((task) => this.#describe(task.record))
            .sort(
                (left, right) =>
                    left.createdAt - right.createdAt || left.id.localeCompare(right.id),
            );
    }

    #taskId(value: string | number): TaskId {
        const id = typeof value === "number" ? value : Number(value);

        if (!Number.isInteger(id) || id <= 0) {
            throw new Error(`Invalid task id: ${String(value)}`);
        }

        return id as TaskId;
    }

    #describe(record: TaskRecord<unknown, unknown, unknown>): RunningTask {
        const id = record.id as unknown as number;
        const times = this.#times.get(id) ?? this.#remember(record);
        const state = record.state;
        const live = state.status !== "terminal" && state.status !== "completing";
        const status = live
            ? liveStatus(state.status)
            : terminalStatus(
                  state.status === "terminal" || state.status === "completing"
                      ? state.outcome.status
                      : "completed",
              );
        const phase = live ? phaseOf(state.checkpoint) : null;
        const wakeAt = state.status === "sleeping" ? (state.until ?? null) : null;
        const describe = this.#descriptions.get(record.kind);
        let description: TaskPanelDescription;

        try {
            description = describe?.({ input: record.input, phase }) ?? {
                label: this.#defaultLabel(record.kind),
            };
        } catch {
            description = { label: this.#defaultLabel(record.kind) };
        }

        return {
            id: String(id),
            kind: record.kind,
            status,
            phase,
            label: description.label,
            ...(description.detail === undefined ? {} : { detail: description.detail }),
            ...(description.sessionId === undefined
                ? this.#runtime.sessionIdForConversation(record.conversationId) === undefined
                    ? {}
                    : {
                          sessionId: this.#runtime.sessionIdForConversation(record.conversationId)!,
                      }
                : { sessionId: description.sessionId }),
            wakeAt,
            createdAt: times.createdAt,
            updatedAt: times.updatedAt,
        };
    }

    #defaultLabel(kind: string): string {
        switch (kind) {
            case "pi.generation":
                return "Agent generation";
            case "pi.tool":
                return "Tool call";
            case "pi.compaction":
                return "Compaction";
            default:
                return kind;
        }
    }

    #noteGraph(graph: TaskGraph): void {
        const seen = new Set<number>();

        for (const [key, node] of Object.entries(graph.tasks)) {
            const id = Number(key);

            seen.add(id);
            const last = `${node.state.status}:${"phase" in node.state ? node.state.phase : ""}:${node.state.status === "sleeping" ? (node.state.until ?? "") : ""}`;
            const existing = this.#times.get(id);

            if (existing === undefined) {
                const now = Date.now();

                this.#times.set(id, { createdAt: now, updatedAt: now, lastState: last });
            } else if (existing.lastState !== last) {
                existing.updatedAt = Date.now();
                existing.lastState = last;
            }
        }

        for (const id of [...this.#times.keys()]) {
            if (!seen.has(id)) {
                this.#times.delete(id);
            }
        }
    }

    #remember(record: TaskRecord<unknown, unknown, unknown>): TaskTimes {
        const id = record.id as unknown as number;
        const now = Date.now();
        const times: TaskTimes = {
            createdAt: record.startedAt ?? now,
            updatedAt: now,
            lastState: stateKey(record),
        };

        this.#times.set(id, times);

        return times;
    }

    #scheduleRefresh(): void {
        if (this.#onChange === undefined || this.#refreshScheduled || this.#closed) {
            return;
        }

        this.#refreshScheduled = true;
        queueMicrotask(() => {
            this.#refreshScheduled = false;
            void this.#refresh();
        });
    }

    async #refresh(): Promise<void> {
        if (this.#closed) {
            return;
        }

        try {
            this.#onChange?.(await this.listActive());
        } catch {
            // A refresh during close must not surface as an unhandled rejection.
        }
    }
}
