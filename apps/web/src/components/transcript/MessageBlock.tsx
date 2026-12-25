import { createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { Message, MessageBlock as MessageBlockData } from "@pi-pocket/shared";
import {
    AlertCircle,
    Brain,
    CheckCircle2,
    ChevronDown,
    ChevronRight,
    ChevronUp,
    Loader2,
    Terminal,
} from "lucide-solid";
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
        <details class="group my-2 rounded-control border border-border-subtle bg-surface-subtle/60 px-3 py-1.5">
            <summary class="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted hover:text-text">
                <ChevronRight class="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-90 motion-reduce:transition-none" />
                <Brain class="h-3.5 w-3.5 shrink-0" />
                <span>{props.block.redacted ? "思考（已隐去）" : "思考"}</span>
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
            class="my-2 max-h-72 max-w-full rounded-control border border-border"
            src={`data:${props.block.mimeType};base64,${props.block.data}`}
            alt="附件图片"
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
    const statusIcon = () => {
        const value = status();

        if (value === "error") {
            return <AlertCircle class="h-3.5 w-3.5 shrink-0 text-danger" aria-label="失败" />;
        }

        if (value === "done") {
            return <CheckCircle2 class="h-3.5 w-3.5 shrink-0 text-success" aria-label="完成" />;
        }

        return (
            <Loader2
                class="h-3.5 w-3.5 shrink-0 animate-spin text-warning motion-reduce:animate-none"
                aria-label="调用中"
            />
        );
    };

    const statusTitle = () => {
        const value = status();

        if (value === "error") {
            return "失败";
        }

        if (value === "done") {
            return "完成";
        }

        return "调用中";
    };

    return (
        <article class="pp-enter my-2 min-w-0 max-w-full overflow-hidden rounded-card border border-border-subtle bg-surface shadow-card">
            <header
                class="flex items-center gap-2 border-b border-border-subtle bg-bg px-3 py-1.5 text-xs"
                title={statusTitle()}
            >
                {statusIcon()}
                <Terminal class="h-3 w-3 shrink-0 text-muted" />
                <span class="truncate font-mono font-semibold text-text">{props.block.name}</span>
                <Show when={duration() !== null}>
                    <span class="ml-auto shrink-0 font-mono text-[10.5px] text-muted tabular-nums">
                        {formatDuration(duration() ?? 0)}
                    </span>
                </Show>
            </header>
            <div class="min-w-0 p-2">
                <pre class="max-h-36 max-w-full overflow-auto rounded-control bg-code-bg p-2.5 font-mono text-xs leading-relaxed text-code-text">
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
        <article class="pp-enter my-2 min-w-0 max-w-full overflow-hidden rounded-card border border-border-subtle bg-surface shadow-card">
            <header
                class="flex items-center gap-2 border-b border-border-subtle bg-bg px-3 py-1.5 text-xs"
                title={props.block.isError ? "失败" : "完成"}
            >
                <Show
                    when={props.block.isError}
                    fallback={
                        <CheckCircle2 class="h-3.5 w-3.5 shrink-0 text-success" aria-label="完成" />
                    }
                >
                    <AlertCircle class="h-3.5 w-3.5 shrink-0 text-danger" aria-label="失败" />
                </Show>
                <Terminal class="h-3 w-3 shrink-0 text-muted" />
                <span class="truncate font-mono font-semibold text-text">
                    {props.block.toolName}
                </span>
                <Show when={duration() !== null}>
                    <span class="ml-auto shrink-0 font-mono text-[10.5px] text-muted tabular-nums">
                        {formatDuration(duration() ?? 0)}
                    </span>
                </Show>
            </header>
            <div class="min-w-0 p-2">
                <Show
                    when={outputText().length > 0}
                    fallback={<p class="px-1 text-xs text-muted">—</p>}
                >
                    <pre
                        class={`max-w-full overflow-auto whitespace-pre-wrap rounded-control bg-code-bg p-2.5 font-mono text-xs leading-relaxed text-code-text ${
                            expanded() ? "max-h-96" : "max-h-40"
                        }`}
                    >
                        {visibleOutput()}
                    </pre>
                    <Show when={hasMore()}>
                        <button
                            type="button"
                            class="mt-1.5 inline-flex cursor-pointer items-center gap-1 px-1 text-[11px] font-medium text-muted hover:text-text"
                            aria-label={expanded() ? "收起" : "展开全部"}
                            onClick={() => setExpanded((value) => !value)}
                        >
                            <Show when={expanded()} fallback={<ChevronDown class="h-3.5 w-3.5" />}>
                                <ChevronUp class="h-3.5 w-3.5" />
                            </Show>
                            <span>{expanded() ? "收起" : "展开"}</span>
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
            class={`my-2.5 flex min-w-0 max-w-full ${isUser() ? "justify-end" : "justify-start"}`}
            data-message-id={props.message.id}
            data-role={props.message.role}
        >
            <div
                class={
                    isUser()
                        ? "max-w-[85%] min-w-0 overflow-hidden rounded-2xl bg-surface-subtle px-3.5 py-2 text-base text-text"
                        : "w-full min-w-0 max-w-full text-base"
                }
            >
                <For each={props.message.content}>
                    {(block) => <BlockContent block={block} toolPair={props.toolPair} />}
                </For>
            </div>
        </article>
    );
}
