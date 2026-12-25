import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import { describeError, type Watch } from "@pi-pocket/shared";
import { Eye, Loader2, Play, Plus, Trash2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { Button } from "../ui/Button";

const INPUT_CLASS = "w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text";

export interface WatchesTabProps {
    sessionId: string;
    open: boolean;
    onError: (message: string | null) => void;
}

export function WatchesTab(props: WatchesTabProps) {
    const queryClient = useQueryClient();
    const [watchKind, setWatchKind] = createSignal<"pr" | "repo">("pr");
    const [watchRepo, setWatchRepo] = createSignal("");
    const [watchNumber, setWatchNumber] = createSignal("");
    const [watchEvents, setWatchEvents] = createSignal("issues,prs,ci,releases,mentions");
    const [watchInstructions, setWatchInstructions] = createSignal("");

    const watchesQuery = createQuery(() => ({
        queryKey: queryKeys.watches(props.sessionId),
        queryFn: async () =>
            unwrap<Watch[]>(
                await api.sessions[":id"].watches.$get({ param: { id: props.sessionId } }),
            ),
        enabled: props.open,
    }));

    const invalidate = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.watches(props.sessionId) });
    };

    const createWatch = createMutation(() => ({
        mutationFn: async () => {
            const kind = watchKind();
            const target =
                kind === "pr"
                    ? { number: Number(watchNumber()) }
                    : {
                          events: watchEvents()
                              .split(",")
                              .map((event) => event.trim())
                              .filter((event) => event.length > 0),
                      };

            return unwrap<Watch>(
                await api.sessions[":id"].watches.$post({
                    param: { id: props.sessionId },
                    json: {
                        kind,
                        repo: watchRepo().trim(),
                        target,
                        instructions: watchInstructions(),
                    },
                }),
            );
        },
        onSuccess() {
            props.onError(null);
            setWatchRepo("");
            setWatchNumber("");
            setWatchInstructions("");
            invalidate();
        },
        onError(mutationError) {
            props.onError(describeError(mutationError));
        },
    }));

    const watchAction = createMutation(() => ({
        mutationFn: async (input: { id: string; action: "poll" | "delete" }) => {
            if (input.action === "poll") {
                return unwrap(
                    await api.watches[":id"].poll.$post({
                        param: { id: input.id },
                    }),
                );
            }

            return unwrap(
                await api.watches[":id"].$delete({
                    param: { id: input.id },
                }),
            );
        },
        onSuccess() {
            props.onError(null);
            invalidate();
        },
        onError(mutationError) {
            props.onError(describeError(mutationError));
        },
    }));

    return (
        <>
            <div class="mb-3 space-y-2 rounded-md border border-border bg-bg p-2.5">
                <div class="flex items-center gap-1.5 text-xs font-medium text-text">
                    <Eye class="h-3.5 w-3.5" />
                    新建 GitHub 监听
                </div>
                <div class="flex gap-2">
                    <select
                        value={watchKind()}
                        onChange={(event) =>
                            setWatchKind(event.currentTarget.value === "repo" ? "repo" : "pr")
                        }
                        class={INPUT_CLASS}
                        aria-label="监听类型"
                    >
                        <option value="pr">Pull Request</option>
                        <option value="repo">仓库</option>
                    </select>
                    <input
                        value={watchRepo()}
                        onInput={(event) => setWatchRepo(event.currentTarget.value)}
                        placeholder="owner/repo"
                        class={INPUT_CLASS}
                    />
                </div>
                <Show
                    when={watchKind() === "pr"}
                    fallback={
                        <input
                            value={watchEvents()}
                            onInput={(event) => setWatchEvents(event.currentTarget.value)}
                            placeholder="事件：issues,prs,ci,releases,mentions"
                            class={INPUT_CLASS}
                        />
                    }
                >
                    <input
                        value={watchNumber()}
                        onInput={(event) => setWatchNumber(event.currentTarget.value)}
                        type="number"
                        min={1}
                        placeholder="PR 编号"
                        class={INPUT_CLASS}
                    />
                </Show>
                <textarea
                    value={watchInstructions()}
                    onInput={(event) => setWatchInstructions(event.currentTarget.value)}
                    rows={2}
                    placeholder="处理说明"
                    class={INPUT_CLASS}
                />
                <Button
                    variant="primary"
                    class="gap-1 px-2 py-1 text-xs"
                    disabled={
                        watchRepo().trim().length === 0 ||
                        (watchKind() === "pr" && watchNumber().trim().length === 0) ||
                        createWatch.isPending
                    }
                    onClick={() => createWatch.mutate()}
                >
                    <Plus class="h-3.5 w-3.5" />
                    添加监听
                </Button>
            </div>

            <Show
                when={(watchesQuery.data?.length ?? 0) > 0}
                fallback={<p class="text-xs text-muted">暂无监听。</p>}
            >
                <For each={watchesQuery.data ?? []}>
                    {(watch) => (
                        <div class="mb-2 rounded-md border border-border bg-bg p-2.5">
                            <div class="flex items-start justify-between gap-2">
                                <div class="min-w-0">
                                    <p class="truncate text-xs text-text">
                                        {watch.kind} · {watch.repo}
                                    </p>
                                    <p class="mt-0.5 truncate font-mono text-[11px] text-muted">
                                        {JSON.stringify(watch.target)}
                                    </p>
                                </div>
                                <div class="flex shrink-0 gap-1">
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label="立即轮询监听"
                                        disabled={watchAction.isPending}
                                        onClick={() =>
                                            watchAction.mutate({
                                                id: watch.id,
                                                action: "poll",
                                            })
                                        }
                                    >
                                        <Show
                                            when={!watchAction.isPending}
                                            fallback={<Loader2 class="h-3.5 w-3.5 animate-spin" />}
                                        >
                                            <Play class="h-3.5 w-3.5" />
                                        </Show>
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        class="text-danger"
                                        aria-label="移除监听"
                                        onClick={() =>
                                            watchAction.mutate({
                                                id: watch.id,
                                                action: "delete",
                                            })
                                        }
                                    >
                                        <Trash2 class="h-3.5 w-3.5" />
                                    </Button>
                                </div>
                            </div>
                        </div>
                    )}
                </For>
            </Show>
        </>
    );
}
