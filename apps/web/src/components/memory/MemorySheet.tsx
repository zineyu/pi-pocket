import { Dialog } from "@kobalte/core/dialog";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Memory, MemoryScope } from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

export interface MemorySheetProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

export function MemorySheet(props: MemorySheetProps) {
    const queryClient = useQueryClient();
    const [tab, setTab] = createSignal<"approved" | "pending">("approved");
    const [text, setText] = createSignal("");
    const [scope, setScope] = createSignal<MemoryScope>("global");
    const [scopeKey, setScopeKey] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);

    const memories = createQuery(() => ({
        queryKey: ["memory"],
        queryFn: async () => unwrap<Memory[]>(await api.memory.$get()),
        enabled: () => props.open,
    }));
    const shown = createMemo(() =>
        (memories.data ?? []).filter((lesson) => lesson.status === tab()),
    );

    const invalidate = () => queryClient.invalidateQueries({ queryKey: ["memory"] });
    const createMemory = createMutation(() => ({
        mutationFn: async () => {
            const trimmedKey = scopeKey().trim();

            return unwrap<Memory>(
                await api.memory.$post({
                    json: {
                        scope: scope(),
                        text: text(),
                        ...(scope() !== "global"
                            ? scope() === "project" && trimmedKey.length === 0
                                ? { cwd: "." }
                                : { scopeKey: trimmedKey }
                            : {}),
                    },
                }),
            );
        },
        onSuccess() {
            setText("");
            setError(null);
            void invalidate();
        },
        onError(err) {
            setError(describeError(err));
        },
    }));
    const approve = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<Memory>(await api.memory[":id"].approve.$post({ param: { id } })),
        onSuccess() {
            setError(null);
            void invalidate();
        },
        onError(err) {
            setError(describeError(err));
        },
    }));
    const reject = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<{ ok: true }>(await api.memory[":id"].reject.$post({ param: { id } })),
        onSuccess() {
            setError(null);
            void invalidate();
        },
        onError(err) {
            setError(describeError(err));
        },
    }));
    const remove = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<{ ok: true }>(await api.memory[":id"].$delete({ param: { id } })),
        onSuccess() {
            setError(null);
            void invalidate();
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
                <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <Dialog.Content class="flex max-h-[86vh] w-full max-w-2xl flex-col rounded-panel border border-border bg-surface-elevated p-5 shadow-elevated">
                        <div class="flex items-center justify-between gap-3">
                            <div>
                                <Dialog.Title class="text-base font-semibold text-text">
                                    记忆库
                                </Dialog.Title>
                                <Dialog.Description class="mt-1 text-xs text-muted">
                                    项目、全局与会话级别的长期记忆，可在匹配的会话中自动召回。
                                </Dialog.Description>
                            </div>
                            <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
                                关闭
                            </Button>
                        </div>

                        <div class="mt-4 flex gap-1 rounded-control border border-border-subtle bg-bg p-1">
                            <Button
                                variant={tab() === "approved" ? "primary" : "ghost"}
                                class="flex-1 text-xs"
                                onClick={() => setTab("approved")}
                            >
                                已启用
                            </Button>
                            <Button
                                variant={tab() === "pending" ? "primary" : "ghost"}
                                class="flex-1 text-xs"
                                onClick={() => setTab("pending")}
                            >
                                待审批
                            </Button>
                        </div>

                        <form
                            class="mt-4 space-y-2 rounded-md border border-border p-3"
                            onSubmit={(event) => {
                                event.preventDefault();

                                if (text().trim().length > 0) {
                                    createMemory.mutate();
                                }
                            }}
                        >
                            <div class="flex flex-wrap gap-2">
                                <select
                                    aria-label="Memory scope"
                                    class="rounded-md border border-border bg-bg px-2 py-1.5 text-sm text-text"
                                    value={scope()}
                                    onChange={(event) =>
                                        setScope(event.currentTarget.value as MemoryScope)
                                    }
                                >
                                    <option value="global">全局</option>
                                    <option value="project">项目</option>
                                    <option value="session">会话</option>
                                </select>
                                <Show when={scope() !== "global"}>
                                    <input
                                        aria-label="Scope key"
                                        class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1.5 text-sm text-text"
                                        placeholder={
                                            scope() === "project" ? "目录（可选）" : "会话 ID"
                                        }
                                        value={scopeKey()}
                                        onInput={(event) => setScopeKey(event.currentTarget.value)}
                                    />
                                </Show>
                            </div>
                            <textarea
                                aria-label="New memory text"
                                class="min-h-16 w-full rounded-md border border-border bg-bg px-2 py-1.5 text-sm text-text"
                                placeholder="需要记住什么内容？"
                                value={text()}
                                onInput={(event) => setText(event.currentTarget.value)}
                            />
                            <div class="flex items-center justify-between gap-2">
                                <Show when={error()}>
                                    {(message) => (
                                        <p role="alert" class="text-xs text-danger">
                                            {message()}
                                        </p>
                                    )}
                                </Show>
                                <Button
                                    type="submit"
                                    variant="primary"
                                    class="ml-auto"
                                    disabled={createMemory.isPending || text().trim().length === 0}
                                >
                                    添加记忆
                                </Button>
                            </div>
                        </form>

                        <div class="mt-4 min-h-0 flex-1 overflow-y-auto">
                            <Show
                                when={shown().length > 0}
                                fallback={
                                    <p class="rounded-md border border-dashed border-border p-4 text-sm text-muted">
                                        {tab() === "pending"
                                            ? "暂无待审批的记忆。"
                                            : "暂无已启用的记忆。"}
                                    </p>
                                }
                            >
                                <ul class="space-y-2">
                                    <For each={shown()}>
                                        {(lesson) => (
                                            <li class="rounded-md border border-border bg-bg p-3">
                                                <p class="text-sm text-text">{lesson.text}</p>
                                                <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
                                                    <span class="text-xs text-muted">
                                                        {lesson.scope}
                                                        {lesson.scopeKey
                                                            ? ` · ${lesson.scopeKey}`
                                                            : ""}
                                                    </span>
                                                    <div class="flex gap-1">
                                                        <Show when={lesson.status === "pending"}>
                                                            <Button
                                                                variant="primary"
                                                                class="px-2 py-1 text-xs"
                                                                disabled={approve.isPending}
                                                                onClick={() =>
                                                                    approve.mutate(lesson.id)
                                                                }
                                                            >
                                                                批准
                                                            </Button>
                                                            <Button
                                                                variant="ghost"
                                                                class="px-2 py-1 text-xs"
                                                                disabled={reject.isPending}
                                                                onClick={() =>
                                                                    reject.mutate(lesson.id)
                                                                }
                                                            >
                                                                拒绝
                                                            </Button>
                                                        </Show>
                                                        <Show when={lesson.status === "approved"}>
                                                            <Button
                                                                variant="ghost"
                                                                class="px-2 py-1 text-xs"
                                                                disabled={remove.isPending}
                                                                onClick={() =>
                                                                    remove.mutate(lesson.id)
                                                                }
                                                            >
                                                                移除
                                                            </Button>
                                                        </Show>
                                                    </div>
                                                </div>
                                            </li>
                                        )}
                                    </For>
                                </ul>
                            </Show>
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
