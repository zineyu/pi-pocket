import { Dialog } from "@kobalte/core/dialog";
import { createQuery } from "@tanstack/solid-query";
import { createMemo, For, Show } from "solid-js";
import type { RunningTask, Session } from "@pi-pocket/shared";
import { Loader2, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { formatElapsed, useSharedClock } from "../../lib/clock";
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
                title: session?.title ?? (sessionId ? sessionId : "系统"),
                tasks,
            };
        });
    });

    const clock = useSharedClock(() => props.open);

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-40 bg-overlay backdrop-blur-[2px]" />
                <Dialog.Content class="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-border bg-surface-elevated shadow-elevated">
                    <div class="flex items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
                        <div>
                            <Dialog.Title class="text-sm font-semibold text-text">
                                运行看板
                            </Dialog.Title>
                            <Dialog.Description class="mt-0.5 text-xs text-muted">
                                按会话分组的实时任务状态。
                            </Dialog.Description>
                        </div>
                        <Dialog.CloseButton
                            class="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-muted transition hover:bg-surface-subtle hover:text-text"
                            aria-label="关闭运行看板"
                        >
                            <X class="h-4 w-4" />
                        </Dialog.CloseButton>
                    </div>
                    <div class="min-h-0 flex-1 overflow-y-auto p-4">
                        <Show
                            when={!runningQuery.isPending}
                            fallback={
                                <div class="flex items-center gap-2 text-sm text-muted">
                                    <Loader2 class="h-4 w-4 animate-spin text-accent" />
                                    正在加载运行任务…
                                </div>
                            }
                        >
                            <Show
                                when={!runningQuery.isError}
                                fallback={
                                    <div
                                        role="alert"
                                        class="flex flex-col items-start gap-3 rounded-card border border-danger/30 bg-danger-soft p-4 text-sm text-danger"
                                    >
                                        <p>无法加载运行任务。</p>
                                        <Button
                                            variant="secondary"
                                            onClick={() => void runningQuery.refetch()}
                                        >
                                            重试
                                        </Button>
                                    </div>
                                }
                            >
                                <Show
                                    when={groups().length > 0}
                                    fallback={<p class="text-sm text-muted">当前没有活跃任务。</p>}
                                >
                                    <div class="space-y-4">
                                        <For each={groups()}>
                                            {(group) => (
                                                <section aria-label={`${group.title} 的任务`}>
                                                    <div class="mb-2 flex items-baseline justify-between gap-2">
                                                        <h3 class="truncate text-xs font-semibold text-muted">
                                                            {group.title}
                                                        </h3>
                                                        <span class="text-[11px] text-muted">
                                                            {group.tasks.length} 项任务
                                                        </span>
                                                    </div>
                                                    <ul class="space-y-2">
                                                        <For each={group.tasks}>
                                                            {(task) => (
                                                                <li class="rounded-card border border-border-subtle bg-bg px-3 py-2">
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
