import {
    createEffect,
    createMemo,
    createSignal,
    For,
    on,
    onCleanup,
    onMount,
    Show,
} from "solid-js";
import {
    elementScroll,
    observeElementOffset,
    observeElementRect,
    Virtualizer,
    type VirtualItem,
} from "@tanstack/solid-virtual";
import type { Message } from "@pi-pocket/shared";
import { ArrowDown, Loader2 } from "lucide-solid";
import type { StreamState } from "../../lib/streams";
import { MarkdownContent } from "./MarkdownContent";
import { MessageBlock, type ToolPair } from "./MessageBlock";

const PAGE_SIZE = 40;
const BOTTOM_THRESHOLD_PX = 48;

export interface TranscriptProps {
    sessionId: string;
    messages: Message[];
    stream: () => StreamState | undefined;
    running: () => boolean;
    error: () => string | null;
}

function StreamingBubble(props: { stream: () => StreamState | undefined; running: () => boolean }) {
    const state = () => props.stream();
    const toolEntries = () =>
        Object.entries(state()?.toolCalls ?? {}).sort(
            ([left], [right]) => Number(left) - Number(right),
        );
    const hasContent = () => {
        const current = state();

        return (
            current !== undefined &&
            (current.text.length > 0 ||
                current.thinking.length > 0 ||
                Object.keys(current.toolCalls).length > 0)
        );
    };

    return (
        <Show when={props.running() || hasContent()}>
            <article
                class="my-3 rounded-xl border border-border bg-surface px-4 py-3"
                data-streaming="true"
            >
                <Show when={state()?.thinking}>
                    <details
                        class="mb-2 rounded-md border border-border bg-surface-subtle/60 px-3 py-2"
                        open
                    >
                        <summary class="cursor-pointer text-xs font-medium text-muted">
                            Thinking
                        </summary>
                        <pre class="mt-2 whitespace-pre-wrap font-sans text-xs leading-relaxed text-muted">
                            {state()?.thinking}
                        </pre>
                    </details>
                </Show>
                <Show when={state()?.text}>
                    <MarkdownContent text={state()?.text ?? ""} />
                </Show>
                <Show when={toolEntries().length > 0}>
                    <div class="mt-2 space-y-1">
                        <For each={toolEntries()}>
                            {([index, partial]) => (
                                <div class="rounded-md border border-border bg-surface-subtle px-2.5 py-1.5">
                                    <p class="text-[11px] uppercase tracking-wide text-muted">
                                        Tool call {index}
                                    </p>
                                    <pre class="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-xs text-text">
                                        {partial}
                                    </pre>
                                </div>
                            )}
                        </For>
                    </div>
                </Show>
                <Show when={props.running() && !hasContent()}>
                    <span class="inline-flex items-center gap-2 text-xs text-muted">
                        <Loader2 class="h-3.5 w-3.5 animate-spin" />
                        Waiting for model…
                    </span>
                </Show>
            </article>
        </Show>
    );
}

