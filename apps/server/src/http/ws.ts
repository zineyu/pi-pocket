import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
    ClientMessageSchema,
    encodeBinaryFrame,
    subscriptionKey,
    type EphemeralEventPayload,
    type PersistedEventType,
    type ServerEvent,
} from "@pi-pocket/shared";
import { withSavepoint } from "../db/index.ts";

const DEFAULT_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_EVENT_ROWS = 10_000;
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_HEARTBEAT_MS = 25_000;
const DEFAULT_MAX_MISSED_PONGS = 2;
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const RESYNC_CHECK_MS = 25;

export interface WsHubOptions {
    eventRetentionMs?: number;
    maxEventRows?: number;
    pruneIntervalMs?: number;
    heartbeatMs?: number;
    maxMissedPongs?: number;
    maxBufferedBytes?: number;
    onPrune?: () => void;
}

export interface WsClientInfo {
    readonly id: string;
    readonly subscriptions: ReadonlySet<string>;
}

export type WsClientFilter = (client: WsClientInfo) => boolean;

interface EventRow {
    seq: number;
    type: PersistedEventType;
    payload_json: string;
}

interface ClientState {
    readonly id: string;
    readonly ws: WebSocket;
    readonly subscriptions: Set<string>;
    missedPongs: number;
    resyncPending: boolean;
    resyncTimer: NodeJS.Timeout | null;
}

interface UpgradeServer {
    on(
        event: "upgrade",
        listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
    ): unknown;
    off(
        event: "upgrade",
        listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
    ): unknown;
}

/**
 * Single WebSocket hub backed by the SQLite `events` table for monotonic `seq` ordering
 * and deterministic reconnect catch-up (`?sinceSeq=N`).
 */
export class WsHub {
    readonly #db: DatabaseSync;
    readonly #wss = new WebSocketServer({ noServer: true });
    readonly #clients = new Map<WebSocket, ClientState>();
    readonly #eventRetentionMs: number;
    readonly #maxEventRows: number;
    readonly #pruneIntervalMs: number;
    readonly #heartbeatMs: number;
    readonly #maxMissedPongs: number;
    readonly #maxBufferedBytes: number;
    readonly #onPrune: (() => void) | undefined;
    #latestSeq: number;
    #server: UpgradeServer | null = null;
    #heartbeatTimer: NodeJS.Timeout | null = null;
    #pruneTimer: NodeJS.Timeout | null = null;

    constructor(db: DatabaseSync, options: WsHubOptions = {}) {
        this.#db = db;
        this.#eventRetentionMs = options.eventRetentionMs ?? DEFAULT_EVENT_RETENTION_MS;
        this.#maxEventRows = Math.max(1, options.maxEventRows ?? DEFAULT_MAX_EVENT_ROWS);
        this.#pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
        this.#heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
        this.#maxMissedPongs = Math.max(1, options.maxMissedPongs ?? DEFAULT_MAX_MISSED_PONGS);
        this.#maxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
        this.#onPrune = options.onPrune;
        this.#latestSeq = this.#readLatestSeq();
    }

    readonly #onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");

        if (url.pathname !== "/ws") {
            return;
        }

        const rawSince = url.searchParams.get("sinceSeq");
        const parsedSince = rawSince === null ? 0 : Number(rawSince);
        const sinceSeq = Number.isInteger(parsedSince) && parsedSince >= 0 ? parsedSince : 0;

