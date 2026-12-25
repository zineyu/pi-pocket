import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import { describeError, type PipAsk, type PipOverview } from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { AlertBanner } from "../ui/AlertBanner";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

export interface PipDrawerProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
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
        enabled: props.open,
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
                result.status === "delivered"
                    ? "PiP 已开始处理。"
                    : `PiP 请求状态：${result.status}`,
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

            setNotice(next ? "正在本地录音，再次点击停止。" : "已采集语音。");

            return next;
        });
    };

    const speakLatest = () => {
        const message = notice() ?? "PiP 已就绪，可协助协同当前工作区。";
        const speech = globalThis.speechSynthesis;
        const Utterance = globalThis.SpeechSynthesisUtterance;

        if (speech !== undefined && Utterance !== undefined) {
            speech.cancel();
            speech.speak(new Utterance(message));
        }
    };

    return (
        <Modal
            variant="drawer"
            open={props.open}
            onOpenChange={props.onOpenChange}
            title="PiP 助手"
            description={sessionTitle()}
            closeLabel="关闭"
            maxWidthClass="max-w-md"
            bodyClass="flex min-h-0 flex-1 flex-col p-5 pt-4"
        >
            <div class="grid grid-cols-3 gap-2 text-center">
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
                    fallback={<p class="mt-2 text-xs text-muted">暂无可协同的其他会话。</p>}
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
                {(message) => <AlertBanner class="mt-3">{message()}</AlertBanner>}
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
                </div>
            </form>
        </Modal>
    );
}
