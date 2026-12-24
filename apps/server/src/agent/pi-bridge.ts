import type { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    AssistantEntry,
    type ConversationView,
    type Cursor,
    type EntryId,
    type EntryRecord,
    type LiveState,
} from "@earendil-works/pi-durable";
import type { RunStatus, ServerEvent } from "@pi-pocket/shared";
import type { WsHub } from "../http/ws.ts";
import type { SessionsService } from "../services/sessions.ts";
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
    readonly assistantMessageIds: number[];
    lastAssistantMessageId?: number;
}

interface PartialState {
    text: string;
    thinking: string;
    toolCalls: Map<number, string>;
}

type LiveEvent =
    | Omit<Extract<ServerEvent, { type: "run.started" }>, "seq">
    | Omit<Extract<ServerEvent, { type: "run.delta" }>, "seq">
    | Omit<Extract<ServerEvent, { type: "run.finished" }>, "seq">;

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
    readonly #lastProjected = new Map<string, number>();
    readonly #livePrev = new Map<string, LiveState | undefined>();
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
                updatedAt: this.#activity.get(sessionId) ?? Date.now(),
                runId: active.runId,
                requestId: active.requestId,
                startedAt: this.#activity.get(sessionId) ?? Date.now(),
            });
        }

        return result;
    }

    setFinishedListener(listener: TurnFinishedListener | null): void {
        this.#listener = listener;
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

        await this.#runtime.harness.observeConversation(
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

            if (
                entry.kind === "pocket.input" &&
                typeof entry.data === "object" &&
                entry.data !== null &&
                "requestId" in entry.data &&
                typeof (entry.data as { requestId?: unknown }).requestId === "string"
            ) {
                this.#lastRequestId.set(sessionId, (entry.data as { requestId: string }).requestId);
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

            active = {
                runId: String(nextRun.taskId),
                requestId,
                taskId: nextRun.taskId,
                inputKey: nextInputKey ?? "[]",
                assistantMessageIds: [],
            };
            this.#active.set(sessionId, active);
            this.#partial.delete(sessionId);
            this.#activity.set(sessionId, Date.now());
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

        this.#livePrev.set(sessionId, live);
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
        this.#ws.broadcast({
            seq: this.#ws.latestSeq(),
            ...event,
        } as ServerEvent);
    }
}
