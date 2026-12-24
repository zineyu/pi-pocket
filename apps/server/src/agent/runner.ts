import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
    Api,
    AssistantMessage as PiAssistantMessage,
    Context,
    Model,
    Message as PiMessage,
    ThinkingLevel,
    ToolCall,
    ToolResultMessage as PiToolResultMessage,
} from "@earendil-works/pi-ai";
import {
    AppError,
    describeError,
    ThinkingLevelSchema,
    UsageSchema,
    type MessageBlock,
    type RunDelta,
    type RunStatus,
    type ServerEvent,
    type Usage,
    type UsageWindow,
} from "@pi-pocket/shared";
import type { RecallService } from "../context/recall.ts";
import type { DurableRunner, TaskContext } from "../durable/runner.ts";
import type { LimitGate } from "../models/limit-gate.ts";
import type { PocketModelRuntime } from "../models/runtime.ts";
import { createRequestRuntime } from "../models/runtime-gate.ts";
import type { SettingsService } from "../services/settings.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { IdempotencyStore } from "../services/idempotency.ts";
import type { WsHub } from "../http/ws.ts";
import type { AttachmentService } from "./attachments.ts";
import {
    assistantToBlocks,
    historyToPiMessages,
    toolResultToBlock,
    type MessageStore,
} from "./messages.ts";
import {
    builtinTools,
    toToolDeclaration,
    type AgentToolResult,
    type ToolDefinition,
    type ToolExecutionContext,
} from "./tools.ts";

const USER_MESSAGE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TURN_RESULT_TTL_MS = 24 * 60 * 60 * 1000;
const DELTA_FLUSH_MS = 35;
const MAX_TOOL_ROUNDS = 32;

export interface AgentTurnInput {
    readonly sessionId: string;
    readonly requestId: string;
    readonly text: string;
    readonly attachments: string[];
}

export interface AgentTurnHandle {
    readonly runId: string;
    readonly requestId: string;
    readonly done: Promise<void>;
    readonly stop: () => Promise<void>;
}

export interface TurnFinishedInfo {
    readonly sessionId: string;
    readonly runId: string;
    readonly requestId: string;
    readonly status: RunStatus;
    readonly error?: string;
    readonly assistantMessageIds: readonly number[];
}

export type TurnFinishedListener = (info: TurnFinishedInfo) => void | Promise<void>;

export interface AgentTurnRunnerDeps {
    readonly durable: DurableRunner;
    readonly idempotency: IdempotencyStore;
    readonly ws: WsHub;
    readonly settings: SettingsService;
    readonly sessions: SessionsService;
    readonly messages: MessageStore;
    readonly attachments: AttachmentService;
    readonly providers: {
        runtime(): Promise<PocketModelRuntime>;
        recordUsage(provider: string, windows: UsageWindow[], at?: number): void;
    };
    readonly limits: LimitGate;
    readonly recall: RecallService;
    readonly memory?: {
        promptContext(sessionId: string, cwd?: string): string;
    };
}

type RealtimeEvent =
    | Omit<Extract<ServerEvent, { type: "run.started" }>, "seq">
    | Omit<Extract<ServerEvent, { type: "run.delta" }>, "seq">
    | Omit<Extract<ServerEvent, { type: "run.finished" }>, "seq">;

function parseModelSpec(spec: string): { provider: string; modelId: string } | null {
    const slash = spec.indexOf("/");

    if (slash <= 0 || slash >= spec.length - 1) {
        return null;
    }

    return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

function parseUsage(usage: unknown): Usage | null {
    const parsed = UsageSchema.safeParse(usage);

    return parsed.success ? parsed.data : null;
}

function createDeltaCoalescer(send: (delta: RunDelta) => void) {
    let text = "";
    let thinking = "";
    const toolCalls = new Map<number, string>();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flush = (): void => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }

        if (text !== "") {
            const chunk = text;

            text = "";
            send({ type: "text", text: chunk });
        }

        if (thinking !== "") {
            const chunk = thinking;

            thinking = "";
            send({ type: "thinking", thinking: chunk });
        }

        for (const [contentIndex, delta] of toolCalls) {
            if (delta !== "") {
                send({ type: "toolCall", contentIndex, delta });
            }
        }

        toolCalls.clear();
    };

    const schedule = (): void => {
        if (timer !== null) {
            return;
        }

        timer = setTimeout(flush, DELTA_FLUSH_MS);
        timer.unref();
    };

    return {
        push(delta: RunDelta): void {
            if (delta.type === "text") {
                text += delta.text;
            } else if (delta.type === "thinking") {
                thinking += delta.thinking;
            } else {
                toolCalls.set(
                    delta.contentIndex,
                    (toolCalls.get(delta.contentIndex) ?? "") + delta.delta,
                );
            }

            schedule();
        },
        flush,
    };
}

