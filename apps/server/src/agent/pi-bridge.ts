import type { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    AssistantMessage,
    ImageContent as PiImageContent,
    Message as PiMessage,
    TextContent as PiTextContent,
    ThinkingContent,
    ToolCall,
} from "@earendil-works/pi-ai";
import {
    AssistantEntry,
    ToolResultEntry,
    UserEntry,
    type ConversationView,
    type Cursor,
    type EntryId,
    type EntryRecord,
    type LiveState,
} from "@earendil-works/pi-durable";
import {
    AppError,
    ThinkingLevelSchema,
    type EphemeralEventPayload,
    type ForkSession,
    type Message,
    type MessageBlock,
    type MessageRole,
    type RunStatus,
    type Session,
    type Usage,
} from "@pi-pocket/shared";
import type { WsHub } from "../http/ws.ts";
import type { SessionsService } from "../services/sessions.ts";
import { POCKET_INPUT_ENTRY_KIND, parsePocketInputData } from "./input-entry.ts";
import type { MessageStore } from "./messages.ts";
import type { PiRuntime } from "./pi-runtime.ts";

export interface TurnFinishedInfo {
    readonly sessionId: string;
    readonly runId: string;
    readonly taskId: number;
    readonly requestId: string;
    readonly status: RunStatus;
    readonly error?: string;
    readonly assistantMessageIds: readonly number[];
}

export type TurnFinishedListener = (info: TurnFinishedInfo) => void | Promise<void>;

interface ActiveRun {
    readonly runId: string;
    readonly requestId: string;
    taskId: number;
    readonly inputKey: string;
    readonly startedAt: number;
    readonly assistantMessageIds: number[];
    lastAssistantMessageId?: number;
}

interface PartialState {
    text: string;
    thinking: string;
    toolCalls: Map<number, string>;
}

type LiveEvent = Extract<
    EphemeralEventPayload,
    { type: "run.started" | "run.delta" | "run.finished" }
>;

export interface PiBridgeOptions {
    readonly db: DatabaseSync;
    readonly runtime: PiRuntime;
    readonly messages: MessageStore;
    readonly sessions: SessionsService;
    readonly ws: WsHub;
}

/** Projects pi-durable conversation entries and live state into Pocket's host tables and WebSocket events. */
export class PiBridge {
    readonly #db: DatabaseSync;
    readonly #runtime: PiRuntime;
    readonly #messages: MessageStore;
    readonly #sessions: SessionsService;
    readonly #ws: WsHub;
    readonly #attached = new Map<string, Promise<void>>();
    readonly #observations = new Map<string, { detach(): void }>();
    readonly #lastProjected = new Map<string, number>();
    readonly #partial = new Map<string, PartialState>();
    readonly #active = new Map<string, ActiveRun>();
    readonly #activity = new Map<string, number>();
    readonly #lastRequestId = new Map<string, string>();
    readonly #inboxState = new Map<string, string>();
    #onQueueChange: ((sessionId: string) => void | Promise<void>) | undefined;
    #listener: TurnFinishedListener | null = null;

    constructor(options: PiBridgeOptions) {
        this.#db = options.db;
        this.#runtime = options.runtime;
        this.#messages = options.messages;
        this.#sessions = options.sessions;
        this.#ws = options.ws;
    }

    setQueueListener(listener: (sessionId: string) => void | Promise<void>): void {
        this.#onQueueChange = listener;
    }

    isRunning(sessionId: string): boolean {
        return this.#active.has(sessionId);
    }

    runningSessions(): Array<{
        sessionId: string;
        taskId: number;
        updatedAt: number;
        runId: string;
        requestId: string;
        startedAt: number;
    }> {
        const result: Array<{
            sessionId: string;
            taskId: number;
            updatedAt: number;
            runId: string;
            requestId: string;
            startedAt: number;
        }> = [];

        for (const [sessionId, active] of this.#active) {
            result.push({
                sessionId,
                taskId: active.taskId,
                updatedAt: this.#activity.get(sessionId) ?? active.startedAt,
                runId: active.runId,
                requestId: active.requestId,
                startedAt: active.startedAt,
            });
        }

        return result;
    }

