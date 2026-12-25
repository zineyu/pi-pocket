import { createMutation } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import { describeError, type QueueItem } from "@pi-pocket/shared";
import { ArrowDown, ArrowUp, ChevronDown, Pencil, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { Button } from "../ui/Button";

export interface QueueDrawerProps {
    sessionId: string;
    running: () => boolean;
    queue: () => QueueItem[];
    onQueueUpdated: (queue: QueueItem[]) => void;
    onError: (message: string | null) => void;
}

export function QueueDrawer(props: QueueDrawerProps) {
    const [queueOpen, setQueueOpen] = createSignal(false);
    const [editingId, setEditingId] = createSignal<number | null>(null);
    const [editText, setEditText] = createSignal("");

    const withdrawMutation = createMutation(() => ({
        mutationFn: async (item: QueueItem) => {
            await unwrap<{ ok: true }>(
                await api.sessions[":id"].queue[":queueId"].$delete({
                    param: {
                        id: props.sessionId,
                        queueId: String(item.id),
                    },
                }),
            );

            return item.id;
        },
        onSuccess(removedId) {
            props.onError(null);
            props.onQueueUpdated(props.queue().filter((entry) => entry.id !== removedId));
        },
        onError(err) {
            props.onError(describeError(err));
        },
    }));

    const saveEditMutation = createMutation(() => ({
        mutationFn: async (input: { id: number; text: string }) =>
            unwrap<QueueItem>(
                await api.sessions[":id"].queue[":queueId"].$patch({
                    param: {
                        id: props.sessionId,
                        queueId: String(input.id),
                    },
                    json: { text: input.text },
                }),
            ),
        onSuccess(updated) {
            props.onError(null);
            props.onQueueUpdated(
                props.queue().map((entry) => (entry.id === updated.id ? updated : entry)),
            );
            setEditingId(null);
        },
        onError(err) {
            props.onError(describeError(err));
        },
    }));

    const moveMutation = createMutation(() => ({
        mutationFn: async (ids: number[]) =>
            unwrap<QueueItem[]>(
                await api.sessions[":id"].queue.reorder.$post({
                    param: { id: props.sessionId },
                    json: { ids },
                }),
            ),
        onSuccess(updated) {
            props.onError(null);
            props.onQueueUpdated(updated);
        },
        onError(err) {
            props.onError(describeError(err));
        },
    }));

    const queueBusy = () =>
        withdrawMutation.isPending || saveEditMutation.isPending || moveMutation.isPending;

    const startEdit = (item: QueueItem) => {
        setEditingId(item.id);
        setEditText(item.text);
        setQueueOpen(true);
    };

    const saveEdit = (item: QueueItem) => {
        const text = editText().trim();

        if (!text) {
            return;
        }

        saveEditMutation.mutate({ id: item.id, text });
    };

    const moveItem = (index: number, direction: -1 | 1) => {
        const list = props.queue();
        const target = index + direction;

        if (target < 0 || target >= list.length) {
            return;
        }

        const next = [...list];
        const selected = next[index];
        const swapped = next[target];

        if (!selected || !swapped) {
            return;
        }

        next[index] = swapped;
        next[target] = selected;
        moveMutation.mutate(next.map((item) => item.id));
    };

    return (
        <Show when={props.running() || props.queue().length > 0}>
            <div class="mb-2 overflow-hidden rounded-card border border-border-subtle bg-bg">
                <button
                    type="button"
                    class="flex min-h-9 w-full items-center justify-between px-3 py-1.5 text-xs font-medium text-muted transition hover:text-text"
                    aria-expanded={queueOpen()}
                    onClick={() => setQueueOpen((open) => !open)}
                >
                    <span>等待队列 ({props.queue().length})</span>
                    <ChevronDown class={`h-4 w-4 transition ${queueOpen() ? "rotate-180" : ""}`} />
                </button>
                <Show when={queueOpen()}>
                    <ul class="max-h-48 space-y-1 overflow-y-auto border-t border-border-subtle p-2">
                        <Show
                            when={props.queue().length > 0}
                            fallback={
                                <li class="px-1 py-1 text-xs text-muted">暂无排队中的提示词。</li>
                            }
                        >
                            <For each={props.queue()}>
                                {(item, index) => (
                                    <li class="rounded-md border border-border bg-surface p-2">
                                        <Show
                                            when={editingId() === item.id}
                                            fallback={
                                                <div class="flex items-start gap-2">
                                                    <div class="min-w-0 flex-1">
                                                        <p class="line-clamp-2 whitespace-pre-wrap text-xs text-text">
                                                            {item.text}
                                                        </p>
                                                        <p class="mt-1 text-[11px] text-muted">
                                                            {item.mode === "steer"
                                                                ? "插话"
                                                                : "排队"}
                                                            {item.attachments.length > 0
                                                                ? ` · ${item.attachments.length} 个附件`
                                                                : ""}
                                                        </p>
                                                    </div>
                                                    <div class="flex shrink-0 items-center gap-0.5">
                                                        <Button
                                                            variant="ghost"
                                                            size="icon-sm"
                                                            aria-label="上移排队提示词"
                                                            disabled={queueBusy() || index() === 0}
                                                            onClick={() => moveItem(index(), -1)}
                                                        >
                                                            <ArrowUp class="h-3.5 w-3.5" />
                                                        </Button>
                                                        <Button
                                                            variant="ghost"
                                                            size="icon-sm"
                                                            aria-label="下移排队提示词"
                                                            disabled={
                                                                queueBusy() ||
                                                                index() === props.queue().length - 1
                                                            }
                                                            onClick={() => moveItem(index(), 1)}
                                                        >
                                                            <ArrowDown class="h-3.5 w-3.5" />
                                                        </Button>
                                                        <Button
                                                            variant="ghost"
                                                            size="icon-sm"
                                                            aria-label="编辑排队提示词"
                                                            disabled={queueBusy()}
                                                            onClick={() => startEdit(item)}
                                                        >
                                                            <Pencil class="h-3.5 w-3.5" />
                                                        </Button>
                                                        <Button
                                                            variant="ghost"
                                                            size="icon-sm"
                                                            class="hover:bg-danger/10 hover:text-danger"
                                                            aria-label="撤回排队提示词"
                                                            disabled={queueBusy()}
                                                            onClick={() =>
                                                                withdrawMutation.mutate(item)
                                                            }
                                                        >
                                                            <X class="h-3.5 w-3.5" />
                                                        </Button>
                                                    </div>
                                                </div>
                                            }
                                        >
                                            <textarea
                                                class="w-full resize-none rounded-control border border-border bg-bg px-2 py-1.5 text-xs text-text"
                                                rows={2}
                                                value={editText()}
                                                aria-label="编辑排队提示词"
                                                onInput={(event) =>
                                                    setEditText(event.currentTarget.value)
                                                }
                                            />
                                            <div class="mt-1.5 flex justify-end gap-1.5">
                                                <Button
                                                    variant="ghost"
                                                    class="px-2 py-1 text-xs"
                                                    onClick={() => setEditingId(null)}
                                                >
                                                    取消
                                                </Button>
                                                <Button
                                                    variant="primary"
                                                    class="px-2 py-1 text-xs"
                                                    disabled={
                                                        queueBusy() ||
                                                        editText().trim().length === 0
                                                    }
                                                    onClick={() => saveEdit(item)}
                                                >
                                                    保存
                                                </Button>
                                            </div>
                                        </Show>
                                    </li>
                                )}
                            </For>
                        </Show>
                    </ul>
                </Show>
            </div>
        </Show>
    );
}
