import { Popover } from "@kobalte/core/popover";
import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import type { WorkspaceBranches } from "@pi-pocket/shared";
import { Check, GitBranch, Loader2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

export interface BranchPickerProps {
    sessionId: string;
    branches: WorkspaceBranches | undefined;
    loading: boolean;
}

export function BranchPicker(props: BranchPickerProps) {
    const queryClient = useQueryClient();
    const [open, setOpen] = createSignal(false);
    const [newBranch, setNewBranch] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);

    const switchMutation = createMutation(() => ({
        mutationFn: async (input: { name: string; create?: boolean; track?: string }) =>
            unwrap<{ branch: string | null }>(
                await api.sessions[":id"].branch.$post({
                    param: { id: props.sessionId },
                    json: input,
                }),
            ),
        onSuccess() {
            setError(null);
            setNewBranch("");
            setOpen(false);
            void queryClient.invalidateQueries({ queryKey: ["branches", props.sessionId] });
            void queryClient.invalidateQueries({
                queryKey: ["workspace-changes", props.sessionId],
            });
            void queryClient.invalidateQueries({ queryKey: ["workspace-files", props.sessionId] });
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const checkout = (name: string, create = false, track?: string) => {
        switchMutation.mutate({
            name,
            ...(create ? { create: true } : {}),
            ...(track ? { track } : {}),
        });
    };

    const current = () => props.branches?.current ?? (props.branches?.detached ? "detached" : "…");

    return (
        <Popover open={open()} onOpenChange={setOpen}>
            <Popover.Trigger
                as="button"
                type="button"
                class="flex w-full items-center justify-between gap-2 rounded-md border border-border bg-bg px-2.5 py-1.5 text-left text-xs text-text outline-none hover:border-accent disabled:opacity-50"
                disabled={props.loading}
                aria-label="Switch git branch"
            >
                <span class="flex min-w-0 items-center gap-1.5">
                    <GitBranch class="h-3.5 w-3.5 shrink-0 text-accent" />
                    <span class="truncate font-mono">{current()}</span>
                </span>
                <Show when={!props.loading} fallback={<Loader2 class="h-3.5 w-3.5 animate-spin" />}>
                    <span class="text-muted">▾</span>
                </Show>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content class="z-50 mt-1 max-h-96 w-[min(18rem,calc(100vw-2rem))] overflow-y-auto rounded-lg border border-border bg-surface p-2 shadow-xl">
                    <Popover.Title class="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
                        Branches
                    </Popover.Title>
                    <div class="max-h-52 overflow-y-auto">
                        <For
                            each={props.branches?.local ?? []}
                            fallback={
                                <p class="px-2 py-2 text-xs text-muted">No local branches.</p>
                            }
                        >
                            {(branch) => (
                                <button
                                    type="button"
                                    class="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left font-mono text-xs text-text hover:bg-surface-subtle disabled:opacity-50"
                                    disabled={switchMutation.isPending}
                                    onClick={() => {
                                        if (branch !== props.branches?.current) {
                                            checkout(branch);
                                        } else {
                                            setOpen(false);
                                        }
                                    }}
                                >
                                    <span class="truncate">{branch}</span>
                                    <Show when={branch === props.branches?.current}>
                                        <Check class="h-3.5 w-3.5 text-accent" />
                                    </Show>
                                </button>
                            )}
                        </For>
                    </div>

                    <Show when={(props.branches?.remote.length ?? 0) > 0}>
                        <div class="my-2 border-t border-border" />
                        <p class="mb-1 px-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
                            Remote branches
                        </p>
                        <For each={props.branches?.remote ?? []}>
                            {(remote) => (
                                <button
                                    type="button"
                                    class="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left font-mono text-xs text-muted hover:bg-surface-subtle hover:text-text disabled:opacity-50"
                                    disabled={switchMutation.isPending}
                                    onClick={() => {
                                        const short = remote.includes("/")
                                            ? remote.slice(remote.indexOf("/") + 1)
                                            : remote;

                                        checkout(short, true, remote);
                                    }}
                                >
                                    <span class="truncate">{remote}</span>
                                </button>
                            )}
                        </For>
                    </Show>

                    <div class="mt-2 border-t border-border pt-2">
                        <div class="flex items-center gap-1.5">
                            <input
                                type="text"
                                value={newBranch()}
                                onInput={(event) => setNewBranch(event.currentTarget.value)}
                                placeholder="New branch"
                                class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1 text-xs text-text outline-none focus:border-accent"
                            />
                            <Button
                                variant="secondary"
                                class="px-2 py-1 text-xs"
                                disabled={
                                    newBranch().trim().length === 0 || switchMutation.isPending
                                }
                                onClick={() => checkout(newBranch().trim(), true)}
                            >
                                Create
                            </Button>
                        </div>
                    </div>
                    <Show when={error()}>
                        <p role="alert" class="mt-2 text-xs text-danger">
                            {error()}
                        </p>
                    </Show>
                </Popover.Content>
            </Popover.Portal>
        </Popover>
    );
}