    setFinishedListener(listener: TurnFinishedListener | null): void {
        this.#listener = listener;
    }

    detachSession(sessionId: string): void {
        this.#observations.get(sessionId)?.detach();
        this.#observations.delete(sessionId);
        this.#attached.delete(sessionId);
        this.#lastProjected.delete(sessionId);
        this.#partial.delete(sessionId);
        this.#active.delete(sessionId);
        this.#activity.delete(sessionId);
        this.#lastRequestId.delete(sessionId);
        this.#inboxState.delete(sessionId);
    }

    async appendMessage(
        sessionId: string,
        role: MessageRole,
        content: readonly MessageBlock[],
        options: { parentId?: number | null; usage?: Usage | null; createdAt?: number } = {},
    ): Promise<Message> {
        this.#sessions.get(sessionId);
        const conversation = await this.#runtime.ensureConversation(sessionId);

        await this.ensureAttached(sessionId);
        const modelInfo = await this.#runtime.modelInfoFor(sessionId);
        const createdAt = options.createdAt ?? Date.now();
        const converted = historyToPiMessages(
            [
                {
                    id: 0,
                    sessionId,
                    role,
                    content: [...content],
                    parentId: null,
                    usage: options.usage ?? null,
                    createdAt,
                },
            ],
            modelInfo,
        );

        if (converted.length === 0) {
            throw new AppError("invalid", `Cannot append a ${role} message`);
        }

        const entries: EntryRecord[] = [];

        await conversation.commit(async (tx) => {
            for (const message of converted) {
                if (message.role === "user") {
                    entries.push(
                        await tx.appendEntry(conversation.id, {
                            kind: UserEntry.kind,
                            model: [message],
                        }),
                    );
                } else if (message.role === "assistant") {
                    entries.push(
                        await tx.appendEntry(conversation.id, {
                            kind: AssistantEntry.kind,
                            model: [{ ...message, stopReason: "stop" }],
                        }),
                    );
                } else if (message.role === "toolResult") {
                    entries.push(
                        await tx.appendEntry(conversation.id, {
                            kind: ToolResultEntry.kind,
                            model: [message],
                            data: { diagnostics: [] },
                        }),
                    );
                }
            }
        }, BACKGROUND_CONTEXT);

        const first = entries[0];

        if (first === undefined) {
            throw new AppError("internal", "Message entry could not be appended");
        }

        const existing = this.#messages.findByEntryId(sessionId, first.id);

        if (existing !== null) {
            return existing;
        }

        const projected = this.#messages.projectEntry(sessionId, first);

        if (projected === null) {
            throw new AppError("internal", "Message projection could not be created");
        }

        return projected;
    }

    async forkSession(sourceId: string, input: ForkSession): Promise<Session> {
        const source = this.#sessions.get(sourceId);

        await this.ensureAttached(sourceId);

        if (input.throughMessageId !== undefined) {
            const found = this.#db
                .prepare("SELECT entry_id FROM messages WHERE id = ? AND session_id = ?")
                .get(input.throughMessageId, sourceId) as { entry_id: number | null } | undefined;

            if (found === undefined || found.entry_id === null) {
                throw new AppError(
                    "not_found",
                    `Message ${input.throughMessageId} not found in session ${sourceId}`,
                );
            }
        }

        const parsedThinking = ThinkingLevelSchema.safeParse(source.thinkingLevel);
        const child = this.#sessions.create(
            {
                title: input.title ?? `${source.title} (fork)`,
                cwd: source.cwd,
                modelSpec: source.modelSpec,
                thinkingLevel: parsedThinking.success ? parsedThinking.data : null,
                systemInstructions: source.systemInstructions,
            },
            { forkedFromSessionId: sourceId },
        );

