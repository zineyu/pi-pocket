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
                <Dialog.Overlay class="fixed inset-0 z-50 bg-black/40" />
                <div class="fixed inset-0 z-50 flex justify-end">
                    <Dialog.Content class="flex h-full w-full max-w-md flex-col border-l border-border bg-surface p-5 shadow-xl">
                        <div class="flex items-start justify-between gap-3">
                            <div>
                                <Dialog.Title class="text-base font-semibold text-text">
                                    PiP Assistant
                                </Dialog.Title>
                                <Dialog.Description class="mt-1 text-xs text-muted">
                                    {sessionTitle()}
                                </Dialog.Description>
                            </div>
                            <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
                                Close
                            </Button>
                        </div>

                        <div class="mt-4 grid grid-cols-3 gap-2 text-center">
                            <div class="rounded-md border border-border bg-bg p-2">
                                <p class="text-lg font-semibold text-text">
                                    {recentSessions().length}
                                </p>
                                <p class="text-[11px] text-muted">Sessions</p>
                            </div>
                            <div class="rounded-md border border-border bg-bg p-2">
                                <p class="text-lg font-semibold text-text">
                                    {overview.data?.watches.length ?? 0}
                                </p>
                                <p class="text-[11px] text-muted">Watches</p>
                            </div>
                            <div class="rounded-md border border-border bg-bg p-2">
                                <p class="text-lg font-semibold text-text">
                                    {overview.data?.schedules.length ?? 0}
                                </p>
                                <p class="text-[11px] text-muted">Schedules</p>
                            </div>
                        </div>

                        <div class="mt-4 min-h-0 flex-1 overflow-y-auto">
                            <h3 class="text-xs font-medium uppercase tracking-wide text-muted">
                                Recent sessions
                            </h3>
                            <Show
                                when={recentSessions().length > 0}
                                fallback={
                                    <p class="mt-2 text-xs text-muted">
                                        No other sessions to coordinate yet.
                                    </p>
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
                                placeholder="Ask PiP to coordinate sessions, watches or schedules…"
                                value={text()}
                                onInput={(event) => setText(event.currentTarget.value)}
                            />
                            <div class="flex flex-wrap items-center gap-2">
                                <Button
                                    type="submit"
                                    variant="primary"
                                    disabled={ask.isPending || text().trim().length === 0}
                                >
                                    {ask.isPending ? "Sending…" : "Send to PiP"}
                                </Button>
                                <Button
                                    type="button"
                                    variant="secondary"
                                    disabled={compact.isPending}
                                    onClick={() => compact.mutate()}
                                >
                                    Compact
                                </Button>
                                <Show when={props.voiceEnabled === true}>
                                    <Button
                                        type="button"
                                        variant={records() ? "primary" : "ghost"}
                                        aria-label="Record voice"
                                        onClick={toggleRecording}
                                    >
                                        {records() ? "Stop" : "Voice"}
                                    </Button>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        aria-label="Speak reply"
                                        onClick={speakLatest}
                                    >
                                        Speak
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
