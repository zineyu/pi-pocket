import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
    InboxDoc,
    type Conversation,
    type InboxItem,
    type SubmissionId,
} from "@earendil-works/pi-durable";
import {
    AppError,
    type ForkSession,
    type InterruptPrompt,
    type Message,
    type MessageBlock,
    type MessageRole,
    type QueueItem,
    type QueueMode,
    type Session,
    type SubmitPrompt,
    type SubmitPromptResult,
    type StopResult,
    type UpdateQueueItem,
    type Usage,
} from "@pi-pocket/shared";
import type { WsHub } from "../http/ws.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { AttachmentService } from "./attachments.ts";
import { POCKET_INPUT_ENTRY_KIND, parsePocketInputData } from "./input-entry.ts";
import type { PiBridge } from "./pi-bridge.ts";
import type { PiRuntime } from "./pi-runtime.ts";

export interface TurnQueueDeps {
    readonly ws: WsHub;
    readonly sessions: SessionsService;
    readonly attachments: AttachmentService;
    readonly runtime: PiRuntime;
    readonly bridge: PiBridge;
}

function contentText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    return content
        .filter(
            (block): block is { type: "text"; text: string } =>
                typeof block === "object" &&
                block !== null &&
                (block as { type?: unknown }).type === "text" &&
                typeof (block as { text?: unknown }).text === "string",
        )
        .map((block) => block.text)
        .join("\n");
}

function replaceContentText(content: unknown, text: string): unknown {
    if (typeof content === "string") {
        return text;
    }

    if (!Array.isArray(content)) {
        return [{ type: "text", text }];
    }

    let replaced = false;
    const next = content.map((block) => {
        if (
            !replaced &&
            typeof block === "object" &&
            block !== null &&
            (block as { type?: unknown }).type === "text"
        ) {
            replaced = true;

            return { ...(block as Record<string, unknown>), text };
        }

        return block;
    });

    return replaced ? next : [{ type: "text", text }, ...next];
}

function itemToQueueItem(sessionId: string, item: InboxItem): QueueItem {
    if (item.mode === "write") {
        throw new AppError("invalid", "Write submissions are not queue items");
    }

    const data = parsePocketInputData(item.entry?.data);
    const fallbackMode: QueueMode = item.mode === "steer" ? "steer" : "followUp";

    return {
        id: item.id as unknown as number,
        sessionId,
        requestId: data?.requestId ?? "",
        text: contentText(item.content),
        mode: data?.mode ?? fallbackMode,
        attachments: data === undefined ? [] : [...data.attachments],
        createdAt: data?.createdAt ?? Date.now(),
    };
}

/** Pi-durable inbox-backed per-session prompt queue with edit, reorder, withdraw, stop, and interrupt. */
export class TurnQueue {
    readonly #deps: TurnQueueDeps;

