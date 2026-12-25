import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api } from "@earendil-works/pi-ai";
import {
    LiveDoc,
    defineExtension,
    defineTool as defineDurableTool,
    createRegistry,
    Harness,
    type AnyTask,
    type Conversation,
    type ConversationId,
    type Registry,
    type ToolExecutionApi,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Type } from "typebox";
import { AppError, ThinkingLevelSchema, type Session } from "@pi-pocket/shared";
import type { RecallService, RecallTurn } from "../context/recall.ts";
import type { LimitGate } from "../models/limit-gate.ts";
import { parseModelSpec, type PocketModelRuntime } from "../models/runtime.ts";
import { createGatedModels, type UsageRecorder } from "../models/runtime-gate.ts";
import type { MemoryService } from "../memory/index.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { SettingsService } from "../services/settings.ts";
import { builtinTools, type ToolDefinition } from "./tools.ts";

const PREFIX = "pi_";

/** Shares Pocket's one SQLite connection while keeping its lifetime owned by PocketDatabase. */
class SharedSqliteDatabase extends NodeSqliteDatabase {
    override async close(): Promise<void> {}
}
export interface PiRuntimeOptions {
    readonly db: DatabaseSync;
    readonly modelRuntime: PocketModelRuntime;
    readonly sessions: SessionsService;
    readonly settings: SettingsService;
    readonly memory?: Pick<MemoryService, "promptContext">;
    readonly recall: RecallService;
    readonly limits: LimitGate;
    readonly providers: UsageRecorder;
    readonly now?: () => number;
}

function recallTools(
    getSessionId: (conversationId: ConversationId) => string | undefined,
    turns: Map<string, { runKey: string; turn: RecallTurn }>,
    recall: RecallService,
): ToolRegistration[] {
    const resolveTurn = async (
        conversationId: ConversationId,
        api: ToolExecutionApi,
        context: Parameters<ToolExecutionApi["agent"]>[0],
    ): Promise<{ sessionId: string; turn: RecallTurn }> => {
        const sessionId = getSessionId(conversationId);

        if (sessionId === undefined) {
            throw new Error("Transcript recall is unavailable for this conversation");
        }

        const live = await api.snapshot(LiveDoc, conversationId, context);
        const runKey = String(live?.run?.taskId ?? "idle");
        let cached = turns.get(sessionId);

        if (cached === undefined || cached.runKey !== runKey) {
            cached = { runKey, turn: recall.startTurn(sessionId) };
            turns.set(sessionId, cached);
        }

        return { sessionId, turn: cached.turn };
    };

    return [
        defineDurableTool({
            name: "transcript_search",
            description:
                "Search this session's full transcript, including messages before compaction. Returns redacted snippets in archival fences.",
            parameters: Type.Object({
                query: Type.String({ minLength: 1, maxLength: 200 }),
                limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
            }),
            execute: async (args, api, context) => {
                const { turn } = await resolveTurn(api.conversationId, api, context);
                const text = turn.transcriptSearch({
                    query: args.query,
                    ...(args.limit === undefined ? {} : { limit: args.limit }),
                });

                return {
                    output: [{ type: "text" as const, text }],
                    details: {
                        kind: "transcript_search",
                        usedChars: turn.usedChars,
                        budgetChars: turn.budgetChars,
                    },
                };
            },
        }),
        defineDurableTool({
            name: "transcript_read",
            description:
                "Read a message-id range from this session's full transcript, including compacted history. Returns redacted text in an archival fence.",
            parameters: Type.Object({
                fromMessageId: Type.Integer({ minimum: 1 }),
                toMessageId: Type.Optional(Type.Integer({ minimum: 1 })),
            }),
            execute: async (args, api, context) => {
                const { turn } = await resolveTurn(api.conversationId, api, context);
                const text = turn.transcriptRead({
                    fromMessageId: args.fromMessageId,
                    ...(args.toMessageId === undefined ? {} : { toMessageId: args.toMessageId }),
                });

                return {
                    output: [{ type: "text" as const, text }],
                    details: {
                        kind: "transcript_read",
                        usedChars: turn.usedChars,
                        budgetChars: turn.budgetChars,
                    },
                };
            },
        }),
    ];
}

