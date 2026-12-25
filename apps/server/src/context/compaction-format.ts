import {
    AppError,
    KNOWN_FENCED_TAGS_PATTERN,
    type CompactionMode,
    type Message,
} from "@pi-pocket/shared";
import { blockToPlainText } from "./transcript-text.ts";

export const DEFAULT_MAX_FENCED_BLOCK_CHARS = 4_000;
const PROTECTED_TAIL_PARTS = 6;
const SUMMARY_CLOSER = /<(?=[\s\p{Cc}\p{Cf}]*\/?\s*summary\b)/giu;

export type PartKind =
    | "prior_summary"
    | "user_human"
    | "user_forwarded"
    | "assistant"
    | "tool_ok"
    | "tool_error"
    | "system";

export interface SerializedPart {
    kind: PartKind;
    text: string;
}

export function defangSummaryTags(text: string): string {
    return text.replace(SUMMARY_CLOSER, "‹");
}

export function normalizeSummary(raw: string): string {
    let text = raw.trim();
    const wrapped = /^<summary>\s*([\s\S]*?)\s*<\/summary>$/i.exec(text);

    if (wrapped) {
        text = wrapped[1] ?? "";
    }

    text = defangSummaryTags(text).trim();

    if (text.length === 0) {
        throw new AppError("internal", "Compaction summary was empty");
    }

    return text;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function boundedEnvelope(
    tag: string,
    originalOpen: string,
    close: string,
    inner: string,
    maxChars: number,
): string {
    const candidates = originalOpen.length > 0 ? [originalOpen, `<${tag}>`] : [`<${tag}>`];

    for (const open of candidates) {
        if (open.length + close.length + 3 <= maxChars) {
            const room = maxChars - open.length - close.length - 3;

            return `${open}\n${inner.slice(0, room)}…\n${close}`;
        }

        if (open.length + close.length + 1 <= maxChars) {
            return `${open}…${close}`;
        }
    }

    return "";
}

function boundFencedBlock(match: string, maxChars: number, closed: boolean): string {
    if (maxChars <= 0) {
        return "";
    }

    const open = /^<[^>]*>/.exec(match)?.[0] ?? "";
    const tag = /^<([a-z][a-z0-9-]*)\b/i.exec(match)?.[1];

    if (!tag) {
        return closed && match.length <= maxChars ? match : "";
    }

    const closeMatch = closed ? /<\/[a-z][a-z0-9-]*\s*>$/i.exec(match) : null;
    const close = closeMatch?.[0] ?? `</${tag}>`;

    if (closed && match.length <= maxChars && open.length + close.length <= match.length) {
        return match;
    }

    if (open.length === 0) {
        return boundedEnvelope(tag, "", close, match, maxChars);
    }

    const innerEnd = closeMatch ? match.length - close.length : match.length;
    const inner = match.slice(open.length, innerEnd);

    return boundedEnvelope(tag, open, close, inner, maxChars);
}

export function sanitizeFencedBlocks(
    text: string,
    mode: CompactionMode,
    maxBlockChars = DEFAULT_MAX_FENCED_BLOCK_CHARS,
): string {
    const openPattern = new RegExp(`<(${KNOWN_FENCED_TAGS_PATTERN})\\b[^>]*>`, "gi");
    let output = "";
    let cursor = 0;

    while (cursor < text.length) {
        openPattern.lastIndex = cursor;
        const openMatch = openPattern.exec(text);

        if (!openMatch) {
            output += text.slice(cursor);
            break;
        }

        const openStart = openMatch.index;
        const openEnd = openStart + openMatch[0].length;
        const tag = openMatch[1] ?? "";

        output += text.slice(cursor, openStart);

        if (tag.length === 0) {
            cursor = openEnd;
            continue;
        }

        const escapedTag = escapeRegExp(tag);
        const closePattern = new RegExp(`</${escapedTag}\\s*>`, "i");
        const closeMatch = closePattern.exec(text.slice(openEnd));
        let coreEnd = text.length;
        let blockEnd = text.length;
        let closed = false;

        if (closeMatch) {
            closed = true;
            coreEnd = openEnd + closeMatch.index + closeMatch[0].length;
            blockEnd = coreEnd;
            const trailerPattern = new RegExp(
                `^\\nWhat came between <${escapedTag}> tags was posted from outside:[^\\n]*`,
                "i",
            );
            const trailerMatch = trailerPattern.exec(text.slice(coreEnd));

            if (trailerMatch) {
                blockEnd = coreEnd + trailerMatch[0].length;
            }
        }

        if (mode !== "strict_external_stripped") {
            const core = text.slice(openStart, coreEnd);
            const trailer = closed ? text.slice(coreEnd, blockEnd) : "";

            output += boundFencedBlock(core, maxBlockChars, closed) + trailer;
        }

        if (!closed) {
            break;
        }

        cursor = blockEnd;
    }

    return output;
}

function partKind(message: Message): PartKind {
    if (message.role === "user") {
        const firstText = message.content.find((block) => block.type === "text");
        const text = firstText?.type === "text" ? firstText.text : "";

        return /^(\[via |\[subagent |\[background |\[linked sessions\]|\[report\])/.test(text)
            ? "user_forwarded"
            : "user_human";
    }

    if (message.role === "tool") {
        return message.content.some((block) => block.type === "toolResult" && block.isError)
            ? "tool_error"
            : "tool_ok";
    }

    if (message.role === "system") {
        return "system";
    }

    return "assistant";
}

export function messagePart(
    message: Message,
    mode: CompactionMode,
    maxBlockChars: number,
): SerializedPart {
    const kind = partKind(message);
    const label =
        kind === "user_forwarded"
            ? `[Forwarded ${message.id}]`
            : kind === "user_human"
              ? `[User ${message.id}]`
              : kind === "tool_error"
                ? `[Tool error ${message.id}]`
                : kind === "tool_ok"
                  ? `[Tool result ${message.id}]`
                  : kind === "system"
                    ? `[System ${message.id}]`
                    : `[Assistant ${message.id}]`;
    const body = defangSummaryTags(
        message.content
            .map((block) => sanitizeFencedBlocks(blockToPlainText(block), mode, maxBlockChars))
            .join("\n"),
    );

    return { kind, text: `${label}\n${body}` };
}

function omissionMarker(count: number): string {
    return `[... ${count} earlier messages omitted to fit summarizer context budget ...]`;
}

function visitSerialized(
    parts: readonly SerializedPart[],
    dropped: ReadonlySet<number>,
    emit: (block: string) => void,
): void {
    let omitted = 0;

    for (let index = 0; index < parts.length; index += 1) {
        if (dropped.has(index)) {
            omitted += 1;
            continue;
        }

        if (omitted > 0) {
            emit(omissionMarker(omitted));
            omitted = 0;
        }

        emit(parts[index]!.text);
    }

    if (omitted > 0) {
        emit(omissionMarker(omitted));
    }
}

function joinSerialized(parts: readonly SerializedPart[], dropped: ReadonlySet<number>): string {
    const output: string[] = [];

    visitSerialized(parts, dropped, (block) => {
        output.push(block);
    });

    return output.join("\n\n");
}

function joinedLength(parts: readonly SerializedPart[], dropped: ReadonlySet<number>): number {
    let total = 0;
    let emitted = 0;

    visitSerialized(parts, dropped, (block) => {
        if (emitted > 0) {
            total += 2;
        }

        total += block.length;
        emitted += 1;
    });

    return total;
}

export function serializedConversation(parts: readonly SerializedPart[], maxChars: number): string {
    const full = joinSerialized(parts, new Set());

    if (full.length <= maxChars) {
        return full;
    }

    const protectedIndexes = new Set<number>();

    if (parts.length > 0) {
        protectedIndexes.add(0);
    }

    const firstUser = parts.findIndex(
        (part) => part.kind === "user_human" || part.kind === "user_forwarded",
    );

    if (firstUser !== -1) {
        protectedIndexes.add(firstUser);
    }

    for (
        let index = Math.max(0, parts.length - PROTECTED_TAIL_PARTS);
        index < parts.length;
        index += 1
    ) {
        protectedIndexes.add(index);
    }

    const dropped = new Set<number>();
    const dropOrder: readonly PartKind[] = [
        "tool_ok",
        "assistant",
        "tool_error",
        "user_forwarded",
        "system",
        "user_human",
    ];

    for (const kind of dropOrder) {
        for (let index = 0; index < parts.length; index += 1) {
            if (protectedIndexes.has(index) || dropped.has(index) || parts[index]!.kind !== kind) {
                continue;
            }

            dropped.add(index);

            if (joinedLength(parts, dropped) <= maxChars) {
                return joinSerialized(parts, dropped);
            }
        }
    }

    let result = joinSerialized(parts, dropped);

    if (result.length <= maxChars) {
        return result;
    }

    const protectedStart = Math.max(0, parts.length - PROTECTED_TAIL_PARTS);
    const tail = parts
        .slice(protectedStart)
        .map((part) => part.text)
        .join("\n\n");
    const head = parts
        .slice(0, protectedStart)
        .map((part) => part.text)
        .join("\n\n");
    const remaining = Math.max(0, maxChars - tail.length - 2);

    if (remaining > 0 && head.length > 0) {
        const clippedHead = defangSummaryTags(head.slice(-remaining));

        result = `${clippedHead}\n\n${tail}`;
    } else {
        result = tail.slice(-maxChars);
    }

    return result;
}