        await this.#runtime.forkConversation(sourceId, child.id, input.throughMessageId);
        await this.ensureAttached(child.id);

        return child;
    }

    async ensureAttached(sessionId: string): Promise<void> {
        this.#sessions.get(sessionId);
        const existing = this.#attached.get(sessionId);

        if (existing !== undefined) {
            await existing;

            return;
        }

        const operation = this.#attach(sessionId);
        this.#attached.set(sessionId, operation);

        try {
            await operation;
        } catch (error) {
            this.#attached.delete(sessionId);
            throw error;
        }
    }

    async #attach(sessionId: string): Promise<void> {
        const conversation = await this.#runtime.ensureConversation(sessionId);
        const row = this.#db
            .prepare("SELECT last_entry_id FROM session_conversations WHERE session_id = ?")
            .get(sessionId) as { last_entry_id: number } | undefined;
        let last = Math.max(row?.last_entry_id ?? 0, this.#messages.maxEntryId(sessionId));

        this.#lastProjected.set(sessionId, last);

        let cursor: Cursor | undefined;

        for (;;) {
            const page = await conversation.entries(
                {
                    order: "ascending",
                    ...(last > 0 ? { minEntryId: (last + 1) as EntryId } : {}),
                },
                200,
                cursor,
                BACKGROUND_CONTEXT,
            );

            for (const entry of page.items) {
                this.#projectEntry(sessionId, entry);
                last = Math.max(last, entry.id);
            }

            if (page.next === undefined) {
                break;
            }

            cursor = page.next;
        }

        this.#setLastEntryId(sessionId, last);

        const observation = await this.#runtime.harness.observeConversation(
            conversation.id,
            {
                advance: (call) => {
                    if (call.kind !== "value") {
                        return;
                    }

                    try {
                        this.#processView(sessionId, call.value);
                    } catch {
                        // A projection failure must not detach the pi-durable observer.
                    }
                },
                end: () => {},
            },
            BACKGROUND_CONTEXT,
            { min: 1, max: 200 },
        );

        this.#observations.set(sessionId, observation);
    }

    #setLastEntryId(sessionId: string, last: number): void {
        if ((this.#lastProjected.get(sessionId) ?? 0) >= last) {
            return;
        }

        this.#lastProjected.set(sessionId, last);
        this.#db
            .prepare("UPDATE session_conversations SET last_entry_id = ? WHERE session_id = ?")
            .run(last, sessionId);
    }

    #projectEntry(sessionId: string, entry: EntryRecord): number | null {
        const message = this.#messages.projectEntry(sessionId, entry);

        return message?.id ?? null;
    }

    #processView(sessionId: string, view: ConversationView): void {
        let last = this.#lastProjected.get(sessionId) ?? 0;

        for (const entry of view.entries) {
            if (entry.id <= last) {
                continue;
            }

            const messageId = this.#projectEntry(sessionId, entry);
            last = entry.id;

            if (entry.kind === POCKET_INPUT_ENTRY_KIND) {
                const parsed = parsePocketInputData(entry.data);

                if (parsed !== undefined) {
                    this.#lastRequestId.set(sessionId, parsed.requestId);
                }
            }

            if (entry.kind === AssistantEntry.kind) {
                const active = this.#active.get(sessionId);
                const message = entry.model?.[0];

                if (active !== undefined && message?.role === "assistant") {
                    if (messageId !== null) {
                        active.assistantMessageIds.push(messageId);
                        active.lastAssistantMessageId = messageId;
                    }

                    this.#flushPartial(sessionId, message);
                }

                this.#partial.delete(sessionId);
            }
        }

        this.#setLastEntryId(sessionId, last);

        const inbox = view.docs["pi.inbox"] ?? null;
        const inboxJson = JSON.stringify(inbox);

        if (this.#inboxState.get(sessionId) !== inboxJson) {
            const hadState = this.#inboxState.has(sessionId);

            this.#inboxState.set(sessionId, inboxJson);

            if (hadState && this.#onQueueChange !== undefined) {
                void Promise.resolve(this.#onQueueChange(sessionId)).catch(() => {});
            }
        }

        const live = view.docs["pi.live"] as LiveState | undefined;
        const nextRun = live?.run;
        let active = this.#active.get(sessionId);

        const nextInputKey = nextRun === undefined ? undefined : JSON.stringify(nextRun.inputs);

        if (active !== undefined && (nextRun === undefined || active.inputKey !== nextInputKey)) {
            const failure =
                live?.runFailure?.taskId === active.taskId ? live.runFailure : undefined;
            const status: RunStatus =
                failure?.reason === "aborted"
                    ? "stopped"
                    : failure !== undefined
                      ? "failed"
                      : "completed";
            const error =
                failure !== undefined && failure.reason !== "aborted"
                    ? (failure.detail ?? failure.reason)
                    : failure?.reason === "aborted" && failure.detail !== undefined
                      ? failure.detail
                      : undefined;
            const info: TurnFinishedInfo = {
                sessionId,
                runId: active.runId,
                taskId: active.taskId,
                requestId: active.requestId,
                status,
                ...(error === undefined ? {} : { error }),
                assistantMessageIds: [...active.assistantMessageIds],
            };

            this.#broadcast({
                type: "run.finished",
                sessionId,
                runId: active.runId,
                status,
                ...(active.lastAssistantMessageId === undefined
                    ? {}
                    : { messageId: active.lastAssistantMessageId }),
                ...(error === undefined ? {} : { error }),
            });
            this.#active.delete(sessionId);
            this.#partial.delete(sessionId);
            active = undefined;
            this.#notify(info);
        }

        if (active !== undefined && nextRun !== undefined && active.inputKey === nextInputKey) {
            active.taskId = nextRun.taskId;
        }

        if (nextRun !== undefined && active === undefined) {
            const requestId = this.#lastRequestId.get(sessionId) ?? "";
            const startedAt = Date.now();

            active = {
                runId: String(nextRun.taskId),
                requestId,
                taskId: nextRun.taskId,
                inputKey: nextInputKey ?? "[]",
                startedAt,
                assistantMessageIds: [],
            };
            this.#active.set(sessionId, active);
            this.#partial.delete(sessionId);
            this.#activity.set(sessionId, startedAt);
            this.#broadcast({
                type: "run.started",
                sessionId,
                runId: active.runId,
                requestId,
            });
        }

        if (active !== undefined && nextRun !== undefined) {
            this.#activity.set(sessionId, Date.now());
            const partial = live?.generation?.message;

            if (partial !== undefined) {
                this.#emitPartial(sessionId, active, partial as unknown as AssistantMessage);
            }
        }
    }

    #emitPartial(sessionId: string, active: ActiveRun, message: AssistantMessage): void {
        let state = this.#partial.get(sessionId);

        if (state === undefined) {
            state = { text: "", thinking: "", toolCalls: new Map() };
            this.#partial.set(sessionId, state);
        }

        let text = "";
        let thinking = "";

        for (const block of message.content) {
            if (block.type === "text") {
                text += block.text;
            } else if (block.type === "thinking") {
                thinking += block.thinking;
            }
        }

        if (text.length > state.text.length && text.startsWith(state.text)) {
            this.#broadcast({
                type: "run.delta",
                sessionId,
                runId: active.runId,
                delta: { type: "text", text: text.slice(state.text.length) },
            });
        }

        if (thinking.length > state.thinking.length && thinking.startsWith(state.thinking)) {
            this.#broadcast({
                type: "run.delta",
                sessionId,
                runId: active.runId,
                delta: { type: "thinking", thinking: thinking.slice(state.thinking.length) },
            });
        }

        state.text = text;
        state.thinking = thinking;

        message.content.forEach((block, index) => {
            if (block.type !== "toolCall") {
                return;
            }

            const json = JSON.stringify(block.arguments ?? {});
            const previous = state!.toolCalls.get(index) ?? "";

            if (json === previous) {
                return;
            }

            const delta = json.startsWith(previous) ? json.slice(previous.length) : json;

            state!.toolCalls.set(index, json);

            if (delta.length > 0) {
                this.#broadcast({
                    type: "run.delta",
                    sessionId,
                    runId: active.runId,
                    delta: { type: "toolCall", contentIndex: index, delta },
                });
            }
        });
    }

    #flushPartial(sessionId: string, message: AssistantMessage): void {
        const active = this.#active.get(sessionId);

        if (active === undefined) {
            return;
        }

        this.#emitPartial(sessionId, active, message);
        this.#partial.delete(sessionId);
    }

    #notify(info: TurnFinishedInfo): void {
        const listener = this.#listener;

        if (listener === null) {
            return;
        }

        void Promise.resolve(listener(info)).catch(() => {});
    }

    #broadcast(event: LiveEvent): void {
        this.#ws.broadcastEvent(event);
    }
}

