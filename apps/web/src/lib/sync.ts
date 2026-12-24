import type { QueryClient } from "@tanstack/solid-query";
import type { ServerEvent } from "@pi-pocket/shared";
import { createWsClient } from "./ws";

export interface SyncClientOptions {
    readonly queryClient: Pick<QueryClient, "invalidateQueries">;
    readonly onEvent: (event: ServerEvent) => void;
    readonly initialSeq?: number;
}

const LIVE_QUERY_KEYS: readonly (readonly string[])[] = [
    ["approvals"],
    ["background"],
    ["running"],
    ["subagents"],
    ["surfaces"],
    ["browser"],
    ["workspace-files"],
    ["workspace-changes"],
    ["branches"],
    ["worktrees"],
    ["runtimes"],
];

function invalidateLiveQueries(queryClient: SyncClientOptions["queryClient"]): void {
    for (const queryKey of LIVE_QUERY_KEYS) {
        void queryClient.invalidateQueries({ queryKey });
    }
}

/** WebSocket sync client that refreshes bootstrap state when event history needs a resync. */
export function createSyncClient(options: SyncClientOptions) {
    return createWsClient({
        initialSeq: options.initialSeq,
        onEvent: options.onEvent,
        onReconnect() {
            invalidateLiveQueries(options.queryClient);
        },
        onResync() {
            void options.queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
            void options.queryClient.invalidateQueries({ queryKey: ["messages"] });
            invalidateLiveQueries(options.queryClient);
        },
    });
}
