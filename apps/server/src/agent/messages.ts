import type { DatabaseSync } from "node:sqlite";
import type {
    AssistantMessage as PiAssistantMessage,
    ThinkingContent,
    ToolCall,
    ToolResultMessage as PiToolResultMessage,
    ImageContent as PiImageContent,
    Message as PiMessage,
    TextContent as PiTextContent,
} from "@earendil-works/pi-ai";
import {
    AppError,
    MessageBlockSchema,
    ThinkingLevelSchema,
    UsageSchema,
    type ForkSession,
    type Message,
    type MessageBlock,
    type MessageRole,
    type PersistedEventType,
    type QueueMode,
    type Session,
    type Usage,
} from "@pi-pocket/shared";
import type { SessionsService } from "../services/sessions.ts";

interface MessageRow {
    id: number;
    session_id: string;
    role: MessageRole;
    content_json: string;
    parent_id: number | null;
    usage_json: string | null;
    created_at: number;
}

interface QueueRow {
    id: number;
    session_id: string;
    request_id: string;
    text: string;
    mode: QueueMode;
    attachments_json: string;
    created_at: number;
}

export interface QueueItemRecord {
    readonly id: number;
    readonly sessionId: string;
    readonly requestId: string;
    readonly text: string;
    readonly mode: QueueMode;
    readonly attachments: string[];
    readonly createdAt: number;
}

function parseBlocks(json: string): MessageBlock[] {
    const parsed = MessageBlockSchema.array().safeParse(JSON.parse(json));

    if (!parsed.success) {
        throw new AppError("internal", "Stored message content is invalid");
    }

    return parsed.data;
}

function parseUsage(json: string | null): Usage | null {
    if (json === null) {
        return null;
    }

    const parsed = UsageSchema.safeParse(JSON.parse(json));

    return parsed.success ? parsed.data : null;
}

function rowToMessage(row: MessageRow): Message {
    return {
        id: row.id,
        sessionId: row.session_id,
        role: row.role,
        content: parseBlocks(row.content_json),
        parentId: row.parent_id,
        usage: parseUsage(row.usage_json),
        createdAt: row.created_at,
    };
}

export function rowToQueueItem(row: QueueRow): QueueItemRecord {
    return {
        id: row.id,
        sessionId: row.session_id,
        requestId: row.request_id,
        text: row.text,
        mode: row.mode,
        attachments: JSON.parse(row.attachments_json) as string[],
        createdAt: row.created_at,
    };
}

export function listQueue(db: DatabaseSync, sessionId: string): QueueItemRecord[] {
    const rows = db
        .prepare("SELECT * FROM session_queue WHERE session_id = ? ORDER BY position ASC, id ASC")
        .all(sessionId) as unknown as QueueRow[];

    return rows.map(rowToQueueItem);
}

export class MessageStore {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #emit: (type: PersistedEventType, payload: Record<string, unknown>) => void;

    constructor(
        db: DatabaseSync,
        sessions: SessionsService,
        emit: (type: PersistedEventType, payload: Record<string, unknown>) => void,
    ) {
        this.#db = db;
        this.#sessions = sessions;
        this.#emit = emit;
    }

    list(sessionId: string): Message[] {
        const rows = this.#db
            .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC")
            .all(sessionId) as unknown as MessageRow[];

        return rows.map(rowToMessage);
    }

    append(
        sessionId: string,
        role: MessageRole,
        content: readonly MessageBlock[],
        options: { parentId?: number | null; usage?: Usage | null; createdAt?: number } = {},
    ): Message {
        const parentId =
            options.parentId !== undefined
                ? options.parentId
                : ((
                      this.#db
                          .prepare("SELECT MAX(id) AS id FROM messages WHERE session_id = ?")
                          .get(sessionId) as { id: number | null }
                  ).id ?? null);
        const createdAt = options.createdAt ?? Date.now();
        const result = this.#db
            .prepare(
                `INSERT INTO messages (session_id, role, content_json, parent_id, usage_json, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(
                sessionId,
                role,
                JSON.stringify(content),
                parentId,
                options.usage ? JSON.stringify(options.usage) : null,
                createdAt,
            );
        const message: Message = {
            id: Number(result.lastInsertRowid),
            sessionId,
            role,
            content: [...content],
            parentId,
            usage: options.usage ?? null,
            createdAt,
        };

        this.#emit("message.appended", { message });

        return message;
    }

    forkSession(sourceId: string, input: ForkSession): Session {
        const source = this.#sessions.get(sourceId);

        if (input.throughMessageId !== undefined) {
            const found = this.#db
                .prepare("SELECT id FROM messages WHERE id = ? AND session_id = ?")
                .get(input.throughMessageId, sourceId);

            if (!found) {
                throw new AppError(
                    "not_found",
                    `Message ${input.throughMessageId} not found in session ${sourceId}`,
                );
            }
        }

        const rows = (input.throughMessageId === undefined
            ? this.#db
                  .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC")
                  .all(sourceId)
            : this.#db
                  .prepare(
                      "SELECT * FROM messages WHERE session_id = ? AND id <= ? ORDER BY id ASC",
                  )
                  .all(sourceId, input.throughMessageId)) as unknown as MessageRow[];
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
        const idMap = new Map<number, number>();

        for (const row of rows) {
            const parentId = row.parent_id === null ? null : (idMap.get(row.parent_id) ?? null);
            const copied = this.append(child.id, row.role, parseBlocks(row.content_json), {
                parentId,
                usage: parseUsage(row.usage_json),
                createdAt: row.created_at,
            });

            idMap.set(row.id, copied.id);
        }

        return child;
    }
}

export function assistantToBlocks(
    content: readonly (PiTextContent | ThinkingContent | ToolCall)[],
): MessageBlock[] {
    const blocks: MessageBlock[] = [];

    for (const block of content) {
        if (block.type === "text") {
            if (block.text === "" && !block.textSignature) {
                continue;
            }

            blocks.push({
                type: "text",
                text: block.text,
                ...(block.textSignature === undefined
                    ? {}
                    : { textSignature: block.textSignature }),
            });
        } else if (block.type === "thinking") {
            if (block.thinking === "" && !block.thinkingSignature) {
                continue;
            }

            blocks.push({
                type: "thinking",
                thinking: block.thinking,
                ...(block.thinkingSignature === undefined
                    ? {}
                    : { thinkingSignature: block.thinkingSignature }),
                ...(block.redacted === undefined ? {} : { redacted: block.redacted }),
            });
        } else {
            blocks.push({
                type: "toolCall",
                id: block.id,
                name: block.name,
                arguments: block.arguments as Record<string, unknown>,
                ...(block.thoughtSignature === undefined
                    ? {}
                    : { thoughtSignature: block.thoughtSignature }),
                ...(block.argumentsError === undefined
                    ? {}
                    : { argumentsError: block.argumentsError }),
            });
        }
    }

    return blocks;
}

export function toolResultToBlock(message: PiToolResultMessage): MessageBlock {
    const content: (PiTextContent | PiImageContent)[] = [];

    for (const block of message.content) {
        if (block.type === "text") {
            content.push({ type: "text", text: block.text });
        } else {
            content.push({ type: "image", mimeType: block.mimeType, data: block.data });
        }
    }

    return {
        type: "toolResult",
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        content,
        isError: message.isError,
    };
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

            const assistant: PiAssistantMessage = {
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