export function historyToPiMessages(
    messages: readonly Message[],
    model: { api: string; provider: string; modelId: string },
): PiMessage[] {
    const result: PiMessage[] = [];
    const zeroUsage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    for (const message of messages) {
        if (message.role === "user") {
            const content: (PiTextContent | PiImageContent)[] = [];

            for (const block of message.content) {
                if (block.type === "text") {
                    content.push({ type: "text", text: block.text });
                } else if (block.type === "image") {
                    content.push({
                        type: "image",
                        mimeType: block.mimeType,
                        data: block.data,
                    });
                }
            }

            result.push({
                role: "user",
                content,
                timestamp: message.createdAt,
            });
        } else if (message.role === "assistant") {
            const content: (PiTextContent | ThinkingContent | ToolCall)[] = [];

            for (const block of message.content) {
                if (block.type === "text") {
                    content.push({
                        type: "text",
                        text: block.text,
                        ...(block.textSignature === undefined
                            ? {}
                            : { textSignature: block.textSignature }),
                    });
                } else if (block.type === "thinking") {
                    content.push({
                        type: "thinking",
                        thinking: block.thinking,
                        ...(block.thinkingSignature === undefined
                            ? {}
                            : { thinkingSignature: block.thinkingSignature }),
                        ...(block.redacted === undefined ? {} : { redacted: block.redacted }),
                    });
                } else if (block.type === "toolCall") {
                    content.push({
                        type: "toolCall",
                        id: block.id,
                        name: block.name,
                        arguments: block.arguments as ToolCall["arguments"],
                        ...(block.thoughtSignature === undefined
                            ? {}
                            : { thoughtSignature: block.thoughtSignature }),
                        ...(block.argumentsError === undefined
                            ? {}
                            : { argumentsError: block.argumentsError }),
                    });
                }
            }

            const assistant: AssistantMessage = {
                role: "assistant",
                content,
                api: model.api,
                provider: model.provider,
                model: model.modelId,
                usage: message.usage ?? zeroUsage,
                stopReason: "stop",
                timestamp: message.createdAt,
            };

            result.push(assistant);
        } else if (message.role === "tool") {
            for (const block of message.content) {
                if (block.type !== "toolResult") {
                    continue;
                }

                result.push({
                    role: "toolResult",
                    toolCallId: block.toolCallId,
                    toolName: block.toolName,
                    content: block.content.map((part) =>
                        part.type === "text"
                            ? { type: "text" as const, text: part.text }
                            : { type: "image" as const, mimeType: part.mimeType, data: part.data },
                    ),
                    isError: block.isError,
                    timestamp: message.createdAt,
                });
            }
        }
    }

    return result;
}