    constructor(deps: TurnQueueDeps) {
        this.#deps = deps;
        this.#deps.bridge.setQueueListener(async (sessionId) => {
            const queue = await this.list(sessionId);

            this.#deps.ws.broadcastEvent({
                type: "queue.updated",
                sessionId,
                queue,
            });
        });
    }

    async submit(sessionId: string, input: SubmitPrompt): Promise<SubmitPromptResult> {
        const session = this.#deps.sessions.get(sessionId);
        const conversation = await this.#conversation(sessionId);

        await this.#deps.runtime.configureSession(conversation, session);

        const prepared = await this.#deps.attachments.prepareForModel(sessionId, input.attachments);
        const promptText =
            prepared.notes.length === 0
                ? input.text
                : `${input.text}\n${prepared.notes.join("\n")}`;
        const content: (TextContent | ImageContent)[] = [
            { type: "text", text: promptText },
            ...prepared.images,
        ];
        const submission = await conversation.submit(
            {
                type: "input",
                content,
                requestId: input.requestId,
                whenBusy: "followUp",
                onAbort: "keep",
                entry: {
                    kind: POCKET_INPUT_ENTRY_KIND,
                    data: {
                        requestId: input.requestId,
                        mode: input.mode ?? "followUp",
                        attachments: [...input.attachments],
                        createdAt: Date.now(),
                    },
                },
            },
            BACKGROUND_CONTEXT,
        );
        const record = await submission.status(BACKGROUND_CONTEXT);
        const queued = record.status === "queued";

        return {
            requestId: input.requestId,
            queued,
            queueId: queued ? (submission.id as unknown as number) : null,
        };
    }

    async interrupt(sessionId: string, input: InterruptPrompt): Promise<SubmitPromptResult> {
        const conversation = await this.#conversation(sessionId);
        const session = this.#deps.sessions.get(sessionId);

        await this.#deps.runtime.configureSession(conversation, session);

        if (!this.#deps.bridge.isRunning(sessionId)) {
            await this.submit(sessionId, { ...input, mode: "followUp" });

            return { requestId: input.requestId, queued: false, queueId: null };
        }

        const prepared = await this.#deps.attachments.prepareForModel(sessionId, input.attachments);
        const promptText =
            prepared.notes.length === 0
                ? input.text
                : `${input.text}\n${prepared.notes.join("\n")}`;
        const content: (TextContent | ImageContent)[] = [
            { type: "text", text: promptText },
            ...prepared.images,
        ];
        const submission = await conversation.submit(
            {
                type: "input",
                content,
                requestId: input.requestId,
                whenBusy: "followUp",
                onAbort: "keep",
                entry: {
                    kind: POCKET_INPUT_ENTRY_KIND,
                    data: {
                        requestId: input.requestId,
                        mode: "interrupt",
                        attachments: [...input.attachments],
                        createdAt: Date.now(),
                    },
                },
            },
            BACKGROUND_CONTEXT,
        );

        await conversation.abort(BACKGROUND_CONTEXT);
        await conversation.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, conversation.id);
            const index = inbox.items.findIndex((item) => item.id === submission.id);

            if (index < 0) {
                return;
            }

            const [item] = inbox.items.splice(index, 1);

            if (item !== undefined) {
                inbox.items.splice(0, 0, item);
            }
        }, BACKGROUND_CONTEXT);
        await conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);

        return { requestId: input.requestId, queued: false, queueId: null };
    }

    async stop(sessionId: string): Promise<StopResult> {
        this.#deps.sessions.get(sessionId);
        const conversation = await this.#conversation(sessionId);
        const wasRunning = this.#deps.bridge.isRunning(sessionId);

        if (!wasRunning) {
            const inbox = await this.#inbox(sessionId);

            if (this.#hasInput(inbox)) {
                await conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);

                return { stopped: false };
            }

            return { stopped: false };
        }

        await conversation.abort(BACKGROUND_CONTEXT);

        const inbox = await this.#inbox(sessionId);

        if (this.#hasInput(inbox)) {
            await conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
        }

        return { stopped: true };
    }

    async withdraw(sessionId: string, queueId: number): Promise<void> {
        this.#deps.sessions.get(sessionId);
        const conversation = await this.#conversation(sessionId);
        const inbox = await this.#inbox(sessionId);

        if (!inbox.items.some((item) => item.mode !== "write" && item.id === queueId)) {
            throw new AppError("not_found", `Queue item ${queueId} not found`);
        }

        const submission = await this.#deps.runtime.harness.submission(
            queueId as SubmissionId,
            BACKGROUND_CONTEXT,
        );

        if (submission === undefined) {
            throw new AppError("not_found", `Queue item ${queueId} not found`);
        }

        await submission.abort(BACKGROUND_CONTEXT);
        void conversation;
    }

    async update(sessionId: string, queueId: number, input: UpdateQueueItem): Promise<QueueItem> {
        this.#deps.sessions.get(sessionId);
        const conversation = await this.#conversation(sessionId);
        let updated: QueueItem | undefined;

        await conversation.commit(async (tx) => {
            const inbox = await tx.doc(InboxDoc, conversation.id);
            const item = inbox.items.find((entry) => entry.id === queueId);

            if (item === undefined || item.mode === "write") {
                throw new AppError("not_found", `Queue item ${queueId} not found`);
            }

            const next = replaceContentText(item.content, input.text);

            (item as unknown as { content: unknown }).content = next;
            updated = itemToQueueItem(sessionId, item as unknown as InboxItem);
        }, BACKGROUND_CONTEXT);

        if (updated === undefined) {
            throw new AppError("internal", "Queue item could not be updated");
        }

        return updated;
    }

    async reorder(sessionId: string, ids: readonly number[]): Promise<QueueItem[]> {
        this.#deps.sessions.get(sessionId);
        const conversation = await this.#conversation(sessionId);
        const inbox = await this.#inbox(sessionId);
        const inputs = inbox.items.filter((item) => item.mode !== "write");
        const existing = new Set(inputs.map((item) => item.id as unknown as number));
        const unique = new Set(ids);

        if (
            ids.length !== inputs.length ||
            unique.size !== ids.length ||
            ids.some((id) => !existing.has(id))
        ) {
            throw new AppError(
                "invalid",
                "Queue order must include every queued item exactly once",
            );
        }

        await conversation.commit(async (tx) => {
            const doc = await tx.doc(InboxDoc, conversation.id);
            const byId = new Map<number, InboxItem>();

            for (const item of doc.items) {
                if (item.mode !== "write") {
                    byId.set(item.id as unknown as number, item as unknown as InboxItem);
                }
            }

            let position = 0;

            for (let index = 0; index < doc.items.length; index += 1) {
                const item = doc.items[index];

                if (item === undefined || item.mode === "write") {
                    continue;
                }

                const replacement = byId.get(ids[position]!);

                position += 1;

                if (replacement !== undefined) {
                    doc.items[index] = replacement as typeof item;
                }
            }
        }, BACKGROUND_CONTEXT);

        return this.list(sessionId);
    }

    async list(sessionId: string): Promise<QueueItem[]> {
        this.#deps.sessions.get(sessionId);
        const inbox = await this.#inbox(sessionId);

        return inbox.items
            .filter((item) => item.mode !== "write")
            .map((item) => itemToQueueItem(sessionId, item));
    }

    isBusy(sessionId: string): boolean {
        this.#deps.sessions.get(sessionId);

        return this.#deps.bridge.isRunning(sessionId);
    }

    appendMessage(
        sessionId: string,
        role: MessageRole,
        content: readonly MessageBlock[],
        options: { parentId?: number | null; usage?: Usage | null; createdAt?: number } = {},
    ): Promise<Message> {
        return this.#deps.bridge.appendMessage(sessionId, role, content, options);
    }

    forkSession(sourceId: string, input: ForkSession): Promise<Session> {
        return this.#deps.bridge.forkSession(sourceId, input);
    }

    async #conversation(sessionId: string): Promise<Conversation> {
        await this.#deps.bridge.ensureAttached(sessionId);

        return this.#deps.runtime.ensureConversation(sessionId);
    }

    async #inbox(sessionId: string): Promise<{ items: InboxItem[] }> {
        const conversationId = this.#deps.runtime.conversationIdForSession(sessionId);

        if (conversationId === undefined) {
            return { items: [] };
        }

        const state = await this.#deps.runtime.harness.snapshot(
            InboxDoc,
            conversationId as never,
            BACKGROUND_CONTEXT,
        );

        return { items: state === undefined ? [] : ([...state.items] as unknown as InboxItem[]) };
    }

    #hasInput(inbox: { items: InboxItem[] }): boolean {
        return inbox.items.some((item) => item.mode !== "write");
    }
}
