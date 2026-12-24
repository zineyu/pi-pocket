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
    type Session,
    type Usage,
} from "@pi-pocket/shared";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    AssistantEntry,
    ToolResultEntry,
    UserEntry,
    type EntryRecord,
} from "@earendil-works/pi-durable";
import type { SessionsService } from "../services/sessions.ts";
import { POCKET_INPUT_ENTRY_KIND } from "./input-entry.ts";
import type { PiBridge } from "./pi-bridge.ts";
import type { PiRuntime } from "./pi-runtime.ts";

interface MessageRow {
    id: number;
    session_id: string;
    role: MessageRole;
    content_json: string;
    parent_id: number | null;
    usage_json: string | null;
    created_at: number;
    entry_id: number | null;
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

function parseMessageUsage(usage: unknown): Usage | null {
    if (usage === null || usage === undefined) {
        return null;
    }

    const parsed = UsageSchema.safeParse(usage);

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

export class MessageStore {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #emit: (type: PersistedEventType, payload: Record<string, unknown>) => void;
    #runtime: PiRuntime | undefined;
    #bridge: PiBridge | undefined;

    constructor(
        db: DatabaseSync,
        sessions: SessionsService,
        emit: (type: PersistedEventType, payload: Record<string, unknown>) => void,
    ) {
        this.#db = db;
        this.#sessions = sessions;
        this.#emit = emit;
    }

    attach(runtime: PiRuntime, bridge: PiBridge): void {
        this.#runtime = runtime;
        this.#bridge = bridge;
    }

    /** Insert a projected pi-durable entry once; returns the host message or null when the entry is display-only. */
    projectEntry(
        sessionId: string,
        entry: {
            readonly id: number;
            readonly kind: string;
            readonly model?: readonly PiMessage[];
        },
    ): Message | null {
        const existing = this.#db
            .prepare("SELECT id FROM messages WHERE session_id = ? AND entry_id = ?")
            .get(sessionId, entry.id) as { id: number } | undefined;

        if (existing !== undefined) {
            return null;
        }

        const message = entry.model?.[0];

        if (
            (entry.kind === UserEntry.kind || entry.kind === POCKET_INPUT_ENTRY_KIND) &&
            message?.role === "user"
        ) {
            return this.#insertProjected(
                sessionId,
                "user",
                userContentToBlocks(message.content),
                null,
                entry.id,
                message.timestamp,
            );
        }

        if (entry.kind === AssistantEntry.kind && message?.role === "assistant") {
            if (message.stopReason === "aborted") {
                return null;
            }

            return this.#insertProjected(
                sessionId,
                "assistant",
                assistantToBlocks(message.content),
                parseMessageUsage(message.usage),
                entry.id,
                message.timestamp,
            );
        }

        if (entry.kind === ToolResultEntry.kind && message?.role === "toolResult") {
            return this.#insertProjected(
                sessionId,
                "tool",
                [toolResultToBlock(message)],
                null,
                entry.id,
                message.timestamp,
            );
        }

        return null;
    }

    #insertProjected(
        sessionId: string,
        role: MessageRole,
        content: readonly MessageBlock[],
        usage: Usage | null,
        entryId: number,
        createdAt: number | undefined,
    ): Message | null {
        const parentId =
            (
                this.#db
                    .prepare("SELECT MAX(id) AS id FROM messages WHERE session_id = ?")
                    .get(sessionId) as { id: number | null }
            ).id ?? null;
        const timestamp = createdAt ?? Date.now();
        const result = this.#db
            .prepare(
                `INSERT INTO messages
                    (session_id, role, content_json, parent_id, usage_json, created_at, entry_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                sessionId,
                role,
                JSON.stringify(content),
                parentId,
                usage === null ? null : JSON.stringify(usage),
                timestamp,
                entryId,
            );
        const message: Message = {
            id: Number(result.lastInsertRowid),
            sessionId,
            role,
            content: [...content],
            parentId,
            usage,
            createdAt: timestamp,
        };

        this.#emit("message.appended", { message });

        return message;
    }

    findByEntryId(sessionId: string, entryId: number): Message | null {
        const row = this.#db
            .prepare("SELECT * FROM messages WHERE session_id = ? AND entry_id = ?")
            .get(sessionId, entryId) as MessageRow | undefined;

        return row ? rowToMessage(row) : null;
    }

    maxEntryId(sessionId: string): number {
        const row = this.#db
            .prepare("SELECT MAX(entry_id) AS maxId FROM messages WHERE session_id = ?")
            .get(sessionId) as { maxId: number | null };

        return row.maxId ?? 0;
    }

    list(sessionId: string): Message[] {
        const rows = this.#db
            .prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY id ASC")
            .all(sessionId) as unknown as MessageRow[];

        return rows.map(rowToMessage);
    }

    async append(
        sessionId: string,
        role: MessageRole,
        content: readonly MessageBlock[],
        options: { parentId?: number | null; usage?: Usage | null; createdAt?: number } = {},
    ): Promise<Message> {
        if (this.#runtime === undefined || this.#bridge === undefined) {
            throw new AppError(
                "internal",
                "Message store is not attached to the conversation runtime",
            );
        }

        this.#sessions.get(sessionId);
        const conversation = await this.#runtime.ensureConversation(sessionId);

        await this.#bridge.ensureAttached(sessionId);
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

        const existing = this.findByEntryId(sessionId, first.id);

        if (existing !== null) {
            return existing;
        }

        const projected = this.projectEntry(sessionId, first);

        if (projected === null) {
            throw new AppError("internal", "Message projection could not be created");
        }

        return projected;
    }

    async forkSession(sourceId: string, input: ForkSession): Promise<Session> {
        if (this.#runtime === undefined || this.#bridge === undefined) {
            throw new AppError(
                "internal",
                "Message store is not attached to the conversation runtime",
            );
        }

        const source = this.#sessions.get(sourceId);

        await this.#bridge.ensureAttached(sourceId);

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
        await this.#bridge.ensureAttached(child.id);

        return child;
    }
}

function userContentToBlocks(
    content: string | readonly { type: string; text?: string; mimeType?: string; data?: string }[],
): MessageBlock[] {
    if (typeof content === "string") {
        return [{ type: "text", text: content }];
    }

    const blocks: MessageBlock[] = [];

    for (const block of content) {
        if (block.type === "text" && typeof block.text === "string") {
            blocks.push({ type: "text", text: block.text });
        } else if (
            block.type === "image" &&
            typeof block.mimeType === "string" &&
            typeof block.data === "string"
        ) {
            blocks.push({ type: "image", mimeType: block.mimeType, data: block.data });
        }
    }

    return blocks;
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
