import { createMutation, createQuery } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import { describeError, type Worktree } from "@pi-pocket/shared";
import { GitBranch, Loader2, Plus, Trash2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";

export interface WorktreesTabProps {
    sessionId: string;
    onError: (message: string | null) => void;
    onMutated: () => void;
}

export function WorktreesTab(props: WorktreesTabProps) {
    const [removeTarget, setRemoveTarget] = createSignal<Worktree | null>(null);

    const worktreesQuery = createQuery(() => ({
        queryKey: queryKeys.worktrees(props.sessionId),
        queryFn: async () =>
            unwrap<Worktree[]>(
                await api.sessions[":id"].worktrees.$get({
                    param: { id: props.sessionId },
                }),
            ),
    }));

    const createWorktreeMutation = createMutation(() => ({
        mutationFn: async () =>
            unwrap<Worktree>(
                await api.sessions[":id"].worktree.$post({
                    param: { id: props.sessionId },
                    json: {},
                }),
            ),
        onSuccess() {
            props.onError(null);
            props.onMutated();
        },
        onError(error) {
            props.onError(describeError(error));
        },
    }));

    const removeWorktreeMutation = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap(
                await api.sessions[":id"].worktree.$post({
                    param: { id: props.sessionId },
                    json: { remove: true, id },
                }),
            ),
        onSuccess() {
            props.onError(null);
            setRemoveTarget(null);
            props.onMutated();
        },
        onError(error) {
            props.onError(describeError(error));
        },
    }));

    return (
        <>
            <div class="mb-2 flex items-center justify-between gap-2 px-1">
                <span class="text-[11px] text-muted">受管工作树</span>
                <Button
                    variant="secondary"
                    class="gap-1 px-2 py-1 text-xs"
                    disabled={createWorktreeMutation.isPending}
                    onClick={() => createWorktreeMutation.mutate()}
                >
                    <Show
                        when={!createWorktreeMutation.isPending}
                        fallback={<Loader2 class="h-3.5 w-3.5 animate-spin" />}
                    >
                        <Plus class="h-3.5 w-3.5" />
                    </Show>
                    新建
                </Button>
            </div>
            <Show
                when={!worktreesQuery.isPending}
                fallback={
                    <div class="flex items-center gap-2 p-3 text-xs text-muted">
                        <Loader2 class="h-3.5 w-3.5 animate-spin" />
                        正在加载工作树…
                    </div>
                }
            >
                <For
                    each={worktreesQuery.data ?? []}
                    fallback={
                        <div class="flex flex-col items-center justify-center gap-1.5 py-8 text-muted">
                            <GitBranch class="h-5 w-5 opacity-45" />
                            <span class="text-[11px]">暂无工作树</span>
                        </div>
                    }
                >
                    {(worktree) => (
                        <div class="mb-1.5 rounded-md border border-border bg-bg px-2.5 py-2">
                            <div class="flex items-center justify-between gap-2">
                                <span class="flex min-w-0 items-center gap-1.5 font-mono text-xs text-text">
                                    <GitBranch class="h-3.5 w-3.5 shrink-0 text-accent" />
                                    <span class="truncate">{worktree.branch}</span>
                                </span>
                                <Show when={worktree.removedAt === null}>
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        class="text-muted hover:text-danger"
                                        aria-label={`移除工作树 ${worktree.branch}`}
                                        onClick={() => setRemoveTarget(worktree)}
                                    >
                                        <Trash2 class="h-3.5 w-3.5" />
                                    </Button>
                                </Show>
                            </div>
                            <p class="mt-1 truncate font-mono text-[10px] text-muted">
                                {worktree.worktreePath}
                            </p>
                            <p class="mt-0.5 text-[10px] text-muted">
                                {worktree.removedAt === null ? "使用中" : "已移除"}
                            </p>
                        </div>
                    )}
                </For>
            </Show>

            <ConfirmDialog
                open={removeTarget() !== null}
                title="移除工作树？"
                description={`将移除受管工作树：${removeTarget()?.worktreePath ?? ""}`}
                confirmLabel="移除"
                danger
                onCancel={() => setRemoveTarget(null)}
                onConfirm={() => {
                    const worktree = removeTarget();

                    if (worktree !== null) {
                        removeWorktreeMutation.mutate(worktree.id);
                    }
                }}
            />
        </>
    );
}
