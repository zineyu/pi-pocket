import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { Message, MessageBlock as MessageBlockData } from "@pi-pocket/shared";
import { MarkdownContent } from "./MarkdownContent";

type TextBlock = Extract<MessageBlockData, { type: "text" }>;
type ThinkingBlock = Extract<MessageBlockData, { type: "thinking" }>;
type ImageBlock = Extract<MessageBlockData, { type: "image" }>;
type ToolCallBlock = Extract<MessageBlockData, { type: "toolCall" }>;
type ToolResultBlock = Extract<MessageBlockData, { type: "toolResult" }>;

export interface ToolPair {
    call?: Message;
    callBlock?: ToolCallBlock;
    result?: Message;
    resultBlock?: ToolResultBlock;
}

export interface MessageBlockProps {
    message: Message;
    toolPair?: (toolCallId: string) => ToolPair | undefined;
}

function formatDuration(ms: number): string {
    if (ms < 1000) {
        return `${ms}ms`;
    }

    return `${(ms / 1000).toFixed(1)}s`;
}

function ThinkingCard(props: { block: ThinkingBlock }) {
    return (
        <details class="my-2 rounded-md border border-border bg-surface-subtle/60 px-3 py-2">
            <summary class="cursor-pointer text-xs font-medium text-muted">
                {props.block.redacted ? "Thinking (redacted)" : "Thinking"}
            </summary>
            <pre class="mt-2 whitespace-pre-wrap font-sans text-xs leading-relaxed text-muted">
                {props.block.thinking}
            </pre>
        </details>
    );
}

function ImageView(props: { block: ImageBlock }) {
    return (
        <img
            class="my-2 max-h-72 max-w-full rounded-md border border-border"
            src={`data:${props.block.mimeType};base64,${props.block.data}`}
            alt="Attached image"
            loading="lazy"
        />
    );
}

function ToolCallCard(props: { block: ToolCallBlock; pair: () => ToolPair | undefined }) {
    const status = () => {
        const result = props.pair()?.resultBlock;

        if (!result) {
            return "called";
        }

        return result.isError ? "error" : "done";
    };
    const duration = () => {
        const current = props.pair();

        if (!current?.call || !current.result) {
            return null;
        }

        return Math.max(0, current.result.createdAt - current.call.createdAt);
    };
    const argumentsText = createMemo(() => {
        if (props.block.argumentsError) {
            return props.block.argumentsError;
        }

        return JSON.stringify(props.block.arguments, null, 2) ?? "{}";
    });
    const statusClass = () => {
        const value = status();

        if (value === "error") {
            return "bg-danger/10 text-danger";
        }

        if (value === "done") {
            return "bg-success/10 text-success";
        }

        return "bg-warning/10 text-warning";
    };

    return (
        <article class="my-2 overflow-hidden rounded-lg border border-border bg-surface">
            <header class="flex flex-wrap items-center gap-2 border-b border-border bg-surface-subtle px-3 py-2 text-xs">
                <span class="font-semibold text-text">{props.block.name}</span>
                <span class={`rounded px-1.5 py-0.5 font-medium ${statusClass()}`}>{status()}</span>
                <Show when={duration() !== null}>
                    <span class="ml-auto text-muted">{formatDuration(duration() ?? 0)}</span>
                </Show>
            </header>
            <div class="px-3 py-2">
                <p class="mb-1 text-[11px] uppercase tracking-wide text-muted">Arguments</p>
                <pre class="max-h-36 overflow-auto rounded-md bg-surface-subtle p-2 font-mono text-xs leading-relaxed text-text">
                    {argumentsText()}
                </pre>
            </div>
        </article>
    );
}

