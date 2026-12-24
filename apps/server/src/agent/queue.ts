import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    type InterruptPrompt,
    type QueueItem,
    type QueueMode,
    type SubmitPrompt,
    type SubmitPromptResult,
    type StopResult,
    type UpdateQueueItem,
} from "@pi-pocket/shared";
import type { IdempotencyStore } from "../services/idempotency.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { WsHub } from "../http/ws.ts";
import type { AgentTurnRunner } from "./runner.ts";
import { listQueue, rowToQueueItem } from "./messages.ts";

const SUBMIT_TTL_MS = 24 * 60 * 60 * 1000;

interface QueueRow {
    id: number;
    session_id: string;
    request_id: string;
    text: string;
    mode: QueueMode;
    attachments_json: string;
    created_at: number;
    position: number;
}

export interface TurnQueueDeps {
    readonly db: DatabaseSync;
    readonly ws: WsHub;
    readonly idempotency: IdempotencyStore;
    readonly sessions: SessionsService;
    readonly runner: AgentTurnRunner;
}

interface PromptInput {
    readonly requestId: string;
    readonly text: string;
    readonly attachments: readonly string[];
    readonly mode?: QueueMode;
}

/** FIFO per-session turn queue with steer/follow-up submission, stop, and interrupt. */
export class TurnQueue {
    readonly #deps: TurnQueueDeps;
    readonly #active = new Map<string, { runId: string; stop: () => Promise<void> }>();

    constructor(deps: TurnQueueDeps) {
        this.#deps = deps;
    }

    async submit(sessionId: string, input: SubmitPrompt): Promise<SubmitPromptResult> {
        this.#deps.sessions.get(sessionId);

        return this.#deps.idempotency.runOnce(
            "agent.submit",
            `${sessionId}:${input.requestId}`,
            SUBMIT_TTL_MS,
            async () => {
                const active = this.#active.get(sessionId);
                const waiting = listQueue(this.#deps.db, sessionId);

                if (active === undefined && waiting.length === 0) {
                    this.#start(sessionId, input);

                    return { requestId: input.requestId, queued: false, queueId: null };
                }

                const item = this.#enqueue(sessionId, input);

                this.#emitQueue(sessionId);

                if (this.#active.get(sessionId) === undefined) {
                    await this.#drain(sessionId);
                }

                return { requestId: input.requestId, queued: true, queueId: item.id };
            },
        );
    }

