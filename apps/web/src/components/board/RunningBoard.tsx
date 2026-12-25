import { Dialog } from "@kobalte/core/dialog";
import { createQuery } from "@tanstack/solid-query";
import { createMemo, For, Show } from "solid-js";
import type { RunningTask, Session } from "@pi-pocket/shared";
import { Loader2, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { formatElapsed, sharedClock } from "../../lib/clock";
import { Button } from "../ui/Button";

export interface RunningBoardProps {
    open: boolean;
    sessions: Session[];
    onOpenChange: (open: boolean) => void;
}

interface TaskGroup {
    sessionId: string;
    title: string;
    tasks: RunningTask[];
}

export function RunningBoard(props: RunningBoardProps) {
    const runningQuery = createQuery(() => ({
        queryKey: ["running"],
        queryFn: async () => unwrap<RunningTask[]>(await api.running.$get()),
        enabled: props.open,
    }));

    const groups = createMemo<TaskGroup[]>(() => {
        const grouped = new Map<string, RunningTask[]>();

        for (const task of runningQuery.data ?? []) {
            const key = task.sessionId ?? "";
            const list = grouped.get(key) ?? [];

            list.push(task);
            grouped.set(key, list);
        }

        return [...grouped.entries()].map(([sessionId, tasks]) => {
            const session = props.sessions.find((entry) => entry.id === sessionId);

            return {
                sessionId,
                title: session?.title ?? (sessionId ? sessionId : "System"),
                tasks,
            };
        });
    });

    const clock = sharedClock;

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-40 bg-black/45" />
                <Dialog.Content class="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-border bg-surface shadow-xl">
                    <div class="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                        <div>
                            <Dialog.Title class="text-sm font-semibold text-text">
                                Running board
                            </Dialog.Title>
                            <Dialog.Description class="mt-0.5 text-xs text-muted">
                                Live tasks grouped by session.
                            </Dialog.Description>
                        </div>
                        <Dialog.CloseButton
                            class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-muted hover:bg-bg hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                            aria-label="Close running board"
                        >
                            <X class="h-4 w-4" />
                        </Dialog.CloseButton>
                    </div>
                    <div class="min-h-0 flex-1 overflow-y-auto p-4">
                        <Show
                            when={!runningQuery.isPending}
                            fallback={
                                <div class="flex items-center gap-2 text-sm text-muted">
                                    <Loader2 class="h-4 w-4 animate-spin" />
                                    Loading running tasks…
                                </div>
                            }
                        >
                            <Show
                                when={!runningQuery.isError}
                                fallback={
                                    <div
                                        role="alert"
                                        class="flex flex-col items-start gap-3 rounded-lg border border-danger/40 bg-danger/10 p-4 text-sm text-danger"
                                    >
                                        <p>Could not load running tasks.</p>
                                        <Button
                                            variant="secondary"
                                            onClick={() => void runningQuery.refetch()}
                                        >
                                            Retry
                                        </Button>
                                    </div>
                                }
                            >
                                <Show
                                    when={groups().length > 0}
                                    fallback={
                                        <p class="text-sm text-muted">No active tasks right now.</p>
                                    }
                                >
                                    <div class="space-y-4">
                                        <For each={groups()}>
                                            {(group) => (
                                                <section aria-label={`Tasks for ${group.title}`}>
                                                    <div class="mb-2 flex items-baseline justify-between gap-2">
                                                        <h3 class="truncate text-xs font-semibold uppercase tracking-wide text-muted">
                                                            {group.title}
                                                        </h3>
                                                        <span class="text-[11px] text-muted">
                                                            {group.tasks.length}{" "}
                                                            {group.tasks.length === 1
                                                                ? "task"
                                                                : "tasks"}
                                                        </span>
                                                    </div>
                                                    <ul class="space-y-2">
                                                        <For each={group.tasks}>
                                                            {(task) => (
                                                                <li class="rounded-md border border-border bg-bg px-3 py-2">
                                                                    <div class="flex items-start justify-between gap-2">
                                                                        <div class="min-w-0">
                                                                            <p class="truncate text-sm font-medium text-text">
                                                                                {task.label}
                                                                            </p>
                                                                            <Show
                                                                                when={task.detail}
                                                                            >
                                                                                {(detail) => (
                                                                                    <p class="mt-0.5 truncate text-xs text-muted">
                                                                                        {detail()}
                                                                                    </p>
                                                                                )}
                                                                            </Show>
                                                                        </div>
                                                                        <span class="shrink-0 font-mono text-xs text-muted">
                                                                            {formatElapsed(
                                                                                Math.max(
                                                                                    0,
                                                                                    clock() -
                                                                                        task.createdAt,
                                                                                ),
                                                                            )}
                                                                        </span>
                                                                    </div>
                                                                    <div class="mt-1.5 flex items-center gap-2 text-[11px] text-muted">
                                                                        <span class="rounded-full border border-border px-1.5 py-0.5">
                                                                            {task.status}
                                                                        </span>
                                                                        <Show when={task.phase}>
                                                                            {(phase) => (
                                                                                <span class="truncate">
                                                                                    phase: {phase()}
                                                                                </span>
                                                                            )}
                                                                        </Show>
                                                                    </div>
                                                                </li>
                                                            )}
                                                        </For>
                                                    </ul>
                                                </section>
                                            )}
                                        </For>
                                    </div>
                                </Show>
                            </Show>
                        </Show>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog>
    );
}