function ToolResultCard(props: { block: ToolResultBlock; pair: () => ToolPair | undefined }) {
    const [expanded, setExpanded] = createSignal(false);
    const outputText = () =>
        props.block.content
            .filter((part): part is TextBlock => part.type === "text")
            .map((part) => part.text)
            .join("\n");
    const images = () =>
        props.block.content.filter((part): part is ImageBlock => part.type === "image");
    const hasMore = () => outputText().length > 800;
    const visibleOutput = () => {
        const text = outputText();

        if (expanded() || text.length <= 800) {
            return text;
        }

        return `${text.slice(0, 800)}…`;
    };
    const duration = () => {
        const current = props.pair();

        if (!current?.call || !current.result) {
            return null;
        }

        return Math.max(0, current.result.createdAt - current.call.createdAt);
    };

    return (
        <article class="my-2 overflow-hidden rounded-lg border border-border bg-surface">
            <header class="flex flex-wrap items-center gap-2 border-b border-border bg-surface-subtle px-3 py-2 text-xs">
                <span class="font-semibold text-text">{props.block.toolName}</span>
                <span
                    class={`rounded px-1.5 py-0.5 font-medium ${
                        props.block.isError
                            ? "bg-danger/10 text-danger"
                            : "bg-success/10 text-success"
                    }`}
                >
                    {props.block.isError ? "error" : "done"}
                </span>
                <Show when={duration() !== null}>
                    <span class="ml-auto text-muted">{formatDuration(duration() ?? 0)}</span>
                </Show>
            </header>
            <div class="px-3 py-2">
                <Show
                    when={outputText().length > 0}
                    fallback={<p class="text-xs text-muted">No text output.</p>}
                >
                    <pre
                        class={`overflow-auto whitespace-pre-wrap rounded-md bg-surface-subtle p-2 font-mono text-xs leading-relaxed text-text ${
                            expanded() ? "max-h-96" : "max-h-40"
                        }`}
                    >
                        {visibleOutput()}
                    </pre>
                    <Show when={hasMore()}>
                        <button
                            type="button"
                            class="mt-1.5 text-xs font-medium text-accent hover:underline"
                            onClick={() => setExpanded((value) => !value)}
                        >
                            {expanded() ? "Show less" : "Show more"}
                        </button>
                    </Show>
                </Show>
                <Show when={images().length > 0}>
                    <For each={images()}>{(image) => <ImageView block={image} />}</For>
                </Show>
            </div>
        </article>
    );
}

function BlockContent(props: {
    block: MessageBlockData;
    toolPair?: (toolCallId: string) => ToolPair | undefined;
}) {
    return (
        <Switch>
            <Match when={props.block.type === "text"}>
                <MarkdownContent text={(props.block as TextBlock).text} />
            </Match>
            <Match when={props.block.type === "thinking"}>
                <ThinkingCard block={props.block as ThinkingBlock} />
            </Match>
            <Match when={props.block.type === "image"}>
                <ImageView block={props.block as ImageBlock} />
            </Match>
            <Match when={props.block.type === "toolCall"}>
                <ToolCallCard
                    block={props.block as ToolCallBlock}
                    pair={() => props.toolPair?.((props.block as ToolCallBlock).id)}
                />
            </Match>
            <Match when={props.block.type === "toolResult"}>
                <ToolResultCard
                    block={props.block as ToolResultBlock}
                    pair={() => props.toolPair?.((props.block as ToolResultBlock).toolCallId)}
                />
            </Match>
        </Switch>
    );
}

export function MessageBlock(props: MessageBlockProps) {
    const isUser = () => props.message.role === "user";

    return (
        <article
            class={`my-3 flex ${isUser() ? "justify-end" : "justify-start"}`}
            data-message-id={props.message.id}
            data-role={props.message.role}
        >
            <div
                class={
                    isUser()
                        ? "max-w-[85%] rounded-2xl rounded-br-sm bg-surface-subtle px-4 py-2.5 text-text"
                        : "w-full min-w-0"
                }
            >
                <For each={props.message.content}>
                    {(block) => <BlockContent block={block} toolPair={props.toolPair} />}
                </For>
            </div>
        </article>
    );
}