    async interrupt(sessionId: string, input: InterruptPrompt): Promise<SubmitPromptResult> {
        this.#deps.sessions.get(sessionId);

        return this.#deps.idempotency.runOnce(
            "agent.submit",
            `${sessionId}:${input.requestId}`,
            SUBMIT_TTL_MS,
            async () => {
                const current = this.#active.get(sessionId);

                if (current !== undefined) {
                    this.#active.delete(sessionId);
                    await current.stop();
                }

                this.#start(sessionId, input);

                return { requestId: input.requestId, queued: false, queueId: null };
            },
        );
    }

    async stop(sessionId: string): Promise<StopResult> {
        this.#deps.sessions.get(sessionId);
        const current = this.#active.get(sessionId);

        if (current === undefined) {
            await this.#drain(sessionId);

            return { stopped: false };
        }

        this.#active.delete(sessionId);
        await current.stop();
        await this.#drain(sessionId);

        return { stopped: true };
    }

    withdraw(sessionId: string, queueId: number): void {
        this.#deps.sessions.get(sessionId);

        const result = this.#deps.db
            .prepare("DELETE FROM session_queue WHERE id = ? AND session_id = ?")
            .run(queueId, sessionId) as { changes: number | bigint };

        if (Number(result.changes) === 0) {
            throw new AppError("not_found", `Queue item ${queueId} not found`);
        }

        this.#emitQueue(sessionId);
    }

    update(sessionId: string, queueId: number, input: UpdateQueueItem): QueueItem {
        this.#deps.sessions.get(sessionId);
        const existing = this.#deps.db
            .prepare("SELECT id FROM session_queue WHERE id = ? AND session_id = ?")
            .get(queueId, sessionId) as { id: number } | undefined;

        if (!existing) {
            throw new AppError("not_found", `Queue item ${queueId} not found`);
        }

        this.#deps.db
            .prepare("UPDATE session_queue SET text = ? WHERE id = ?")
            .run(input.text, queueId);
        this.#emitQueue(sessionId);

        const row = this.#deps.db
            .prepare("SELECT * FROM session_queue WHERE id = ?")
            .get(queueId) as unknown as QueueRow;

        return { ...rowToQueueItem(row) };
    }

    reorder(sessionId: string, ids: readonly number[]): QueueItem[] {
        this.#deps.sessions.get(sessionId);
        const rows = this.#deps.db
            .prepare(
                "SELECT id FROM session_queue WHERE session_id = ? ORDER BY position ASC, id ASC",
            )
            .all(sessionId) as Array<{ id: number }>;
        const existing = new Set(rows.map((row) => row.id));
        const unique = new Set(ids);

        if (
            ids.length !== rows.length ||
            unique.size !== ids.length ||
            ids.some((id) => !existing.has(id))
        ) {
            throw new AppError(
                "invalid",
                "Queue order must include every queued item exactly once",
            );
        }

        const statement = this.#deps.db.prepare(
            "UPDATE session_queue SET position = ? WHERE id = ? AND session_id = ?",
        );

        this.#deps.db.exec("BEGIN IMMEDIATE;");

        try {
            ids.forEach((id, index) => {
                statement.run(index, id, sessionId);
            });
            this.#deps.db.exec("COMMIT;");
        } catch (error) {
            this.#deps.db.exec("ROLLBACK;");

            throw error;
        }

        this.#emitQueue(sessionId);

        return this.list(sessionId);
    }

    list(sessionId: string): QueueItem[] {
        this.#deps.sessions.get(sessionId);

        return listQueue(this.#deps.db, sessionId).map((row) => ({ ...row }));
    }

    isBusy(sessionId: string): boolean {
        this.#deps.sessions.get(sessionId);

        if (this.#active.has(sessionId)) {
            return true;
        }

        return (
            this.#deps.db
                .prepare("SELECT 1 AS present FROM session_queue WHERE session_id = ? LIMIT 1")
                .get(sessionId) !== undefined
        );
    }

    #start(sessionId: string, input: PromptInput): void {
        const handle = this.#deps.runner.startTurn(sessionId, {
            requestId: input.requestId,
            text: input.text,
            attachments: [...input.attachments],
        });

        this.#active.set(sessionId, { runId: handle.runId, stop: handle.stop });
        void handle.done.then(() => {
            const current = this.#active.get(sessionId);

            if (current?.runId !== handle.runId) {
                return;
            }

            this.#active.delete(sessionId);
            void this.#drain(sessionId);
        });
    }

    #enqueue(sessionId: string, input: PromptInput): QueueItem {
        const now = Date.now();

        this.#deps.db
            .prepare(
                `INSERT INTO session_queue
                    (session_id, request_id, text, mode, attachments_json, created_at, position)
                 VALUES (?, ?, ?, ?, ?, ?, COALESCE((SELECT MAX(position) + 1 FROM session_queue WHERE session_id = ?), 0))
                 ON CONFLICT(session_id, request_id) DO NOTHING`,
            )
            .run(
                sessionId,
                input.requestId,
                input.text,
                input.mode ?? "followUp",
                JSON.stringify(input.attachments),
                now,
                sessionId,
            );

        const row = this.#deps.db
            .prepare("SELECT * FROM session_queue WHERE session_id = ? AND request_id = ?")
            .get(sessionId, input.requestId) as QueueRow | undefined;

        if (!row) {
            throw new AppError("internal", "Queue item could not be created");
        }

        return { ...rowToQueueItem(row) };
    }

    #shift(sessionId: string): QueueItem | null {
        const row = this.#deps.db
            .prepare(
                "SELECT * FROM session_queue WHERE session_id = ? ORDER BY position ASC, id ASC LIMIT 1",
            )
            .get(sessionId) as QueueRow | undefined;

        if (!row) {
            return null;
        }

        this.#deps.db.prepare("DELETE FROM session_queue WHERE id = ?").run(row.id);

        return { ...rowToQueueItem(row) };
    }

    async #drain(sessionId: string): Promise<void> {
        if (this.#active.has(sessionId)) {
            return;
        }

        const next = this.#shift(sessionId);

        if (next === null) {
            return;
        }

        this.#emitQueue(sessionId);
        this.#start(sessionId, next);
    }

    #emitQueue(sessionId: string): void {
        this.#deps.ws.broadcast({
            seq: this.#deps.ws.latestSeq(),
            type: "queue.updated",
            sessionId,
            queue: listQueue(this.#deps.db, sessionId).map((row) => ({ ...row })),
        });
    }
}
