import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import {
    describeError,
    type BackgroundJob,
    type BackgroundJobStatus,
    type BackgroundOutput,
} from "@pi-pocket/shared";
import { ArrowLeft, Loader2, Play, Square, Terminal } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { AlertBanner } from "../ui/AlertBanner";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

const JOB_STATUS_LABELS: Record<BackgroundJobStatus, string> = {
    running: "运行中",
    completed: "已完成",
    failed: "失败",
    stopped: "已停止",
    timed_out: "已超时",
};

function jobStatusLabel(status: BackgroundJobStatus): string {
    return JOB_STATUS_LABELS[status] ?? status;
}

export interface BackgroundJobsProps {
    sessionId: string;
}

export function BackgroundJobs(props: BackgroundJobsProps) {
    const queryClient = useQueryClient();
    const [open, setOpen] = createSignal(false);
    const [selectedId, setSelectedId] = createSignal<string | null>(null);
    const [command, setCommand] = createSignal("");
    const [actionError, setActionError] = createSignal<string | null>(null);

    const jobsQuery = createQuery(() => ({
        queryKey: queryKeys.background(props.sessionId),
        queryFn: async () =>
            unwrap<BackgroundJob[]>(
                await api.sessions[":id"].background.$get({
                    param: { id: props.sessionId },
                }),
            ),
        enabled: open(),
    }));

    const jobs = createMemo<BackgroundJob[]>(() => jobsQuery.data ?? []);
    const selectedJob = createMemo<BackgroundJob | undefined>(() =>
        jobs().find((job) => job.id === selectedId()),
    );

    const outputQuery = createQuery(() => ({
        queryKey: queryKeys.backgroundOutput(props.sessionId, selectedId() ?? ""),
        queryFn: async () =>
            unwrap<BackgroundOutput>(
                await api.sessions[":id"].background[":jobId"].output.$get({
                    param: { id: props.sessionId, jobId: selectedId() ?? "" },
                }),
            ),
        enabled: selectedId() !== null,
    }));

    const startMutation = createMutation(() => ({
        mutationFn: async (text: string) =>
            unwrap<BackgroundJob>(
                await api.sessions[":id"].background.$post({
                    param: { id: props.sessionId },
                    json: { command: text },
                }),
            ),
        onSuccess(job) {
            setActionError(null);
            setCommand("");
            setSelectedId(job.id);
            void queryClient.invalidateQueries({ queryKey: queryKeys.background(props.sessionId) });
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    const stopMutation = createMutation(() => ({
        mutationFn: async (jobId: string) =>
            unwrap<BackgroundJob>(
                await api.sessions[":id"].background[":jobId"].stop.$post({
                    param: { id: props.sessionId, jobId },
                }),
            ),
        onSuccess(job) {
            setActionError(null);
            void queryClient.invalidateQueries({ queryKey: queryKeys.background(props.sessionId) });
            void queryClient.invalidateQueries({
                queryKey: queryKeys.backgroundOutput(props.sessionId, job.id),
            });
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    return (
        <>
            <Button
                variant="ghost"
                class="gap-1 px-1.5 py-1 text-xs"
                aria-label="后台任务"
                onClick={() => setOpen(true)}
            >
                <Terminal class="h-3.5 w-3.5" />
                任务
            </Button>
            <Modal
                open={open()}
                onOpenChange={(next) => {
                    setOpen(next);

                    if (!next) {
                        setSelectedId(null);
                        setActionError(null);
                    }
                }}
                title={
                    selectedJob()
                        ? selectedJob()!.status === "running"
                            ? "运行中的任务"
                            : "后台任务"
                        : "后台任务"
                }
                description={selectedJob()?.command ?? "长时间运行的命令及实时输出尾部。"}
                closeLabel="关闭后台任务"
                maxWidthClass="max-w-xl"
                bodyClass="min-h-0 flex-1 overflow-y-auto p-3"
            >
                <Show when={selectedId() !== null}>
                    <button
                        type="button"
                        class="mb-2 inline-flex cursor-pointer items-center gap-1 rounded-control px-2 py-1 text-xs text-muted hover:bg-surface-subtle hover:text-text"
                        aria-label="返回后台任务列表"
                        onClick={() => setSelectedId(null)}
                    >
                        <ArrowLeft class="h-3.5 w-3.5" />
                        返回列表
                    </button>
                </Show>

                <Show when={actionError()}>
                    <AlertBanner class="mb-2">{actionError()}</AlertBanner>
                </Show>

                <Show
                    when={selectedId() === null}
                    fallback={
                        <Show
                            when={selectedJob()}
                            fallback={
                                <div class="flex items-center gap-2 text-xs text-muted">
                                    <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                    正在加载输出…
                                </div>
                            }
                        >
                            {(job) => (
                                <div class="flex min-h-full flex-col gap-2">
                                    <div class="flex flex-wrap items-center gap-2 text-xs text-muted">
                                        <span class="rounded-full border border-border px-2 py-0.5">
                                            {jobStatusLabel(job().status)}
                                        </span>
                                        <Show when={job().exitCode !== null}>
                                            <span>退出码 {job().exitCode}</span>
                                        </Show>
                                        <Show when={job().status === "running"}>
                                            <Button
                                                variant="danger"
                                                class="ml-auto gap-1 px-2 py-1 text-xs"
                                                disabled={stopMutation.isPending}
                                                onClick={() => stopMutation.mutate(job().id)}
                                            >
                                                <Square class="h-3 w-3" />
                                                停止
                                            </Button>
                                        </Show>
                                    </div>
                                    <pre class="min-h-40 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-bg p-2.5 font-mono text-[11px] text-text">
                                        {outputQuery.data?.output ?? ""}
                                    </pre>
                                    <Show when={outputQuery.data?.clipped}>
                                        <p class="text-[11px] text-muted">
                                            输出已截断，仅保留最新尾部内容。
                                        </p>
                                    </Show>
                                </div>
                            )}
                        </Show>
                    }
                >
                    <div class="mb-3 flex items-center gap-1.5">
                        <input
                            type="text"
                            value={command()}
                            onInput={(event) => setCommand(event.currentTarget.value)}
                            placeholder="输入要在后台运行的命令…"
                            class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text"
                        />
                        <Button
                            variant="secondary"
                            class="gap-1 px-2 py-1.5 text-xs"
                            disabled={command().trim().length === 0 || startMutation.isPending}
                            onClick={() => startMutation.mutate(command().trim())}
                        >
                            <Play class="h-3.5 w-3.5" />
                            运行
                        </Button>
                    </div>

                    <Show
                        when={!jobsQuery.isPending}
                        fallback={
                            <div class="flex items-center gap-2 p-2 text-xs text-muted">
                                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                正在加载任务…
                            </div>
                        }
                    >
                        <For
                            each={jobs()}
                            fallback={<p class="p-2 text-xs text-muted">暂无后台任务。</p>}
                        >
                            {(job) => (
                                <button
                                    type="button"
                                    class="mb-1.5 flex w-full items-center gap-2 rounded-md border border-border bg-bg px-2.5 py-2 text-left hover:border-accent"
                                    onClick={() => setSelectedId(job.id)}
                                >
                                    <Terminal class="h-3.5 w-3.5 shrink-0 text-accent" />
                                    <span class="min-w-0 flex-1">
                                        <span class="block truncate font-mono text-xs text-text">
                                            {job.command}
                                        </span>
                                        <span class="mt-0.5 block text-[10px] text-muted">
                                            {jobStatusLabel(job.status)}
                                            {job.exitCode === null
                                                ? ""
                                                : ` · 退出码 ${job.exitCode}`}
                                        </span>
                                    </span>
                                </button>
                            )}
                        </For>
                    </Show>
                </Show>
            </Modal>
        </>
    );
}
