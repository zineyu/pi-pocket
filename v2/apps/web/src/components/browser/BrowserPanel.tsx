import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { CHANNEL_BROWSER_FRAME, type BrowserState } from "@pi-pocket/shared";
import { Loader2, RefreshCw, Send, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { subscribeBinary } from "../../lib/ws";
import { Button } from "../ui/Button";

export interface BrowserPanelProps {
    sessionId: string;
}

export function BrowserPanel(props: BrowserPanelProps) {
    const queryClient = useQueryClient();
    let canvas: HTMLCanvasElement | undefined;
    const [address, setAddress] = createSignal("");
    const [keyText, setKeyText] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);
    const [frameCount, setFrameCount] = createSignal(0);

    const browserQuery = createQuery(() => ({
        queryKey: ["browser", props.sessionId],
        queryFn: async () =>
            unwrap<BrowserState>(
                await api.sessions[":id"].browser.$get({
                    param: { id: props.sessionId },
                }),
            ),
        refetchInterval: 2000,
    }));

    const serversQuery = createQuery(() => ({
        queryKey: ["browser-local-servers"],
        queryFn: async () =>
            unwrap<Array<{ port: number; url: string; title: string }>>(
                await api.browser["local-servers"].$get(),
            ),
        refetchInterval: 10_000,
    }));

    const state = () => browserQuery.data;

    const invalidate = () => {
        void queryClient.invalidateQueries({ queryKey: ["browser", props.sessionId] });
    };

    const openMutation = createMutation(() => ({
        mutationFn: async (url: string) =>
            unwrap<BrowserState>(
                await api.sessions[":id"].browser.open.$post({
                    param: { id: props.sessionId },
                    json: { url: url.trim() || "about:blank", viewport: "desktop" },
                }),
            ),
        onSuccess(next) {
            setError(null);
            setAddress(next.url);
            invalidate();
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const navigateMutation = createMutation(() => ({
        mutationFn: async (url: string) =>
            unwrap<BrowserState>(
                await api.sessions[":id"].browser.navigate.$post({
                    param: { id: props.sessionId },
                    json: { url },
                }),
            ),
        onSuccess(next) {
            setError(null);
            setAddress(next.url);
            invalidate();
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const clickMutation = createMutation(() => ({
        mutationFn: async (point: { x: number; y: number }) =>
            unwrap<BrowserState>(
                await api.sessions[":id"].browser.click.$post({
                    param: { id: props.sessionId },
                    json: point,
                }),
            ),
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const keyMutation = createMutation(() => ({
        mutationFn: async (text: string) =>
            unwrap<BrowserState>(
                await api.sessions[":id"].browser.key.$post({
                    param: { id: props.sessionId },
                    json: { text },
                }),
            ),
        onSuccess() {
            setError(null);
            setKeyText("");
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const closeMutation = createMutation(() => ({
        mutationFn: async () =>
            unwrap<BrowserState>(
                await api.sessions[":id"].browser.close.$post({
                    param: { id: props.sessionId },
                }),
            ),
        onSuccess() {
            setError(null);
            setFrameCount(0);
            invalidate();
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const drawFrame = async (payload: Uint8Array, current: BrowserState) => {
        const target = canvas;

        if (target === undefined || !current.active) {
            return;
        }

        const context = target.getContext("2d");

        if (context === null) {
            return;
        }

        const blob = new Blob([payload as unknown as BlobPart], { type: "image/jpeg" });
        const url = URL.createObjectURL(blob);

        try {
            const image = new Image();

            await new Promise<void>((resolve, reject) => {
                image.onload = () => resolve();
                image.onerror = () => reject(new Error("Could not decode browser frame"));
                image.src = url;
            });

            const viewport = current.viewport;

            if (viewport !== null) {
                target.width = viewport.width;
                target.height = viewport.height;
            }

            context.drawImage(image, 0, 0, target.width, target.height);
            setFrameCount((count) => count + 1);
        } catch {
            // A single malformed frame must not break the panel.
        } finally {
            URL.revokeObjectURL(url);
        }
    };

    onMount(() => {
        const remove = subscribeBinary(CHANNEL_BROWSER_FRAME, (frame) => {
            const current = state();

            if (current === undefined || current.streamId !== frame.streamId) {
                return;
            }

            void drawFrame(frame.payload, current);
        });

        onCleanup(remove);
    });

    createEffect(() => {
        const current = state();

        if (current !== undefined && current.active && address() === "") {
            setAddress(current.url);
        }
    });

    const onSubmitAddress = (event: Event) => {
        event.preventDefault();
        const current = state();

        if (current?.active) {
            navigateMutation.mutate(address());
        } else {
            openMutation.mutate(address());
        }
    };

    const onCanvasClick = (event: MouseEvent) => {
        const current = state();
        const target = canvas;

        if (current === undefined || target === undefined) {
            return;
        }

        const rect = target.getBoundingClientRect();

        if (rect.width <= 0 || rect.height <= 0) {
            return;
        }

        const viewport = current.viewport;
        const width = viewport?.width ?? rect.width;
        const height = viewport?.height ?? rect.height;
        const x = Math.round(((event.clientX - rect.left) / rect.width) * width);
        const y = Math.round(((event.clientY - rect.top) / rect.height) * height);

        clickMutation.mutate({ x, y });
    };

    return (
        <div class="flex min-h-0 flex-1 flex-col gap-2 p-2 text-xs">
            <form class="flex items-center gap-1" onSubmit={onSubmitAddress}>
                <input
                    value={address()}
                    onInput={(event) => setAddress(event.currentTarget.value)}
                    placeholder="http://localhost:3000"
                    class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1 text-xs text-text outline-none focus:border-accent"
                />
                <Button
                    type="submit"
                    variant="secondary"
                    class="px-2 py-1 text-xs"
                    disabled={openMutation.isPending || navigateMutation.isPending}
                >
                    {state()?.active ? "Go" : "Open"}
                </Button>
                <Show when={state()?.active}>
                    <Button
                        variant="ghost"
                        class="p-1 text-danger"
                        aria-label="Close browser"
                        disabled={closeMutation.isPending}
                        onClick={() => closeMutation.mutate()}
                    >
                        <X class="h-3.5 w-3.5" />
                    </Button>
                </Show>
            </form>

            <Show when={error()}>
                <p
                    role="alert"
                    class="rounded-md border border-danger/40 bg-danger/10 px-2 py-1 text-danger"
                >
                    {error()}
                </p>
            </Show>

            <Show
                when={state()?.active}
                fallback={
                    <div class="flex flex-1 flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border p-4 text-center text-muted">
                        <p>Open a local or remote page in the headless browser.</p>
                        <Show when={serversQuery.data && serversQuery.data.length > 0}>
                            <div class="flex flex-wrap justify-center gap-1.5">
                                <For each={serversQuery.data ?? []}>
                                    {(server) => (
                                        <button
                                            type="button"
                                            class="rounded border border-border bg-bg px-2 py-1 text-[11px] text-text hover:border-accent"
                                            onClick={() => openMutation.mutate(server.url)}
                                        >
                                            {server.title || `Port ${server.port}`}
                                        </button>
                                    )}
                                </For>
                            </div>
                        </Show>
                    </div>
                }
            >
                <div class="relative flex-1 overflow-auto rounded-md border border-border bg-black">
                    <canvas
                        ref={canvas}
                        class="block h-auto w-full cursor-crosshair"
                        tabIndex={0}
                        onClick={onCanvasClick}
                    />
                    <div class="pointer-events-none absolute right-1.5 top-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white">
                        {state()?.viewport?.width}×{state()?.viewport?.height} · frame{" "}
                        {frameCount()}
                    </div>
                </div>

                <div class="flex items-center gap-1">
                    <input
                        value={keyText()}
                        onInput={(event) => setKeyText(event.currentTarget.value)}
                        placeholder="Type text into page…"
                        class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2 py-1 text-xs text-text outline-none focus:border-accent"
                    />
                    <Button
                        variant="secondary"
                        class="gap-1 px-2 py-1 text-xs"
                        disabled={keyText().trim().length === 0 || keyMutation.isPending}
                        onClick={() => keyMutation.mutate(keyText())}
                    >
                        <Send class="h-3.5 w-3.5" />
                        Key
                    </Button>
                    <Button
                        variant="ghost"
                        class="p-1"
                        aria-label="Refresh browser state"
                        onClick={() => void browserQuery.refetch()}
                    >
                        <RefreshCw class="h-3.5 w-3.5" />
                    </Button>
                </div>

                <Show when={(serversQuery.data?.length ?? 0) > 0}>
                    <div class="flex flex-wrap gap-1">
                        <For each={serversQuery.data ?? []}>
                            {(server) => (
                                <button
                                    type="button"
                                    class="rounded border border-border bg-bg px-1.5 py-0.5 text-[10px] text-muted hover:border-accent hover:text-text"
                                    onClick={() => navigateMutation.mutate(server.url)}
                                >
                                    {server.title || `localhost:${server.port}`}
                                </button>
                            )}
                        </For>
                    </div>
                </Show>

                <div class="max-h-28 overflow-y-auto rounded-md border border-border bg-bg p-1.5 font-mono text-[10px]">
                    <For
                        each={state()?.console ?? []}
                        fallback={<p class="text-muted">No console output.</p>}
                    >
                        {(entry) => (
                            <p class="truncate text-text">
                                <span class="text-muted">[{entry.level}]</span> {entry.text}
                            </p>
                        )}
                    </For>
                </div>
                <Show when={openMutation.isPending || navigateMutation.isPending}>
                    <div class="flex items-center gap-1.5 text-[11px] text-muted">
                        <Loader2 class="h-3 w-3 animate-spin" />
                        Talking to browser…
                    </div>
                </Show>
            </Show>
        </div>
    );
}