function durableTools(tools: readonly ToolDefinition[]): ToolRegistration[] {
    return tools.map((tool) =>
        defineDurableTool({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters as unknown as object,
            execute: async (args, api, context) => {
                const agent = await api.agent(context);
                const cwd = agent.cwd ?? process.cwd();
                const signal = context.abortSignal ?? new AbortController().signal;
                const result = await tool.execute(api.callId, args as never, { cwd, signal });

                return {
                    output: result.content,
                    ...(result.details === undefined ? {} : { details: result.details as never }),
                };
            },
        }),
    );
}

/** Host-owned pi-durable Harness over pocket.db, with Pocket tools, session mapping, and seeding. */
export class PiRuntime {
    readonly #db: DatabaseSync;
    readonly #harness: Harness;
    readonly #registry: Registry;
    readonly #modelRuntime: PocketModelRuntime;
    readonly #sessions: SessionsService;
    readonly #settings: SettingsService;
    readonly #memory: Pick<MemoryService, "promptContext"> | undefined;
    readonly #now: () => number;
    readonly #sessionConversations = new Map<string, ConversationId>();
    readonly #conversationSessions = new Map<ConversationId, string>();
    readonly #pending = new Map<string, Promise<ConversationId>>();
    readonly #systemConversationId: ConversationId;

    private constructor(
        options: PiRuntimeOptions,
        harness: Harness,
        registry: Registry,
        systemConversationId: ConversationId,
    ) {
        this.#db = options.db;
        this.#harness = harness;
        this.#registry = registry;
        this.#modelRuntime = options.modelRuntime;
        this.#sessions = options.sessions;
        this.#settings = options.settings;
        this.#memory = options.memory;
        this.#now = options.now ?? Date.now;
        this.#systemConversationId = systemConversationId;
        this.#loadMappings();
    }

    static async open(options: PiRuntimeOptions): Promise<PiRuntime> {
        const sharedDatabase = new SharedSqliteDatabase(options.db);
        const storage = await SqliteStorage.open(sharedDatabase, { prefix: PREFIX });
        const registry = createRegistry();
        const models = createGatedModels(options.modelRuntime.models, {
            limits: options.limits,
            providers: options.providers,
        });
        let runtime: PiRuntime | undefined;
        const recallTurns = new Map<string, { runKey: string; turn: RecallTurn }>();
        const tools = [
            ...durableTools(builtinTools()),
            ...recallTools(
                (conversationId) => runtime?.sessionIdForConversation(conversationId),
                recallTurns,
                options.recall,
            ),
        ];
        registry.install(
            defineExtension({
                name: "pocket-tools",
                tools,
            }),
        );

        const harness = await Harness.open(
            storage,
            {
                models,
                registry,
                now: options.now,
                settings: {
                    compaction: {
                        enabled: false,
                        keepRecentTokens: 0,
                        reserveTokens: 4_096,
                        backgroundTokens: 0,
                    },
                    progress: {
                        partialIntervalMs: 35,
                        outputIntervalMs: 50,
                        persistWithinMs: 1000,
                    },
                    steeringMode: "one-at-a-time",
                    followUpMode: "one-at-a-time",
                    afterFailedRun: "keep",
                },
            },
            BACKGROUND_CONTEXT,
        );
        const system = await harness.createConversation(
            { ownership: { kind: "ownerless" } },
            BACKGROUND_CONTEXT,
        );

        runtime = new PiRuntime(options, harness, registry, system.id);

        return runtime;
    }

    get harness(): Harness {
        return this.#harness;
    }

