import { createSignal, onCleanup } from "solid-js";
import { type ServerEvent, ServerEventSchema } from "@pi-pocket/shared";

export type WsStatus = "connecting" | "open" | "closed";

export function createWsClient(options: {
    initialSeq?: number;
    onEvent: (event: ServerEvent) => void;
}) {
    const [status, setStatus] = createSignal<WsStatus>("connecting");
    const [lastSeq, setLastSeq] = createSignal(options.initialSeq ?? 0);

    let disposed = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;

    const connect = () => {
        if (disposed) {
            return;
        }

        setStatus("connecting");
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const url = `${proto}//${location.host}/ws?sinceSeq=${lastSeq()}`;
        const ws = new WebSocket(url);

        socket = ws;

        ws.addEventListener("open", () => {
            attempt = 0;
            setStatus("open");
        });

        ws.addEventListener("message", (event) => {
            try {
                const parsed = ServerEventSchema.safeParse(JSON.parse(String(event.data)));

                if (!parsed.success) {
                    return;
                }

                if (parsed.data.seq > lastSeq()) {
                    setLastSeq(parsed.data.seq);
                }

                options.onEvent(parsed.data);
            } catch {
                // Ignore malformed event payloads.
            }
        });

        ws.addEventListener("close", () => {
            if (disposed) {
                return;
            }

            setStatus("closed");
            const delay = Math.min(10_000, 500 * 2 ** attempt);

            attempt += 1;
            retryTimer = window.setTimeout(connect, delay);
        });
    };

    connect();

    onCleanup(() => {
        disposed = true;
        window.clearTimeout(retryTimer);
        socket?.close();
    });

    return { status, lastSeq };
}
