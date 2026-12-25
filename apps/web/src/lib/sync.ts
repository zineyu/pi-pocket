import { onCleanup } from "solid-js";
import type { QueryClient } from "@tanstack/solid-query";
import type {
    Bootstrap,
    BrowserState,
    Message,
    QueueItem,
    RunDelta,
    RunningTask,
    RuntimeInstall,
    RuntimeProgress,
    ServerEvent,
    Surface,
} from "@pi-pocket/shared";
import { removeSession, upsertSession } from "./cache";
import { LIVE_QUERY_KEYS, queryKeys } from "./query-keys";
import { createWsClient } from "./ws";

const BACKGROUND_OUTPUT_REFRESH_MS = 1_000;

export interface SyncHandlers {
    readonly onSessionDeleted: (sessionId: string) => void;
    readonly onMessageAppended: (sessionId: string) => void;
    readonly onRunStarted: (sessionId: string, runId: string, requestId: string) => void;
    readonly onRunDelta: (sessionId: string, delta: RunDelta) => void;
    readonly onRunFinished: (
        sessionId: string,
        status: "completed" | "stopped" | "failed",
        error?: string,
    ) => void;
    readonly onQueueUpdated: (sessionId: string, queue: QueueItem[]) => void;
    readonly onRuntimeProgress: (runtime: RuntimeInstall, progress?: RuntimeProgress) => void;
}

export interface SyncClientOptions {
    readonly queryClient: QueryClient;
    readonly handlers: SyncHandlers;
    readonly initialSeq?: number;
}

function invalidateLiveQueries(queryClient: QueryClient): void {
    for (const queryKey of LIVE_QUERY_KEYS) {
        void queryClient.invalidateQueries({ queryKey });
    }
}

/** WebSocket sync client dispatching server events into TanStack Query cache and UI handlers. */
export function createSyncClient(options: SyncClientOptions) {
    const { queryClient, handlers } = options;
    const pendingOutputRefreshes = new Map<string, number>();

    const refreshBackgroundOutput = (sessionId: string, jobId: string) => {
        const key = `${sessionId}:${jobId}`;

        if (pendingOutputRefreshes.has(key)) {
            return;
        }

        const timer = window.setTimeout(() => {
            pendingOutputRefreshes.delete(key);
            void queryClient.invalidateQueries({
                queryKey: queryKeys.backgroundOutput(sessionId, jobId),
            });
        }, BACKGROUND_OUTPUT_REFRESH_MS);

        pendingOutputRefreshes.set(key, timer);
    };

    const dispatch = (event: ServerEvent) => {
        switch (event.type) {
            case "settings.updated":
                queryClient.setQueryData<Bootstrap>(queryKeys.bootstrap(), (previous) =>
                    previous
                        ? {
                              ...previous,
                              settings: event.settings,
                              latestSeq: event.seq,
                          }
                        : previous,
                );
                break;
            case "session.created":
            case "session.updated":
                upsertSession(queryClient, event.session, event.seq);

                if (
                    event.session.roleKind === "subagent" ||
                    event.session.roleKind === "team_member"
                ) {
                    void queryClient.invalidateQueries({ queryKey: queryKeys.subagents() });
                }
                break;
            case "session.deleted":
                removeSession(queryClient, event.id, event.seq);
                queryClient.removeQueries({ queryKey: queryKeys.messages(event.id) });
                void queryClient.invalidateQueries({ queryKey: queryKeys.subagents() });
                handlers.onSessionDeleted(event.id);
                break;
            case "message.appended": {
                const sessionId = event.message.sessionId;
                const key = queryKeys.messages(sessionId);

                if (queryClient.getQueryData<Message[]>(key) !== undefined) {
                    queryClient.setQueryData<Message[]>(key, (previous) => {
                        if (!previous) {
                            return previous;
                        }

                        if (previous.some((message) => message.id === event.message.id)) {
                            return previous;
                        }

                        return [...previous, event.message];
                    });
                }

                void queryClient.invalidateQueries({
                    queryKey: queryKeys.workspaceFiles(sessionId),
                });
                void queryClient.invalidateQueries({
                    queryKey: queryKeys.workspaceChanges(sessionId),
                });
                handlers.onMessageAppended(sessionId);
                break;
            }
            case "run.started":
                handlers.onRunStarted(event.sessionId, event.runId, event.requestId);
                void queryClient.invalidateQueries({ queryKey: queryKeys.subagents() });
                break;
            case "run.delta":
                handlers.onRunDelta(event.sessionId, event.delta);
                break;
            case "run.finished":
                handlers.onRunFinished(event.sessionId, event.status, event.error);
                void queryClient.invalidateQueries({ queryKey: queryKeys.subagents() });
                void queryClient.invalidateQueries({
                    queryKey: queryKeys.workspaceFiles(event.sessionId),
                });
                void queryClient.invalidateQueries({
                    queryKey: queryKeys.workspaceChanges(event.sessionId),
                });
                break;
            case "queue.updated":
                handlers.onQueueUpdated(event.sessionId, event.queue);
                break;
            case "running.updated":
                queryClient.setQueryData<RunningTask[]>(queryKeys.running(), event.tasks);
                break;
            case "surface.updated":
                queryClient.setQueryData<Surface[]>(
                    queryKeys.surfaces(event.surface.sessionId),
                    (previous) => {
                        if (!previous) {
                            return previous;
                        }

                        return previous.some((surface) => surface.id === event.surface.id)
                            ? previous.map((surface) =>
                                  surface.id === event.surface.id ? event.surface : surface,
                              )
                            : [event.surface, ...previous];
                    },
                );
                break;
            case "surface.removed":
                queryClient.setQueryData<Surface[]>(
                    queryKeys.surfaces(event.sessionId),
                    (previous) => previous?.filter((surface) => surface.id !== event.id),
                );
                break;
            case "browser.updated":
                queryClient.setQueryData<BrowserState>(
                    queryKeys.browser(event.state.sessionId),
                    event.state,
                );
                break;
            case "approval.created":
            case "approval.resolved":
                void queryClient.invalidateQueries({ queryKey: queryKeys.approvals() });
                break;
            case "background.updated":
                void queryClient.invalidateQueries({
                    queryKey: queryKeys.background(event.job.sessionId),
                });
                void queryClient.invalidateQueries({
                    queryKey: queryKeys.backgroundOutput(event.job.sessionId, event.job.id),
                });
                break;
            case "background.output":
                refreshBackgroundOutput(event.sessionId, event.jobId);
                break;
            case "runtime.updated":
                queryClient.setQueryData<RuntimeInstall[]>(queryKeys.runtimes(), (previous) => {
                    const list = previous ?? [];
                    const exists = list.some((runtime) => runtime.id === event.runtime.id);

                    return exists
                        ? list.map((runtime) =>
                              runtime.id === event.runtime.id ? event.runtime : runtime,
                          )
                        : [...list, event.runtime];
                });
                handlers.onRuntimeProgress(event.runtime, event.progress);
                break;
            default:
                break;
        }
    };

    onCleanup(() => {
        for (const timer of pendingOutputRefreshes.values()) {
            window.clearTimeout(timer);
        }

        pendingOutputRefreshes.clear();
    });

    return createWsClient({
        initialSeq: options.initialSeq,
        onEvent: dispatch,
        onReconnect() {
            invalidateLiveQueries(queryClient);
        },
        onResync() {
            void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap() });
            void queryClient.invalidateQueries({ queryKey: ["messages"] });
            invalidateLiveQueries(queryClient);
        },
    });
}
