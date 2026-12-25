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
import { ArrowDown, Sparkles } from "lucide-solid";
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
                class="my-2.5 rounded-card border border-border-subtle bg-surface px-3.5 py-2.5 shadow-card"
                data-streaming="true"
            >
                <Show when={state()?.thinking}>
                    <details
                        class="mb-2 rounded-control border border-border-subtle bg-surface-subtle/60 px-3 py-2"
                        open
                    >
                        <summary class="cursor-pointer text-xs font-medium text-muted">
                            思考过程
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
                                <div class="rounded-control border border-border-subtle bg-surface-subtle px-2.5 py-1.5">
                                    <p class="text-[11px] font-medium text-muted">
                                        工具调用 {index}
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
                    <span
                        class="inline-flex items-center gap-1 py-1"
                        role="status"
                        aria-label="正在等待模型响应"
                        title="正在等待模型响应…"
                    >
                        <span class="pp-typing-dot motion-reduce:animate-none" />
                        <span class="pp-typing-dot motion-reduce:animate-none" />
                        <span class="pp-typing-dot motion-reduce:animate-none" />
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
        <div class="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <div
                ref={(el) => setScrollEl(el)}
                class="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
                onScroll={handleScroll}
            >
                <div class="mx-auto w-full min-w-0 max-w-3xl px-3 py-4 md:px-5">
                    <Show when={hasOlder()}>
                        <div class="mb-3 flex justify-center">
                            <button
                                type="button"
                                class="rounded-full border border-border bg-surface px-3.5 py-1.5 text-xs text-muted shadow-card transition hover:text-text"
                                onClick={loadOlder}
                            >
                                加载更早的消息（剩余 {props.messages.length - visible().length} 条）
                            </button>
                        </div>
                    </Show>

                    <Show
                        when={props.messages.length > 0}
                        fallback={
                            <Show when={!props.running()}>
                                <div class="flex min-h-48 flex-col items-center justify-center gap-2.5 text-center">
                                    <span class="pp-breathe inline-flex h-10 w-10 items-center justify-center rounded-full bg-surface-subtle text-muted motion-reduce:animate-none">
                                        <Sparkles class="h-4 w-4" />
                                    </span>
                                    <p class="text-xs text-muted">开始对话</p>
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
                                            class="absolute top-0 left-0 w-full min-w-0"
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
                            class="mt-3 rounded-control border border-danger/30 bg-danger-soft px-3.5 py-2.5 text-sm text-danger"
                        >
                            {props.error()}
                        </div>
                    </Show>
                </div>
            </div>

            <Show when={!pinned()}>
                <button
                    type="button"
                    class="absolute bottom-4 left-1/2 z-10 inline-flex h-8 w-8 -translate-x-1/2 cursor-pointer items-center justify-center rounded-full border border-border bg-surface-elevated text-text shadow-elevated transition hover:scale-105 hover:border-text/40 active:scale-95"
                    aria-label="回到底部"
                    title="回到底部"
                    onClick={jumpToLatest}
                >
                    <ArrowDown class="h-4 w-4" />
                </button>
            </Show>
        </div>
    );
}
