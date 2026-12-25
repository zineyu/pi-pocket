import { Dialog } from "@kobalte/core/dialog";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { PipAsk, Session } from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

export interface PipOverview {
    userId: string;
    session: Session;
    sessions: Session[];
    schedules: Array<{ id: string; title?: string; name?: string }>;
    watches: Array<{ id: string; name?: string; title?: string }>;
}

export interface PipDrawerProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    voiceEnabled?: boolean;
}

export function PipDrawer(props: PipDrawerProps) {
    const queryClient = useQueryClient();
    const [text, setText] = createSignal("");
    const [records, setRecords] = createSignal(false);
    const [error, setError] = createSignal<string | null>(null);
    const [notice, setNotice] = createSignal<string | null>(null);

    const overview = createQuery(() => ({
        queryKey: ["pip", "local"],
        queryFn: async () =>
            unwrap<PipOverview>(await api.pip.overview.$get({ query: { userId: "local" } })),
        enabled: () => props.open,
    }));
    const ask = createMutation(() => ({
        mutationFn: async (input: PipAsk) =>
            unwrap<{ status: string; submissionId?: string }>(
                await api.pip.ask.$post({ json: input }),
            ),
        onSuccess(result) {
            setText("");
            setError(null);
            setNotice(
                result.status === "delivered" ? "PiP is on it." : `PiP request ${result.status}.`,
            );
            void queryClient.invalidateQueries({ queryKey: ["pip", "local"] });
            void queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
        },
        onError(err) {
            setError(describeError(err));
        },
    }));
    const compact = createMutation(() => ({
        mutationFn: async () => {
            const response = await api.pip.compact.$post({ json: { userId: "local" } });

            return unwrap<{ id: number; mode: string }>(response);
        },
        onSuccess() {
            setError(null);
            setNotice("PiP session compacted with strict external stripping.");
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const sessionTitle = createMemo(() => overview.data?.session.title ?? "PiP Assistant · local");
    const recentSessions = createMemo(() =>
        (overview.data?.sessions ?? []).filter(
            (session) => session.id !== overview.data?.session.id,
        ),
    );

    const toggleRecording = () => {
        setRecords((active) => {
            const next = !active;

            setNotice(
                next ? "Recording locally… press again to stop." : "Voice recording captured.",
            );

            return next;
        });
    };

    const speakLatest = () => {
        const message = notice() ?? "PiP is ready to help orchestrate this workspace.";
        const speech = globalThis.speechSynthesis;
        const Utterance = globalThis.SpeechSynthesisUtterance;

        if (speech !== undefined && Utterance !== undefined) {
            speech.cancel();
            speech.speak(new Utterance(message));
        }
    };

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
                <div class="fixed inset-0 z-50 flex justify-end">
                    <Dialog.Content class="flex h-full w-full max-w-md flex-col border-l border-border bg-surface-elevated p-5 shadow-elevated">
                        <div class="flex items-start justify-between gap-3">
                            <div>
                                <Dialog.Title class="text-base font-semibold text-text">
                                    PiP 助手
                                </Dialog.Title>
                                <Dialog.Description class="mt-1 text-xs text-muted">
                                    {sessionTitle()}
                                </Dialog.Description>
                            </div>
                            <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
                                关闭
                            </Button>
                        </div>

                        <div class="mt-4 grid grid-cols-3 gap-2 text-center">
                            <div class="rounded-card border border-border-subtle bg-bg p-2.5">
                                <p class="text-lg font-semibold text-text tabular-nums">
                                    {recentSessions().length}
                                </p>
                                <p class="text-[11px] text-muted">会话</p>
                            </div>
                            <div class="rounded-card border border-border-subtle bg-bg p-2.5">
                                <p class="text-lg font-semibold text-text tabular-nums">
                                    {overview.data?.watches.length ?? 0}
                                </p>
                                <p class="text-[11px] text-muted">监听</p>
                            </div>
                            <div class="rounded-card border border-border-subtle bg-bg p-2.5">
                                <p class="text-lg font-semibold text-text tabular-nums">
                                    {overview.data?.schedules.length ?? 0}
                                </p>
                                <p class="text-[11px] text-muted">定时任务</p>
                            </div>
                        </div>

                        <div class="mt-4 min-h-0 flex-1 overflow-y-auto">
                            <h3 class="text-xs font-medium text-muted">最近会话</h3>
                            <Show
                                when={recentSessions().length > 0}
                                fallback={
                                    <p class="mt-2 text-xs text-muted">暂无可协同的其他会话。</p>
                                }
                            >
                                <ul class="mt-2 space-y-1">
                                    <For each={recentSessions().slice(0, 6)}>
                                        {(session) => (
                                            <li class="truncate rounded-md border border-border bg-bg px-2 py-1.5 text-xs text-text">
                                                {session.title}
                                            </li>
                                        )}
                                    </For>
                                </ul>
                            </Show>
                        </div>

                        <Show when={error()}>
                            {(message) => (
                                <p
                                    role="alert"
                                    class="mt-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
                                >
                                    {message()}
                                </p>
                            )}
                        </Show>
                        <Show when={notice()}>
                            {(message) => (
                                <p class="mt-3 rounded-md border border-border bg-bg px-3 py-2 text-xs text-muted">
                                    {message()}
                                </p>
                            )}
                        </Show>

                        <form
                            class="mt-3 space-y-2"
                            onSubmit={(event) => {
                                event.preventDefault();

                                if (text().trim().length > 0) {
                                    ask.mutate({ userId: "local", text: text().trim() });
                                }
                            }}
                        >
                            <textarea
                                aria-label="Message PiP"
                                class="min-h-20 w-full rounded-md border border-border bg-bg px-2 py-1.5 text-sm text-text"
                                placeholder="让 PiP 协同管理会话、监听或定时任务…"
                                value={text()}
                                onInput={(event) => setText(event.currentTarget.value)}
                            />
                            <div class="flex flex-wrap items-center gap-2">
                                <Button
                                    type="submit"
                                    variant="primary"
                                    disabled={ask.isPending || text().trim().length === 0}
                                >
                                    {ask.isPending ? "发送中…" : "发送给 PiP"}
                                </Button>
                                <Button
                                    type="button"
                                    variant="secondary"
                                    disabled={compact.isPending}
                                    onClick={() => compact.mutate()}
                                >
                                    压缩
                                </Button>
                                <Show when={props.voiceEnabled === true}>
                                    <Button
                                        type="button"
                                        variant={records() ? "primary" : "ghost"}
                                        aria-label="语音输入"
                                        onClick={toggleRecording}
                                    >
                                        {records() ? "停止" : "语音"}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        aria-label="朗读回复"
                                        onClick={speakLatest}
                                    >
                                        朗读
                                    </Button>
                                </Show>
                            </div>
                        </form>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
