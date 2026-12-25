import { Dialog } from "@kobalte/core/dialog";
import { createQuery } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import { describeError, type Approval } from "@pi-pocket/shared";
import { ShieldAlert, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { Button } from "../ui/Button";
import { ApprovalCard } from "./ApprovalCard";

export interface ApprovalCenterProps {
    activeSessionId?: string | null;
}

export function ApprovalCenter(props: ApprovalCenterProps) {
    const [dialogOpen, setDialogOpen] = createSignal(false);
    const approvalsQuery = createQuery(() => ({
        queryKey: queryKeys.approvals(),
        queryFn: async () => unwrap<Approval[]>(await api.approvals.$get()),
    }));
    const pending = createMemo<Approval[]>(() =>
        (approvalsQuery.data ?? []).filter((approval) => approval.status === "pending"),
    );
    const floatingPending = createMemo<Approval[]>(() =>
        pending().filter((approval) => approval.sessionId !== props.activeSessionId),
    );
    const first = createMemo<Approval | undefined>(() => floatingPending()[0]);

    return (
        <Show when={first()}>
            {(approval) => (
                <>
                    <div class="fixed right-4 bottom-4 z-30 flex w-[min(20rem,calc(100vw-2rem))] flex-col gap-2">
                        <Show when={floatingPending().length > 1}>
                            <div class="flex items-center justify-between rounded-card border border-warning/40 bg-surface-elevated px-3 py-1.5 text-xs text-muted shadow-card">
                                <span class="flex items-center gap-1.5">
                                    <ShieldAlert class="h-3.5 w-3.5 text-warning" />
                                    {floatingPending().length} 条待审批
                                </span>
                                <Button
                                    variant="ghost"
                                    class="h-6 min-h-6 px-2 text-[11px]"
                                    onClick={() => setDialogOpen(true)}
                                >
                                    查看全部
                                </Button>
                            </div>
                        </Show>
                        <ApprovalCard approval={approval()} />
                    </div>

                    <Dialog open={dialogOpen()} onOpenChange={setDialogOpen}>
                        <Dialog.Portal>
                            <Dialog.Overlay class="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
                            <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                                <Dialog.Content class="flex max-h-[85vh] w-full max-w-lg flex-col rounded-panel border border-border bg-surface-elevated shadow-elevated">
                                    <div class="flex items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
                                        <div>
                                            <Dialog.Title class="text-sm font-semibold text-text">
                                                待审批请求
                                            </Dialog.Title>
                                            <Dialog.Description class="mt-0.5 text-xs text-muted">
                                                审批决定提交后即刻生效于暂停的工具调用。
                                            </Dialog.Description>
                                        </div>
                                        <Dialog.CloseButton
                                            class="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-control text-muted transition hover:bg-surface-subtle hover:text-text"
                                            aria-label="关闭审批列表"
                                        >
                                            <X class="h-4 w-4" />
                                        </Dialog.CloseButton>
                                    </div>
                                    <div class="min-h-0 flex-1 space-y-2 overflow-y-auto p-4">
                                        <For each={pending()}>
                                            {(item) => <ApprovalCard approval={item} />}
                                        </For>
                                        <Show when={approvalsQuery.isError}>
                                            <p role="alert" class="text-xs text-danger">
                                                {describeError(approvalsQuery.error)}
                                            </p>
                                        </Show>
                                    </div>
                                </Dialog.Content>
                            </div>
                        </Dialog.Portal>
                    </Dialog>
                </>
            )}
        </Show>
    );
}
