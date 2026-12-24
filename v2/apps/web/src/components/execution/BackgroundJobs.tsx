import { Dialog } from "@kobalte/core/dialog";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { BackgroundJob, BackgroundOutput } from "@pi-pocket/shared";
import { ArrowLeft, Loader2, Play, Square, Terminal, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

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
        queryKey: ["background", props.sessionId],
        queryFn: async () =>
            unwrap<BackgroundJob[]>(
                await api.sessions[":id"].background.$get({
                    param: { id: props.sessionId },
                }),
            ),
        enabled: open(),
        refetchInterval: open() ? 2000 : false,
    }));

    const jobs = createMemo<BackgroundJob[]>(() => jobsQuery.data ?? []);
    const selectedJob = createMemo<BackgroundJob | undefined>(() =>
        jobs().find((job) => job.id === selectedId()),
    );

    const outputQuery = createQuery(() => ({
        queryKey: ["background-output", props.sessionId, selectedId()],
        queryFn: async () =>
            unwrap<BackgroundOutput>(
                await api.sessions[":id"].background[":jobId"].output.$get({
                    param: { id: props.sessionId, jobId: selectedId() ?? "" },
                }),
            ),
        enabled: selectedId() !== null,
        refetchInterval: selectedJob()?.status === "running" ? 1000 : false,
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
            void queryClient.invalidateQueries({ queryKey: ["background", props.sessionId] });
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
            void queryClient.invalidateQueries({ queryKey: ["background", props.sessionId] });
            void queryClient.invalidateQueries({
                queryKey: ["background-output", props.sessionId, job.id],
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
                aria-label="Background jobs"
                onClick={() => setOpen(true)}
            >
                <Terminal class="h-3.5 w-3.5" />
                Jobs
            </Button>
            <Dialog
                open={open()}
                onOpenChange={(next) => {
                    setOpen(next);

                    if (!next) {
                        setSelectedId(null);
                        setActionError(null);
                    }
                }}
            >
                <Dialog.Portal>
                    <Dialog.Overlay class="fixed inset-0 z-40 bg-black/45" />
                    <Dialog.Content class="fixed inset-x-4 bottom-4 top-16 z-50 flex flex-col rounded-lg border border-border bg-surface shadow-xl md:inset-x-auto md:right-6 md:w-[32rem]">
                        <div class="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                            <div class="min-w-0">
                                <Dialog.Title class="flex items-center gap-1.5 text-sm font-semibold text-text">
                                    <Show when={selectedId() !== null}>
                                        <button
                                            type="button"
                                            class="rounded p-0.5 text-muted hover:bg-bg hover:text-text"
                                            aria-label="Back to background jobs"
                                            onClick={() => setSelectedId(null)}
                                        >
                                            <ArrowLeft class="h-4 w-4" />
                                        </button>
                                    </Show>
                                    <Show when={selectedJob()} fallback="Background jobs">
                                        {(job) => (
                                            <span class="truncate">
                                                {job().status === "running"
                                                    ? "Running job"
                                                    : "Background job"}
                                            </span>
                                        )}
                                    </Show>
                                </Dialog.Title>
                                <Dialog.Description class="mt-0.5 truncate text-xs text-muted">
                                    {selectedJob()?.command ??
                                        "Long-running commands and their live output tail."}
                                </Dialog.Description>
                            </div>
                            <Dialog.CloseButton
                                class="rounded p-1 text-muted hover:bg-bg hover:text-text"
                                aria-label="Close background jobs"
                            >
                                <X class="h-4 w-4" />
                            </Dialog.CloseButton>
                        </div>

                        <div class="min-h-0 flex-1 overflow-y-auto p-3">
                            <Show when={actionError()}>
                                <p
                                    role="alert"
                                    class="mb-2 rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-xs text-danger"
                                >
                                    {actionError()}
                                </p>
                            </Show>

                            <Show
                                when={selectedId() === null}
                                fallback={
                                    <Show
                                        when={selectedJob()}
                                        fallback={
                                            <div class="flex items-center gap-2 text-xs text-muted">
                                                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                                Loading output…
                                            </div>
                                        }
                                    >
                                        {(job) => (
                                            <div class="flex min-h-full flex-col gap-2">
                                                <div class="flex flex-wrap items-center gap-2 text-xs text-muted">
                                                    <span class="rounded-full border border-border px-2 py-0.5">
                                                        {job().status}
                                                    </span>
                                                    <Show when={job().exitCode !== null}>
                                                        <span>exit {job().exitCode}</span>
                                                    </Show>
                                                    <Show when={job().status === "running"}>
                                                        <Button
                                                            variant="danger"
                                                            class="ml-auto gap-1 px-2 py-1 text-xs"
                                                            disabled={stopMutation.isPending}
                                                            onClick={() =>
                                                                stopMutation.mutate(job().id)
                                                            }
                                                        >
                                                            <Square class="h-3 w-3" />
                                                            Stop
                                                        </Button>
                                                    </Show>
                                                </div>
                                                <pre class="min-h-40 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-bg p-2.5 font-mono text-[11px] text-text">
                                                    {outputQuery.data?.output ?? ""}
                                                </pre>
                                                <Show when={outputQuery.data?.clipped}>
                                                    <p class="text-[11px] text-muted">
                                                        Output tail clipped to the newest bytes.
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
                                        placeholder="Run a background command…"
                                        class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text outline-none focus:border-accent"
                                    />
                                    <Button
                                        variant="secondary"
                                        class="gap-1 px-2 py-1.5 text-xs"
                                        disabled={
                                            command().trim().length === 0 || startMutation.isPending
                                        }
                                        onClick={() => startMutation.mutate(command().trim())}
                                    >
                                        <Play class="h-3.5 w-3.5" />
                                        Run
                                    </Button>
                                </div>

                                <Show
                                    when={!jobsQuery.isPending}
                                    fallback={
                                        <div class="flex items-center gap-2 p-2 text-xs text-muted">
                                            <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                            Loading jobs…
                                        </div>
                                    }
                                >
                                    <For
                                        each={jobs()}
                                        fallback={
                                            <p class="p-2 text-xs text-muted">
                                                No background jobs yet.
                                            </p>
                                        }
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
                                                        {job.status}
                                                        {job.exitCode === null
                                                            ? ""
                                                            : ` · exit ${job.exitCode}`}
                                                    </span>
                                                </span>
                                            </button>
                                        )}
                                    </For>
                                </Show>
                            </Show>
                        </div>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog>
        </>
    );
}