        this.#wss.handleUpgrade(req, socket, head, (ws) => {
            this.#handleConnection(ws, sinceSeq);
        });
    };

    attach(server: UpgradeServer): void {
        this.#server = server;
        server.on("upgrade", this.#onUpgrade);
        this.#heartbeatTimer = setInterval(() => this.#heartbeat(), this.#heartbeatMs);
        this.#heartbeatTimer.unref();
        this.#pruneTimer = setInterval(() => {
            this.pruneEvents();
            this.#onPrune?.();
        }, this.#pruneIntervalMs);
        this.#pruneTimer.unref();
    }

    #readLatestSeq(): number {
        const row = this.#db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'")
            .get() as { seq: number } | undefined;

        if (row) {
            return row.seq;
        }

        const fallback = this.#db
            .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events")
            .get() as { seq: number };

        return fallback.seq;
    }

    latestSeq(): number {
        return this.#latestSeq;
    }

    minRetainedSeq(): number {
        const row = this.#db.prepare("SELECT MIN(seq) AS minSeq FROM events").get() as {
            minSeq: number | null;
        };

        if (row.minSeq !== null) {
            return row.minSeq;
        }

        return this.latestSeq() + 1;
    }

    /** Remove event rows older than the retention window or beyond the retained row cap. */
    pruneEvents(now = Date.now()): number {
        const cutoff = now - this.#eventRetentionMs;

        return withSavepoint(this.#db, () => {
            let removed = 0;
            const aged = this.#db
                .prepare("DELETE FROM events WHERE created_at < ?")
                .run(cutoff) as { changes: number | bigint };

            removed += Number(aged.changes);

            const boundary = this.#db
                .prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?")
                .get(this.#maxEventRows - 1) as { seq: number } | undefined;

            if (boundary) {
                const overflow = this.#db
                    .prepare("DELETE FROM events WHERE seq < ?")
                    .run(boundary.seq) as { changes: number | bigint };

                removed += Number(overflow.changes);
            }

            return removed;
        });
    }

    eventsSince(sinceSeq: number): ServerEvent[] {
        const rows = this.#db
            .prepare("SELECT seq, type, payload_json FROM events WHERE seq > ? ORDER BY seq ASC")
            .all(sinceSeq) as unknown as EventRow[];

        return rows.map((row) => ({
            seq: row.seq,
            type: row.type,
            ...(JSON.parse(row.payload_json) as Record<string, unknown>),
        })) as ServerEvent[];
    }

    emit(type: PersistedEventType, payload: Record<string, unknown>): ServerEvent {
        const result = this.#db
            .prepare("INSERT INTO events (type, payload_json, created_at) VALUES (?, ?, ?)")
            .run(type, JSON.stringify(payload), Date.now());
        const seq = Number(result.lastInsertRowid);

        this.#latestSeq = seq;
        const event = {
            seq,
            type,
            ...payload,
        } as ServerEvent;

        for (const state of this.#clients.values()) {
            this.#sendJson(state, event);
        }

        return event;
    }

    /** Broadcast a typed non-persisted event, stamping the latest persisted `seq` internally. */
    broadcastEvent(event: EphemeralEventPayload): void {
        this.broadcast({
            seq: this.#latestSeq,
            ...event,
        } as ServerEvent);
    }

    /** Broadcast a non-persisted event to all connected clients. */
    broadcast(event: ServerEvent): void {
        for (const state of this.#clients.values()) {
            this.#sendJson(state, event);
        }
    }

    /** Broadcast a framed binary message, dropping it for clients that are behind on reads. */
    broadcastBinary(
        channelId: number,
        streamId: number,
        payload: Uint8Array,
        filter?: WsClientFilter,
    ): number {
        const frame = encodeBinaryFrame(channelId, streamId, payload);
        let sent = 0;

        for (const state of this.#clients.values()) {
            if (state.ws.readyState !== WebSocket.OPEN) {
                continue;
            }

            if (filter && !filter({ id: state.id, subscriptions: state.subscriptions })) {
                continue;
            }

            if (state.ws.bufferedAmount >= this.#maxBufferedBytes) {
                this.#requestResync(state);

                continue;
            }

            state.ws.send(frame);
            sent += 1;
        }

        return sent;
    }

    #handleConnection(ws: WebSocket, sinceSeq: number): void {
        const state: ClientState = {
            id: randomUUID(),
            ws,
            subscriptions: new Set(),
            missedPongs: 0,
            resyncPending: false,
            resyncTimer: null,
        };

        this.#clients.set(ws, state);

        const latest = this.latestSeq();
        const hello: ServerEvent = { seq: latest, type: "hello", latestSeq: latest };

        ws.send(JSON.stringify(hello));

        if (sinceSeq > 0) {
            if (this.#isPruned(sinceSeq)) {
                this.#sendResync(state);
            } else {
                for (const event of this.eventsSince(sinceSeq)) {
                    ws.send(JSON.stringify(event));
                }
            }
        }

        ws.on("message", (raw) => this.#onMessage(state, raw));
        ws.on("close", () => this.#removeClient(state));
        ws.on("error", () => {
            // The close event removes the client state.
        });
    }

    #onMessage(state: ClientState, raw: RawData): void {
        let json: unknown;

        try {
            json = JSON.parse(String(raw));
        } catch {
            return;
        }

        const parsed = ClientMessageSchema.safeParse(json);

        if (!parsed.success) {
            return;
        }

        const message = parsed.data;

        if (message.type === "pong") {
            state.missedPongs = 0;

            return;
        }

        if (message.type === "ping") {
            this.#sendJson(state, { seq: this.latestSeq(), type: "pong" });

            return;
        }

        if (message.type === "subscribe") {
            state.subscriptions.add(subscriptionKey(message.target));

            return;
        }

        if (message.type === "unsubscribe") {
            state.subscriptions.delete(subscriptionKey(message.target));

            return;
        }

        if (this.#isPruned(message.sinceSeq)) {
            this.#sendResync(state);

            return;
        }

        for (const event of this.eventsSince(message.sinceSeq)) {
            this.#sendJson(state, event);
        }
    }

    #isPruned(sinceSeq: number): boolean {
        return sinceSeq + 1 < this.minRetainedSeq();
    }

    #sendJson(state: ClientState, event: ServerEvent): boolean {
        if (state.ws.readyState !== WebSocket.OPEN) {
            return false;
        }

        if (state.ws.bufferedAmount >= this.#maxBufferedBytes) {
            this.#requestResync(state);

            return false;
        }

        state.ws.send(JSON.stringify(event));

        return true;
    }

    #sendResync(state: ClientState): void {
        if (state.ws.readyState !== WebSocket.OPEN) {
            return;
        }

        const latest = this.latestSeq();
        const event: ServerEvent = {
            seq: latest,
            type: "resync_required",
            minRetainedSeq: this.minRetainedSeq(),
            latestSeq: latest,
        };

        state.resyncPending = false;
        state.ws.send(JSON.stringify(event));
    }

    #requestResync(state: ClientState): void {
        state.resyncPending = true;

        if (state.resyncTimer !== null) {
            return;
        }

        const check = () => {
            state.resyncTimer = null;

            if (!this.#clients.has(state.ws) || state.ws.readyState !== WebSocket.OPEN) {
                return;
            }

            if (state.ws.bufferedAmount > this.#maxBufferedBytes / 2) {
                state.resyncTimer = setTimeout(check, RESYNC_CHECK_MS);
                state.resyncTimer.unref();

                return;
            }

            if (state.resyncPending) {
                this.#sendResync(state);
            }
        };

        state.resyncTimer = setTimeout(check, RESYNC_CHECK_MS);
        state.resyncTimer.unref();
    }

    #heartbeat(): void {
        for (const state of this.#clients.values()) {
            if (state.ws.readyState !== WebSocket.OPEN) {
                continue;
            }

            if (state.missedPongs >= this.#maxMissedPongs) {
                state.ws.terminate();

                continue;
            }

            state.missedPongs += 1;
            this.#sendJson(state, { seq: this.latestSeq(), type: "ping" });
        }
    }

    #removeClient(state: ClientState): void {
        if (state.resyncTimer !== null) {
            clearTimeout(state.resyncTimer);
            state.resyncTimer = null;
        }

        this.#clients.delete(state.ws);
    }

    close(): void {
        if (this.#heartbeatTimer !== null) {
            clearInterval(this.#heartbeatTimer);
            this.#heartbeatTimer = null;
        }

        if (this.#pruneTimer !== null) {
            clearInterval(this.#pruneTimer);
            this.#pruneTimer = null;
        }

        this.#server?.off("upgrade", this.#onUpgrade);
        this.#server = null;

        for (const state of this.#clients.values()) {
            if (state.resyncTimer !== null) {
                clearTimeout(state.resyncTimer);
            }

            state.ws.close();
        }

        this.#clients.clear();
        this.#wss.close();
    }
}
