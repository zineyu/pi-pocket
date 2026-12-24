import { Dialog } from "@kobalte/core/dialog";
import { createQuery } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Approval } from "@pi-pocket/shared";
import { ShieldAlert, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";
import { ApprovalCard } from "./ApprovalCard";

export function ApprovalCenter() {
    const [dialogOpen, setDialogOpen] = createSignal(false);
    const approvalsQuery = createQuery(() => ({
        queryKey: ["approvals"],
        queryFn: async () => unwrap<Approval[]>(await api.approvals.$get()),
        refetchInterval: 5000,
    }));
    const pending = createMemo<Approval[]>(() =>
        (approvalsQuery.data ?? []).filter((approval) => approval.status === "pending"),
    );
    const first = createMemo<Approval | undefined>(() => pending()[0]);

    return (
        <Show when={first()}>
            {(approval) => (
                <>
                    <div class="fixed bottom-4 right-4 z-30 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2">
                        <Show when={pending().length > 1}>
                            <div class="flex items-center justify-between rounded-lg border border-warning/40 bg-surface px-3 py-1.5 text-xs text-muted shadow">
                                <span class="flex items-center gap-1.5">
                                    <ShieldAlert class="h-3.5 w-3.5 text-warning" />
                                    {pending().length} approvals waiting
                                </span>
                                <Button
                                    variant="ghost"
                                    class="px-1.5 py-0.5 text-xs"
                                    onClick={() => setDialogOpen(true)}
                                >
                                    Review all
                                </Button>
                            </div>
                        </Show>
                        <ApprovalCard approval={approval()} />
                    </div>

                    <Dialog open={dialogOpen()} onOpenChange={setDialogOpen}>
                        <Dialog.Portal>
                            <Dialog.Overlay class="fixed inset-0 z-50 bg-black/45" />
                            <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                                <Dialog.Content class="flex max-h-[85vh] w-full max-w-lg flex-col rounded-lg border border-border bg-surface shadow-xl">
                                    <div class="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                                        <div>
                                            <Dialog.Title class="text-sm font-semibold text-text">
                                                Pending approvals
                                            </Dialog.Title>
                                            <Dialog.Description class="mt-0.5 text-xs text-muted">
                                                Decisions are final and apply to paused tool calls.
                                            </Dialog.Description>
                                        </div>
                                        <Dialog.CloseButton
                                            class="rounded p-1 text-muted hover:bg-bg hover:text-text"
                                            aria-label="Close approvals"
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
