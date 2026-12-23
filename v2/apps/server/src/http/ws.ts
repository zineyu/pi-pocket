import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { ClientMessageSchema, type PersistedEventType, type ServerEvent } from "@pi-pocket/shared";

interface EventRow {
    seq: number;
    type: PersistedEventType;
    payload_json: string;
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
    readonly #sockets = new Set<WebSocket>();
    #server: UpgradeServer | null = null;

    constructor(db: DatabaseSync) {
        this.#db = db;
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
    }

    latestSeq(): number {
        const row = this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM events").get() as {
            seq: number;
        };

        return row.seq;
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
        const event = {
            seq: Number(result.lastInsertRowid),
            type,
            ...payload,
        } as ServerEvent;
        const encoded = JSON.stringify(event);

        for (const ws of this.#sockets) {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(encoded);
            }
        }

        return event;
    }

    #handleConnection(ws: WebSocket, sinceSeq: number): void {
        this.#sockets.add(ws);

        const hello: ServerEvent = {
            seq: this.latestSeq(),
            type: "hello",
            latestSeq: this.latestSeq(),
        };

        ws.send(JSON.stringify(hello));

        if (sinceSeq > 0) {
            for (const event of this.eventsSince(sinceSeq)) {
                ws.send(JSON.stringify(event));
            }
        }

        ws.on("message", (raw) => {
            try {
                const parsed = ClientMessageSchema.safeParse(JSON.parse(String(raw)));

                if (!parsed.success) {
                    return;
                }

                if (parsed.data.type === "sync") {
                    for (const event of this.eventsSince(parsed.data.sinceSeq)) {
                        ws.send(JSON.stringify(event));
                    }
                }
            } catch {
                // Ignore malformed client frames.
            }
        });

        ws.on("close", () => {
            this.#sockets.delete(ws);
        });
    }

    close(): void {
        this.#server?.off("upgrade", this.#onUpgrade);
        this.#server = null;

        for (const ws of this.#sockets) {
            ws.close();
        }

        this.#sockets.clear();
        this.#wss.close();
    }
}