async function executeToolCall(
    call: ToolCall,
    tools: ReadonlyMap<string, ToolDefinition>,
    context: ToolExecutionContext,
): Promise<{ result: AgentToolResult; isError: boolean }> {
    const tool = tools.get(call.name);

    if (tool === undefined) {
        return {
            result: {
                content: [{ type: "text", text: `Unknown tool: ${call.name}` }],
            },
            isError: true,
        };
    }

    try {
        const result = await tool.execute(call.id, call.arguments as never, context);

        return { result, isError: false };
    } catch (error) {
        return {
            result: {
                content: [
                    {
                        type: "text",
                        text: error instanceof Error ? error.message : String(error),
                    },
                ],
            },
            isError: true,
        };
    }
}

/** Runs model turns as durable `"agent.turn"` tasks, streaming deltas over WebSocket. */
export class AgentTurnRunner {
    readonly #deps: AgentTurnRunnerDeps;
    readonly #waiters = new Map<string, () => void>();
    #turnFinishedListener: TurnFinishedListener | null = null;

    constructor(deps: AgentTurnRunnerDeps) {
        this.#deps = deps;
        this.#deps.durable.registerTask<AgentTurnInput, unknown>({
            kind: "agent.turn",
            phases: {
                run: async (ctx) => {
                    await this.#runTurn(ctx);
                },
            },
            describe: (task) => {
                const input = task.input as Partial<AgentTurnInput> | null;

                return {
                    label: "Agent turn",
                    ...(typeof input?.requestId === "string" && input.requestId.length > 0
                        ? { detail: input.requestId }
                        : {}),
                    ...(typeof input?.sessionId === "string" ? { sessionId: input.sessionId } : {}),
                };
            },
        });
    }

    setTurnFinishedListener(listener: TurnFinishedListener | null): void {
        this.#turnFinishedListener = listener;
    }

    startTurn(
        sessionId: string,
        input: { requestId: string; text: string; attachments: string[] },
    ): AgentTurnHandle {
        const runId = randomUUID();
        const done = new Promise<void>((resolveDone) => {
            this.#waiters.set(runId, resolveDone);
        });

        this.#deps.durable.createTask<AgentTurnInput>(
            "agent.turn",
            {
                sessionId,
                requestId: input.requestId,
                text: input.text,
                attachments: input.attachments,
            },
            { id: runId },
        );

        const stop = async (): Promise<void> => {
            const before = this.#deps.durable.getTask(runId);

            await this.#deps.durable.abort(runId);

            if (before?.status === "queued" || before?.status === "sleeping") {
                this.#resolveWaiter(runId);
            }

            await done;
        };

        return { runId, requestId: input.requestId, done, stop };
    }

    async #resolveModel(session: {
        modelSpec: string | null;
        thinkingLevel: string | null;
    }): Promise<{
        runtime: PocketModelRuntime;
        model: Model<Api>;
        thinkingLevel: ThinkingLevel | undefined;
    }> {
        const runtime = await this.#deps.providers.runtime();
        const settings = this.#deps.settings.get();
        let spec = session.modelSpec === null ? null : parseModelSpec(session.modelSpec);

        if (spec === null && settings.defaultModel !== null) {
            spec = {
                provider: settings.defaultModel.provider,
                modelId: settings.defaultModel.modelId,
            };
        }

        if (spec === null) {
            const first = runtime.getModels()[0];

            if (!first) {
                throw new AppError("invalid", "No model is configured for this session");
            }

            spec = { provider: first.provider, modelId: first.id };
        }

        const model = runtime.getModel(spec.provider, spec.modelId);

        if (!model) {
            throw new AppError("invalid", `Unknown model ${spec.provider}/${spec.modelId}`);
        }

        const rawThinking =
            session.thinkingLevel ??
            (settings.defaultModel?.provider === spec.provider &&
            settings.defaultModel?.modelId === spec.modelId
                ? (settings.defaultModel.thinkingLevel ?? "off")
                : "off");
        const parsedThinking = ThinkingLevelSchema.safeParse(rawThinking);
        const thinkingLevel = parsedThinking.success ? parsedThinking.data : "off";

        return {
            runtime,
            model,
            thinkingLevel: thinkingLevel === "off" ? undefined : thinkingLevel,
        };
    }

    #broadcast(event: RealtimeEvent): void {
        this.#deps.ws.broadcast({ seq: this.#deps.ws.latestSeq(), ...event } as ServerEvent);
    }

    #finished(
        sessionId: string,
        runId: string,
        status: RunStatus,
        messageIds: readonly number[],
        error?: string,
    ): void {
        const lastId = messageIds.at(-1);

        this.#broadcast({
            type: "run.finished",
            sessionId,
            runId,
            status,
            ...(lastId === undefined ? {} : { messageId: lastId }),
            ...(error === undefined ? {} : { error }),
        });
    }

    #resolveWaiter(runId: string): void {
        const resolveDone = this.#waiters.get(runId);

        if (resolveDone !== undefined) {
            this.#waiters.delete(runId);
            resolveDone();
        }
    }

    async #runTurn(ctx: TaskContext<AgentTurnInput>): Promise<void> {
        const input = ctx.input;
        const { sessionId, requestId } = input;
        const runId = ctx.taskId;
        const turnKey = `${sessionId}:${requestId}`;
        const assistantIds: number[] = [];
        let started = false;
        let finished = false;
        let notified = false;
        let lastTouch = 0;
        let coalescer: ReturnType<typeof createDeltaCoalescer> | null = null;
        const touch = (): void => {
            const now = Date.now();

            if (now - lastTouch < 25) {
                return;
            }

            lastTouch = now;
            this.#deps.durable.touchTask(runId);
        };
        const finish = (status: RunStatus, error?: string): void => {
            if (finished) {
                return;
            }

            finished = true;
            coalescer?.flush();
            this.#finished(sessionId, runId, status, assistantIds, error);
        };
        const notifyFinished = async (
            status: RunStatus,
            error?: string,
            messageIds: readonly number[] = assistantIds,
        ): Promise<void> => {
            if (notified) {
                return;
            }

            notified = true;
            const listener = this.#turnFinishedListener;

            if (listener === null) {
                return;
            }

            try {
                await listener({
                    sessionId,
                    runId,
                    requestId,
                    status,
                    ...(error === undefined ? {} : { error }),
                    assistantMessageIds: [...messageIds],
                });
            } catch {
                // Listener failures must not change the run result.
            }
        };

        try {
            const cached = this.#deps.idempotency.lookup<unknown>("agent.turn", turnKey);

            if (cached !== undefined) {
                const cachedIds =
                    typeof cached === "object" &&
                    cached !== null &&
                    "messageIds" in cached &&
                    Array.isArray((cached as { messageIds?: unknown }).messageIds)
                        ? (cached as { messageIds: unknown[] }).messageIds.filter(
                              (id): id is number => typeof id === "number",
                          )
                        : [];

                await notifyFinished("completed", undefined, cachedIds);
                ctx.complete(cached);

                return;
            }

            const session = this.#deps.sessions.get(sessionId);
            const prepared = await this.#deps.attachments.prepareForModel(
                sessionId,
                input.attachments,
            );
            const userMessage = await this.#deps.idempotency.runOnce(
                "agent.user-message",
                turnKey,
                USER_MESSAGE_TTL_MS,
                () => {
                    const blocks: MessageBlock[] = [
                        { type: "text", text: input.text },
                        ...prepared.blocks,
                    ];

                    return this.#deps.messages.append(sessionId, "user", blocks);
                },
            );
            const resolved = await this.#resolveModel(session);
            const cwd = resolve(session.cwd);
            const history = this.#deps.messages
                .list(sessionId)
                .filter((message) => message.id !== userMessage.id);
            const promptText =
                prepared.notes.length === 0
                    ? input.text
                    : `${input.text}\n${prepared.notes.join("\n")}`;
            const contextMessages: PiMessage[] = [
                ...historyToPiMessages(history, {
                    api: resolved.model.api,
                    provider: resolved.model.provider,
                    modelId: resolved.model.id,
                }),
                {
                    role: "user",
                    content: [{ type: "text", text: promptText }, ...prepared.images],
                    timestamp: userMessage.createdAt,
                },
            ];
            const recallTurn = this.#deps.recall.startTurn(sessionId);
            const basePrompt =
                session.systemInstructions ??
                "You are Pi Pocket, a coding agent. Be concise and use tools when helpful.";
            const memoryPrompt =
                this.#deps.settings.get().features.memory === false
                    ? ""
                    : (this.#deps.memory?.promptContext(sessionId, cwd) ?? "");
            const systemPrompt =
                memoryPrompt.length > 0 ? `${basePrompt}\n\n${memoryPrompt}` : basePrompt;
            const tools = [...builtinTools(), ...recallTurn.tools()];
            const toolMap = new Map<string, ToolDefinition>(tools.map((tool) => [tool.name, tool]));
            const toolDeclarations = tools.map(toToolDeclaration);
            const requestRuntime = createRequestRuntime(resolved.runtime, {
                limits: this.#deps.limits,
                providers: this.#deps.providers,
            });

            coalescer = createDeltaCoalescer((delta) => {
                touch();
                this.#broadcast({ type: "run.delta", sessionId, runId, delta });
            });
            this.#broadcast({ type: "run.started", sessionId, runId, requestId });
            started = true;

            let completed = false;

            for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
                if (ctx.signal.aborted) {
                    break;
                }

                const context: Context = {
                    systemPrompt,
                    messages: contextMessages,
                    tools: toolDeclarations,
                };
                const stream = requestRuntime.streamSimple(resolved.model, context, {
                    signal: ctx.signal,
                    sessionId,
                    ...(resolved.thinkingLevel === undefined
                        ? {}
                        : { reasoning: resolved.thinkingLevel }),
                });
                let message: PiAssistantMessage | null = null;

                for await (const event of stream) {
                    if (event.type === "text_delta") {
                        coalescer.push({ type: "text", text: event.delta });
                    } else if (event.type === "thinking_delta") {
                        coalescer.push({ type: "thinking", thinking: event.delta });
                    } else if (event.type === "toolcall_delta") {
                        coalescer.push({
                            type: "toolCall",
                            contentIndex: event.contentIndex,
                            delta: event.delta,
                        });
                    } else if (event.type === "done") {
                        message = event.message;
                    } else if (event.type === "error") {
                        message = event.error;
                    }
                }

                message ??= await stream.result();
                coalescer.flush();
                touch();

                if (ctx.signal.aborted || message.stopReason === "aborted") {
                    break;
                }

                if (message.stopReason === "error") {
                    throw new Error(message.errorMessage ?? "Model request failed");
                }

                const blocks = assistantToBlocks(message.content);

                if (blocks.length > 0) {
                    const persisted = this.#deps.messages.append(sessionId, "assistant", blocks, {
                        usage: parseUsage(message.usage),
                    });

                    assistantIds.push(persisted.id);
                }

                contextMessages.push(message);

                const toolCalls = message.content.filter(
                    (block): block is ToolCall => block.type === "toolCall",
                );

                if (toolCalls.length === 0) {
                    completed = true;
                    break;
                }

                for (const call of toolCalls) {
                    if (ctx.signal.aborted) {
                        break;
                    }

                    const outcome = await executeToolCall(call, toolMap, {
                        cwd,
                        signal: ctx.signal,
                    });

                    if (ctx.signal.aborted) {
                        break;
                    }

                    const toolMessage: PiToolResultMessage = {
                        role: "toolResult",
                        toolCallId: call.id,
                        toolName: call.name,
                        content: outcome.result.content,
                        isError: outcome.isError,
                        timestamp: Date.now(),
                    };

                    coalescer.flush();
                    this.#deps.messages.append(sessionId, "tool", [toolResultToBlock(toolMessage)]);
                    contextMessages.push(toolMessage);
                }
            }

            coalescer.flush();

            if (ctx.signal.aborted) {
                await notifyFinished("stopped");
                finish("stopped");

                return;
            }

            if (!completed) {
                throw new Error("Model exceeded the maximum number of tool rounds");
            }

            const result = { messageIds: assistantIds };

            await notifyFinished("completed");
            await this.#deps.idempotency.runOnce("agent.turn", turnKey, TURN_RESULT_TTL_MS, () => {
                return result;
            });
            finish("completed");
            ctx.complete(result);
        } catch (error) {
            if (ctx.signal.aborted) {
                if (started) {
                    finish("stopped");
                }

                await notifyFinished("stopped");

                return;
            }

            const message = describeError(error);

            await notifyFinished("failed", message);
            if (started) {
                finish("failed", message);
            }

            ctx.fail(error);
        } finally {
            coalescer?.flush();
            this.#resolveWaiter(runId);
        }
    }
}
