import { createSignal, onCleanup } from "solid-js";
import {
    decodeBinaryFrame,
    PERSISTED_EVENT_TYPES,
    ServerEventSchema,
    type BinaryFrame,
    type ClientMessage,
    type ServerEvent,
} from "@pi-pocket/shared";

export type WsStatus = "connecting" | "open" | "closed";

const globalBinaryListeners = new Map<number, Set<(frame: BinaryFrame) => void>>();

/** Subscribe to binary frames across the active WebSocket sync client. */
export function subscribeBinary(
    channelId: number,
    listener: (frame: BinaryFrame) => void,
): () => void {
    const existing = globalBinaryListeners.get(channelId);
    const set = existing ?? new Set<(frame: BinaryFrame) => void>();

    if (!existing) {
        globalBinaryListeners.set(channelId, set);
    }

    set.add(listener);

    return () => {
        set.delete(listener);

        if (set.size === 0) {
            globalBinaryListeners.delete(channelId);
        }
    };
}

export interface WsClientOptions {
    initialSeq?: number;
    onEvent: (event: ServerEvent) => void;
    onResync?: () => void;
    onReconnect?: () => void;
    baseBackoffMs?: number;
    maxBackoffMs?: number;
}

export function createWsClient(options: WsClientOptions) {
    const [status, setStatus] = createSignal<WsStatus>("connecting");
    const [lastSeq, setLastSeq] = createSignal(options.initialSeq ?? 0);
    const binaryListeners = new Map<number, Set<(frame: BinaryFrame) => void>>();

    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;
    let connected = false;

    const send = (message: ClientMessage) => {
        if (socket?.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify(message));
        }
    };

    const handleText = (raw: string) => {
        let json: unknown;

        try {
            json = JSON.parse(raw);
        } catch {
            return;
        }

        const parsed = ServerEventSchema.safeParse(json);

        if (!parsed.success) {
            return;
        }

        const event = parsed.data;

        if (event.type === "ping") {
            send({ type: "pong" });

            return;
        }

        if (event.type === "hello" || event.type === "pong") {
            return;
        }

        if (event.type === "resync_required") {
            setLastSeq(event.latestSeq);
            options.onResync?.();

            return;
        }

        if (
            (PERSISTED_EVENT_TYPES as readonly string[]).includes(event.type) &&
            event.seq > lastSeq()
        ) {
            setLastSeq(event.seq);
        }

        options.onEvent(event);
    };

    const handleBinary = (data: ArrayBuffer) => {
        const frame = decodeBinaryFrame(new Uint8Array(data));

        if (!frame) {
            return;
        }

        const local = binaryListeners.get(frame.channelId) ?? new Set();
        const shared = globalBinaryListeners.get(frame.channelId) ?? new Set();

        for (const listener of local) {
            listener(frame);
        }

        for (const listener of shared) {
            listener(frame);
        }
    };

    const scheduleReconnect = () => {
        if (disposed) {
            return;
        }

        const base = options.baseBackoffMs ?? 500;
        const max = options.maxBackoffMs ?? 10_000;
        const delay = Math.min(max, base * 2 ** attempt) * (0.5 + Math.random() * 0.5);

        attempt += 1;
        retryTimer = window.setTimeout(connect, delay);
    };

    function connect(): void {
        if (disposed) {
            return;
        }

        if (
            socket !== null &&
            (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
        ) {
            return;
        }

        setStatus("connecting");

        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const url = `${proto}//${location.host}/ws?sinceSeq=${lastSeq()}`;
        const ws = new WebSocket(url);

        ws.binaryType = "arraybuffer";
        socket = ws;

        ws.addEventListener("open", () => {
            if (socket !== ws) {
                return;
            }

            attempt = 0;
            setStatus("open");

            if (connected) {
                options.onReconnect?.();
            }

            connected = true;
        });
        ws.addEventListener("message", (event) => {
            if (socket !== ws) {
                return;
            }

            if (typeof event.data === "string") {
                handleText(event.data);
            } else if (event.data instanceof ArrayBuffer) {
                handleBinary(event.data);
            }
        });
        ws.addEventListener("close", () => {
            if (socket !== ws) {
                return;
            }

            socket = null;

            if (disposed) {
                return;
            }

            setStatus("closed");
            scheduleReconnect();
        });
        ws.addEventListener("error", () => {
            // The close event schedules a reconnect.
        });
    }

    const onVisibilityChange = () => {
        if (disposed || document.visibilityState !== "visible" || status() === "open") {
            return;
        }

        if (retryTimer !== undefined) {
            window.clearTimeout(retryTimer);
            retryTimer = undefined;
        }

        attempt = 0;

        if (socket !== null) {
            const stale = socket;

            socket = null;
            stale.close();
        }

        connect();
    };

    const addBinaryListener = (channelId: number, listener: (frame: BinaryFrame) => void) => {
        const existing = binaryListeners.get(channelId);
        const set = existing ?? new Set<(frame: BinaryFrame) => void>();

        if (!existing) {
            binaryListeners.set(channelId, set);
        }

        set.add(listener);

        return () => {
            set.delete(listener);

            if (set.size === 0) {
                binaryListeners.delete(channelId);
            }
        };
    };

    if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
    }

    connect();

    onCleanup(() => {
        disposed = true;
        window.clearTimeout(retryTimer);

        if (typeof document !== "undefined") {
            document.removeEventListener("visibilitychange", onVisibilityChange);
        }

        socket?.close();
        socket = null;
        binaryListeners.clear();
    });

    return { status, lastSeq, send, addBinaryListener };
}