    registerTask(task: AnyTask): void {
        this.#registry.install(
            defineExtension({
                name: `pocket-task:${task.definition.name}`,
                tasks: [task],
            }),
        );
    }

    get systemConversationId(): ConversationId {
        return this.#systemConversationId;
    }

    sessionIdForConversation(conversationId: ConversationId | number): string | undefined {
        return this.#conversationSessions.get(conversationId as ConversationId);
    }

    conversationIdForSession(sessionId: string): number | undefined {
        return this.#sessionConversations.get(sessionId);
    }

    dropSession(sessionId: string): void {
        const conversationId = this.#sessionConversations.get(sessionId);

        if (conversationId !== undefined) {
            this.#conversationSessions.delete(conversationId);
            this.#sessionConversations.delete(sessionId);
        }

        this.#pending.delete(sessionId);
    }

    async ensureConversation(sessionId: string): Promise<Conversation> {
        this.#sessions.get(sessionId);
        const existing = this.#sessionConversations.get(sessionId);

        if (existing !== undefined) {
            const conversation = await this.#harness.conversation(existing, BACKGROUND_CONTEXT);

            if (conversation !== undefined) {
                return conversation;
            }

            this.#sessionConversations.delete(sessionId);
            this.#conversationSessions.delete(existing);
            this.#db
                .prepare("DELETE FROM session_conversations WHERE session_id = ?")
                .run(sessionId);
        }

        const pending = this.#pending.get(sessionId);

        if (pending !== undefined) {
            const id = await pending;

            return this.#harness.conversation(id, BACKGROUND_CONTEXT) as unknown as Conversation;
        }

        const operation = this.#findOrCreateConversation(sessionId);
        this.#pending.set(sessionId, operation);

        try {
            const id = await operation;
            const conversation = await this.#harness.conversation(id, BACKGROUND_CONTEXT);

            if (conversation === undefined) {
                throw new AppError("internal", "Conversation disappeared");
            }

            return conversation;
        } finally {
            this.#pending.delete(sessionId);
        }
    }

    async configureSession(conversation: Conversation, session: Session): Promise<void> {
        const settings = this.#settings.get();
        let spec = parseModelSpec(session.modelSpec);

        if (spec === null && settings.defaultModel !== null) {
            spec = {
                provider: settings.defaultModel.provider,
                modelId: settings.defaultModel.modelId,
            };
        }

        if (spec === null) {
            const first = this.#modelRuntime.getModels()[0];

            if (first !== undefined) {
                spec = { provider: first.provider, modelId: first.id };
            }
        }

        const modelExists =
            spec !== null && this.#modelRuntime.getModel(spec.provider, spec.modelId) !== undefined;
        const rawThinking =
            session.thinkingLevel ??
            (spec !== null &&
            settings.defaultModel?.provider === spec.provider &&
            settings.defaultModel?.modelId === spec.modelId
                ? (settings.defaultModel.thinkingLevel ?? "off")
                : "off");
        const parsedThinking = ThinkingLevelSchema.safeParse(rawThinking);
        const thinkingLevel = parsedThinking.success ? parsedThinking.data : "off";
        const basePrompt =
            session.systemInstructions ??
            "You are Pi Pocket, a coding agent. Be concise and use tools when helpful.";
        const cwd = resolve(session.cwd);
        const memoryPrompt = this.#memory?.promptContext(session.id, cwd) ?? "";
        const instructions =
            memoryPrompt.length > 0 ? `${basePrompt}\n\n${memoryPrompt}` : basePrompt;

        await conversation.configure(
            {
                ...(modelExists && spec !== null
                    ? { model: { provider: spec.provider, modelId: spec.modelId } }
                    : { model: null }),
                thinkingLevel,
                instructions,
                cwd,
                maxTurns: 32,
            },
            BACKGROUND_CONTEXT,
        );
    }

    async forkConversation(
        sourceSessionId: string,
        childSessionId: string,
        throughMessageId?: number,
    ): Promise<Conversation> {
        const source = await this.ensureConversation(sourceSessionId);
        let entryId: number | undefined;

        if (throughMessageId !== undefined) {
            const row = this.#db
                .prepare("SELECT entry_id FROM messages WHERE id = ? AND session_id = ?")
                .get(throughMessageId, sourceSessionId) as { entry_id: number | null } | undefined;

            if (row === undefined) {
                throw new AppError(
                    "not_found",
                    `Message ${throughMessageId} not found in session ${sourceSessionId}`,
                );
            }

            if (row.entry_id === null) {
                throw new AppError(
                    "not_found",
                    `Message ${throughMessageId} is not part of the durable conversation`,
                );
            }

            entryId = row.entry_id;
        } else {
            const page = await source.entries(
                { order: "descending" },
                1,
                undefined,
                BACKGROUND_CONTEXT,
            );

            entryId = page.items[0]?.id;
        }

        let child: Conversation;

        if (entryId === undefined) {
            child = await this.#harness.createConversation(
                { ownership: { kind: "ownerless" } },
                BACKGROUND_CONTEXT,
            );
        } else {
            child = await source.fork(
                entryId as never,
                { ownership: { kind: "ownerless" } },
                BACKGROUND_CONTEXT,
            );
        }

        this.#recordMapping(childSessionId, child.id);

        return child;
    }

    async close(): Promise<void> {
        await this.#harness.close(BACKGROUND_CONTEXT);
    }

    #recordMapping(sessionId: string, conversationId: ConversationId): void {
        const existing = this.#sessionConversations.get(sessionId);

        if (existing !== undefined && existing !== conversationId) {
            this.#conversationSessions.delete(existing);
        }

        this.#sessionConversations.set(sessionId, conversationId);
        this.#conversationSessions.set(conversationId, sessionId);
        this.#db
            .prepare(
                `INSERT INTO session_conversations (session_id, conversation_id, last_entry_id, created_at)
                 VALUES (?, ?, COALESCE((SELECT last_entry_id FROM session_conversations WHERE session_id = ?), 0), ?)
                 ON CONFLICT(session_id) DO UPDATE SET conversation_id = excluded.conversation_id`,
            )
            .run(sessionId, conversationId, sessionId, this.#now());
    }

    async #findOrCreateConversation(sessionId: string): Promise<ConversationId> {
        const row = this.#db
            .prepare("SELECT conversation_id FROM session_conversations WHERE session_id = ?")
            .get(sessionId) as { conversation_id: number } | undefined;

        if (row !== undefined) {
            const id = row.conversation_id as ConversationId;
            const existing = await this.#harness.conversation(id, BACKGROUND_CONTEXT);

            if (existing !== undefined) {
                this.#sessionConversations.set(sessionId, id);
                this.#conversationSessions.set(id, sessionId);

                return id;
            }

            this.#db
                .prepare("DELETE FROM session_conversations WHERE session_id = ?")
                .run(sessionId);
        }

        const conversation = await this.#harness.createConversation(
            { ownership: { kind: "ownerless" } },
            BACKGROUND_CONTEXT,
        );

        this.#recordMapping(sessionId, conversation.id);

        return conversation.id;
    }

    async modelInfoFor(sessionId: string): Promise<{
        readonly api: Api;
        readonly provider: string;
        readonly modelId: string;
    }> {
        const session = this.#sessions.get(sessionId);
        const settings = this.#settings.get();
        let spec = parseModelSpec(session.modelSpec);

        if (spec === null && settings.defaultModel !== null) {
            spec = {
                provider: settings.defaultModel.provider,
                modelId: settings.defaultModel.modelId,
            };
        }

        const model =
            spec === null ? undefined : this.#modelRuntime.getModel(spec.provider, spec.modelId);

        return {
            api: model?.api ?? ("openai-completions" as Api),
            provider: model?.provider ?? spec?.provider ?? "unknown",
            modelId: model?.id ?? spec?.modelId ?? "unknown",
        };
    }

    #loadMappings(): void {
        const rows = this.#db
            .prepare("SELECT session_id, conversation_id FROM session_conversations")
            .all() as Array<{ session_id: string; conversation_id: number }>;

        for (const row of rows) {
            const conversationId = row.conversation_id as ConversationId;

            this.#sessionConversations.set(row.session_id, conversationId);
            this.#conversationSessions.set(conversationId, row.session_id);
        }
    }
}
