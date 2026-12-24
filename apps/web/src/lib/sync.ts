import type { QueryClient } from "@tanstack/solid-query";
import type { ServerEvent } from "@pi-pocket/shared";
import { createWsClient } from "./ws";

export interface SyncClientOptions {
    readonly queryClient: Pick<QueryClient, "invalidateQueries">;
    readonly onEvent: (event: ServerEvent) => void;
    readonly initialSeq?: number;
}

/** WebSocket sync client that refreshes bootstrap state when event history needs a resync. */
export function createSyncClient(options: SyncClientOptions) {
    return createWsClient({
        initialSeq: options.initialSeq,
        onEvent: options.onEvent,
        onResync() {
            void options.queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
            void options.queryClient.invalidateQueries({ queryKey: ["messages"] });
        },
    });
}