export function Transcript(props: TranscriptProps) {
    const [scrollEl, setScrollEl] = createSignal<HTMLDivElement | null>(null);
    const [visibleCount, setVisibleCount] = createSignal(PAGE_SIZE);
    const [pinned, setPinned] = createSignal(true);
    let frame: number | undefined;

    createEffect(
        on(
            () => props.sessionId,
            () => {
                setVisibleCount(PAGE_SIZE);
                setPinned(true);
            },
            { defer: true },
        ),
    );

    const visible = createMemo(() => {
        const all = props.messages;
        const count = Math.max(0, all.length - visibleCount());

        return all.slice(count);
    });
    const hasOlder = createMemo(() => props.messages.length > visible().length);
    const toolPairs = createMemo(() => {
        const map = new Map<string, ToolPair>();

        for (const message of props.messages) {
            for (const block of message.content) {
                if (block.type === "toolCall") {
                    const pair = map.get(block.id) ?? {};

                    map.set(block.id, {
                        ...pair,
                        call: message,
                        callBlock: block,
                    });
                } else if (block.type === "toolResult") {
                    const pair = map.get(block.toolCallId) ?? {};

                    map.set(block.toolCallId, {
                        ...pair,
                        result: message,
                        resultBlock: block,
                    });
                }
            }
        }

        return map;
    });

    const [virtualRows, setVirtualRows] = createSignal<VirtualItem[]>([]);
    const [totalSize, setTotalSize] = createSignal(0);
    const [virtualizer, setVirtualizer] = createSignal<Virtualizer<HTMLDivElement, Element>>();
    const buildOptions = (element: HTMLDivElement) => ({
        get count() {
            return visible().length;
        },
        getScrollElement: () => element,
        estimateSize: () => 140,
        overscan: 6,
        getItemKey: (index: number) => visible()[index]?.id ?? index,
        observeElementRect,
        observeElementOffset,
        scrollToFn: elementScroll,
        onChange: (current: Virtualizer<HTMLDivElement, Element>) => {
            setVirtualRows([...current.getVirtualItems()]);
            setTotalSize(current.getTotalSize());
        },
    });

    onMount(() => {
        const element = scrollEl();

        if (!element) {
            return;
        }

        const instance = new Virtualizer<HTMLDivElement, Element>(buildOptions(element));
        const cleanup = instance._didMount();

        instance._willUpdate();
        instance.measure({ keepMeasured: true });
        setVirtualizer(instance);
        setVirtualRows([...instance.getVirtualItems()]);
        setTotalSize(instance.getTotalSize());
        onCleanup(cleanup);
    });

    createEffect(() => {
        const instance = virtualizer();
        const element = scrollEl();

        if (!instance || !element) {
            return;
        }

        instance.setOptions(buildOptions(element));
        instance.measure({ keepMeasured: true });
    });

    const scrollToBottom = () => {
        if (!pinned()) {
            return;
        }

        if (frame !== undefined) {
            cancelAnimationFrame(frame);
        }

        frame = requestAnimationFrame(() => {
            frame = undefined;
            const el = scrollEl();

            if (el && pinned()) {
                el.scrollTop = el.scrollHeight;
            }
        });
    };

    createEffect(() => {
        void props.messages.length;
        void visible().length;
        void props.stream()?.text;
        void props.stream()?.thinking;
        void props.stream()?.toolCalls;
        void totalSize();
        void scrollEl();
        scrollToBottom();
    });

    onCleanup(() => {
        if (frame !== undefined) {
            cancelAnimationFrame(frame);
        }
    });

    const handleScroll = () => {
        const el = scrollEl();

        if (!el) {
            return;
        }

        const distance = el.scrollHeight - el.scrollTop - el.clientHeight;

        setPinned(distance <= BOTTOM_THRESHOLD_PX);
    };

    const loadOlder = () => {
        const el = scrollEl();
        const previousHeight = el?.scrollHeight ?? 0;
        const previousTop = el?.scrollTop ?? 0;

        setVisibleCount((count) => count + PAGE_SIZE);
        requestAnimationFrame(() => {
            const node = scrollEl();

            if (!node || pinned()) {
                return;
            }

            node.scrollTop = node.scrollHeight - previousHeight + previousTop;
        });
    };

    const jumpToLatest = () => {
        setPinned(true);
        scrollToBottom();
    };

    return (
        <div class="relative flex min-h-0 flex-1 flex-col">
            <div
                ref={(el) => setScrollEl(el)}
                class="min-h-0 flex-1 overflow-y-auto"
                onScroll={handleScroll}
            >
                <div class="mx-auto w-full max-w-3xl px-4 py-5">
                    <Show when={hasOlder()}>
                        <div class="mb-3 flex justify-center">
                            <button
                                type="button"
                                class="rounded-full border border-border bg-surface px-3 py-1 text-xs text-muted transition hover:text-text"
                                onClick={loadOlder}
                            >
                                Load older messages ({props.messages.length - visible().length}{" "}
                                more)
                            </button>
                        </div>
                    </Show>

                    <Show
                        when={props.messages.length > 0}
                        fallback={
                            <Show when={!props.running()}>
                                <div class="flex min-h-40 items-center justify-center">
                                    <p class="max-w-sm text-center text-sm text-muted">
                                        No messages yet. Send a prompt below to start the agent.
                                    </p>
                                </div>
                            </Show>
                        }
                    >
                        <div class="relative w-full" style={{ height: `${totalSize()}px` }}>
                            <For each={virtualRows()}>
                                {(virtualRow) => {
                                    const message = () => visible()[virtualRow.index];

                                    return (
                                        <div
                                            ref={(el) => virtualizer()?.measureElement(el)}
                                            data-index={virtualRow.index}
                                            class="absolute top-0 left-0 w-full"
                                            style={{
                                                transform: `translateY(${virtualRow.start}px)`,
                                            }}
                                        >
                                            <Show when={message()}>
                                                {(current) => (
                                                    <MessageBlock
                                                        message={current()}
                                                        toolPair={(id) => toolPairs().get(id)}
                                                    />
                                                )}
                                            </Show>
                                        </div>
                                    );
                                }}
                            </For>
                        </div>
                    </Show>

                    <StreamingBubble stream={props.stream} running={props.running} />

                    <Show when={props.error()}>
                        <div
                            role="alert"
                            class="mt-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger"
                        >
                            {props.error()}
                        </div>
                    </Show>
                </div>
            </div>

            <Show when={!pinned()}>
                <button
                    type="button"
                    class="absolute bottom-4 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-medium text-text shadow-lg hover:border-accent"
                    onClick={jumpToLatest}
                >
                    <ArrowDown class="h-3.5 w-3.5" />
                    Jump to latest
                </button>
            </Show>
        </div>
    );
}
