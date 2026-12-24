import { createMemo, For, Show } from "solid-js";
import { createQuery } from "@tanstack/solid-query";
import type { Approval, Message, ModelSpec, QueueItem, Session, Surface } from "@pi-pocket/shared";
import { Loader2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import type { StreamState } from "../../lib/streams";
import { Composer } from "../composer/Composer";
import { Transcript } from "../transcript/Transcript";
import { Button } from "../ui/Button";
import { ApprovalCard } from "../execution/ApprovalCard";
import { SurfaceCard } from "../surfaces/SurfaceCard";

export interface SessionViewProps {
    sessionId: string;
    session: () => Session | undefined;
    defaultModel: () => ModelSpec | null;
    stream: () => StreamState | undefined;
    running: () => boolean;
    queue: () => QueueItem[];
    error: () => string | null;
    approvals?: Approval[];
    onQueueUpdated: (queue: QueueItem[]) => void;
    onSelectSession: (id: string) => void;
}

export function SessionView(props: SessionViewProps) {
    const messagesQuery = createQuery(() => ({
        queryKey: ["messages", props.sessionId],
        queryFn: async () =>
            unwrap<Message[]>(
                await api.sessions[":id"].messages.$get({
                    param: { id: props.sessionId },
                }),
            ),
        staleTime: Infinity,
        refetchOnWindowFocus: false,
    }));

    const messages = createMemo(() => messagesQuery.data ?? []);

    const surfacesQuery = createQuery(() => ({
        queryKey: ["surfaces", props.sessionId],
        queryFn: async () =>
            unwrap<Surface[]>(
                await api.sessions[":id"].surfaces.$get({
                    param: { id: props.sessionId },
                }),
            ),
        refetchInterval: 5000,
    }));

    return (
        <div class="flex min-h-0 flex-1 flex-col">
            <Show
                when={!messagesQuery.isPending}
                fallback={
                    <div class="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted">
                        <Loader2 class="h-4 w-4 animate-spin" />
                        Loading transcript…
                    </div>
                }
            >
                <Show
                    when={!messagesQuery.isError}
                    fallback={
                        <div
                            role="alert"
                            class="m-auto max-w-md rounded-lg border border-danger/40 bg-danger/10 p-4 text-center text-sm text-danger"
                        >
                            <p>Could not load messages: {messagesQuery.error?.message}</p>
                            <Button
                                class="mt-3"
                                variant="secondary"
                                onClick={() => void messagesQuery.refetch()}
                            >
                                Retry
                            </Button>
                        </div>
                    }
                >
                    <Transcript
                        sessionId={props.sessionId}
                        messages={messages()}
                        stream={props.stream}
                        running={props.running}
                        error={props.error}
                    />
                    <Show when={(surfacesQuery.data?.length ?? 0) > 0}>
                        <div class="space-y-2 border-t border-border bg-surface px-3 py-2">
                            <For each={surfacesQuery.data ?? []}>
                                {(surface) => <SurfaceCard surface={surface} />}
                            </For>
                        </div>
                    </Show>
                    <Show when={(props.approvals?.length ?? 0) > 0}>
                        <div class="space-y-2 border-t border-border bg-surface px-3 py-2">
                            <For each={props.approvals ?? []}>
                                {(approval) => <ApprovalCard approval={approval} />}
                            </For>
                        </div>
                    </Show>
                    <Composer
                        sessionId={props.sessionId}
                        session={props.session}
                        defaultModel={props.defaultModel}
                        running={props.running}
                        queue={props.queue}
                        onQueueUpdated={props.onQueueUpdated}
                        onSelectSession={props.onSelectSession}
                    />
                </Show>
            </Show>
        </div>
    );
}
