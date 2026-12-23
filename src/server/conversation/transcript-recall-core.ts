/**
 * Pure constants, types, index-state helpers, redaction/formatting, and argument parsing for `TranscriptRecall`.
 */
import type { Message } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import {
    type CheckpointInfo,
    type ContextEdit,
    type Conversation,
    type ConversationId,
    defineDoc,
    type EntryId,
    type EntryRecord,
    type Harness,
    type Storage,
} from "@earendil-works/pi-durable";
import {
    type CompactionEpochMarker,
    detectClippedSource,
    isCitableEntry,
    RECALL_TOOL_NAMES,
    type VerifiedCompactionSources,
    type VerifiedSourceInfo,
} from "./compaction-evidence.ts";
import { FROM_PREFIX } from "./entry-format.ts";
import { defang } from "../infra/fence.ts";

const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/** Reference to one `entry.edits[editIndex]` override without copying any user/replacement text. */
export type RecallEditRef = {
    target: number;
    editEntryId: number;
    editIndex: number;
    action: "omit" | "replace";
    /** Whether a replacement holds an assistant message, which can change the provider of its turn; absent in rows that older builds wrote. */
    assistant?: boolean;
};

/**
 * Run-length compressed provider attribution span within `(latestResetId, watermark]`.
 * `provider === ""` represents a `pi.compaction` epoch barrier (`startId === endId`).
 */
export type RecallProviderSpan = {
    startId: number;
    endId: number;
    provider: string;
};

export type RecallIndexState = {
    /** Conversation ID this index belongs to (`0` until first written; detects unpruned forks). */
    conversationId: number;
    /** Highest entry ID completely reflected in `latestResetId`, `edits`, and `providers` (`0` = unindexed). */
    watermark: number;
    /** Newest `pi.reset` entry ID at or below `watermark` (`0` if none). */
    latestResetId: number;
    /** Chronological `entry.edits` references in `(latestResetId, watermark]` (IDs/indices only, never text). */
    edits: RecallEditRef[];
    /** Run-length compressed provider spans and compaction barriers in `(latestResetId, watermark]`. */
    providers: RecallProviderSpan[];
    /** Set if a hard metadata bound was exceeded, forcing bounded re-verification rather than trusting partial data. */
    overflowed?: true;
};

/**
 * Per-conversation compact, non-text recall control metadata (reset boundary, edit pointers, run-length provider spans).
 * Never stores transcript prose, tool outputs, secrets, or images. Pruned on fork past the fork point.
 */
export const RecallIndexDoc = defineDoc<RecallIndexState>({
    kind: "pocket.recall-index",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({
        conversationId: 0,
        watermark: 0,
        latestResetId: 0,
        edits: [],
        providers: [],
    }),
});

export const TRANSCRIPT_RECALL_FILE = "transcript-recall.ts";
export const TRANSCRIPT_RECALL_MODULE = "transcript-recall";
export const TRANSCRIPT_RECALL_EXTENSION = "pocket-transcript-recall";

export const RECALL_SCAN_PAGE_SIZE = 64;

export const RECALL_MAX_SCAN_ENTRIES = 2_000;
export const RECALL_MAX_SCAN_CHARS = 4_000_000;

export const RECALL_INDEX_STEP_ENTRIES = 2_000;
export const RECALL_INDEX_STEP_CHARS = 4_000_000;

export const RECALL_MAX_QUERY_CHARS = 200;
export const RECALL_MAX_KEYWORDS = 8;

export const RECALL_DEFAULT_SEARCH_LIMIT = 8;
export const RECALL_MAX_SEARCH_LIMIT = 12;
export const RECALL_MAX_SNIPPET_CHARS = 200;
/** Text kept before a match when a hit says where `transcript_read` should start. */
export const RECALL_READ_LEAD_CHARS = 200;
export const RECALL_MAX_SEARCH_RESPONSE_CHARS = 4_000;

export const RECALL_DEFAULT_READ_CHARS = 4_000;
/** Target characters a read page shows at least when the entry goes on past it. */
export const RECALL_MIN_PAGE_CHARS = 80;

export const RECALL_MAX_READ_CHARS = 8_000;
export const RECALL_MAX_WINDOW = 5;
export const RECALL_MAX_CALLS_PER_TURN = 6;
export const RECALL_MAX_CHARS_PER_TURN = 28_000;

export type RecallRole = "user" | "assistant" | "toolResult";
export type RecallSearchRole = "all" | RecallRole;
export type RecallSearchMode = "keywords" | "substring";
export type RecallControlLimitReason = NonNullable<VerifiedCompactionSources["limitReason"]>;

export type TranscriptSearchRequest = {
    query: string;
    mode?: RecallSearchMode;
    role?: RecallSearchRole;
    beforeEntryId?: number;
    afterEntryId?: number;
    snapshotEntryId?: number;
    limit?: number;
};

export type TranscriptSearchHit = {
    entryId: number;
    role: RecallRole;
    toolName?: string;
    authorAtTime?: string;
    at?: number;
    snippet: string;
    offset?: number;
    clipped?: boolean;
    clipReason?: string;
};

export type TranscriptSearchResult = {
    text: string;
    details: {
        kind: "transcript_search";
        query: string;
        mode: RecallSearchMode;
        role: RecallSearchRole;
        totalHits: number;
        truncated?: boolean;
        nextBeforeEntryId?: number;
        snapshotEntryId?: number;
        indexingInProgress?: boolean;
        indexedThrough?: number;
        limitExceeded?: boolean;
        limitReason?: RecallControlLimitReason;
        providerWithheld?: boolean;
        hits: Array<{
            entryId: number;
            role: RecallRole;
            toolName?: string;
            at?: number;
            snippet: string;
            offset?: number;
            clipped?: boolean;
        }>;
    };
};

export type TranscriptReadRequest = {
    entryId: number;
    before?: number;
    after?: number;
    offset?: number;
    maxChars?: number;
};

export type TranscriptReadResult = {
    text: string;
    details: {
        kind: "transcript_read";
        targetEntryId: number;
        hasMore?: boolean;
        nextOffset?: number;
        incomplete?: boolean;
        indexedThrough?: number;
        limitExceeded?: boolean;
        limitReason?: RecallControlLimitReason;
        snapshotEntryId?: number;
        entries: Array<{
            entryId: number;
            role: RecallRole;
            toolName?: string;
            at?: number;
            isTarget?: boolean;
            clipped?: boolean;
            clipReason?: string;
        }>;
    };
};

export type RecallCallMeta = {
    readonly turnKey?: string;
    readonly signal?: AbortSignal;
};

export type VerifyCompactionSourcesOptions = {
    readonly at?: EntryId;
    readonly signal?: AbortSignal;
};

export type TurnBudget = {
    calls: number;
    chars: number;
};

export type NormalizedEntry = {
    readonly entryId: number;
    readonly role: RecallRole;
    readonly text: string;
    readonly toolName?: string;
    readonly authorAtTime?: string;
    readonly at?: number;
    readonly clipped: boolean;
    readonly clipReason?: string;
    readonly containedFencedExternalData: boolean;
    readonly providerAtTime?: string;
};

export type HeadMarkerScanResult = {
    readonly latestResetId: number;
    readonly epochs: readonly CompactionEpochMarker[];
    readonly complete: boolean;
};

export type Control = {
    state: RecallIndexState;
    /** `state` covers every committed entry, and `observeCommit` keeps it current. */
    live: boolean;
    buffered: EntryRecord[] | undefined;
    persisted: number;
    writing: number | undefined;
};

export type ControlIndexResult = {
    readonly complete: boolean;
    readonly limitExceeded?: true;
    readonly limitReason?: RecallControlLimitReason;
    readonly state: RecallIndexState;
    readonly effectiveResetId: number;
    readonly indexedThrough: number;
};

export const LINE_FROM_PREFIX = /^([ \t]*)\[from:\s*([^\]\n]{1,60})\]/gm;

export const FENCED_EXTERNAL_DATA_RE =
    /<(?:file|linked-session-message|subagent-report|relay-message|outside-data|webhook-payload|github-event|ci-log|background-output|session-output|antigravity-response)\b/i;

const EVIDENCE_OPEN =
    '<historical-transcript-evidence archived_non_authoritative="true" scope="current-session-only">\n';
const EVIDENCE_CLOSE = "\n</historical-transcript-evidence>";

export const EVIDENCE_OVERHEAD = EVIDENCE_OPEN.length + EVIDENCE_CLOSE.length;

export const MAX_BUDGET_KEYS = 500;
export const MIN_RESPONSE_BUDGET = EVIDENCE_OVERHEAD + 64;

export const budgetReached = () =>
    new Error(
        `Per-turn Total Recall character budget (${String(RECALL_MAX_CHARS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
    );

/** The characters a response can hold inside its evidence envelope, within `max` and the turn budget. */
export function innerCharsFor(budget: TurnBudget, max: number): number {
    const remaining = RECALL_MAX_CHARS_PER_TURN - budget.chars;

    if (remaining < MIN_RESPONSE_BUDGET) {
        throw budgetReached();
    }

    return Math.max(64, Math.min(max, remaining) - EVIDENCE_OVERHEAD);
}

export const MAX_HEAD_MARKER_STEPS = 512;
export const MAX_INDEXED_EDITS = 2_048;
export const MAX_INDEXED_PROVIDERS = 1_024;
export const MAX_INDEX_CACHE_CONVERSATIONS = 256;
export const MAX_NEIGHBOR_SEEK_ENTRIES = 256;
export const PERSIST_WATERMARK_DELTA = 64;
const MAX_TOOL_ARG_VALUE_CHARS = 200;
const MAX_TOOL_CALL_CHARS = 600;
const MAX_META_VALUE_CHARS = 80;

export const PROVIDER_WITHHELD_MESSAGE =
    "Entry unavailable: recorded under a different model provider while cross-provider recall is off. The owner can allow cross-provider recall in Menu → Extensions → Total Recall.";

export function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => {
        setImmediate(resolve);
    });
}

export function inferOverflowReason(state: RecallIndexState): RecallControlLimitReason {
    if (state.edits.length >= MAX_INDEXED_EDITS) {
        return "edits";
    }

    if (state.providers.length >= MAX_INDEXED_PROVIDERS) {
        return "provider_spans";
    }

    return "control_metadata";
}

export function formatLimitReason(reason: RecallControlLimitReason): string {
    switch (reason) {
        case "head_markers":
            return `more than ${String(MAX_HEAD_MARKER_STEPS)} compaction/head markers since the last reset`;
        case "edits":
            return `more than ${String(MAX_INDEXED_EDITS)} context edits since the last reset`;
        case "provider_spans":
            return `more than ${String(MAX_INDEXED_PROVIDERS)} provider/compaction spans since the last reset`;
        case "control_metadata":
            return "control metadata capacity exceeded since the last reset";
    }
}

export function emptyIndexState(conversationId: number): RecallIndexState {
    return {
        conversationId,
        watermark: 0,
        latestResetId: 0,
        edits: [],
        providers: [],
    };
}

export function cloneIndexState(state: RecallIndexState): RecallIndexState {
    return {
        conversationId: state.conversationId,
        watermark: state.watermark,
        latestResetId: state.latestResetId,
        edits: state.edits.map((edit) => ({ ...edit })),
        providers: state.providers.map((span) => ({ ...span })),
        ...(state.overflowed === true ? { overflowed: true } : {}),
    };
}

export function writeRecallIndexState(doc: RecallIndexState, state: RecallIndexState): void {
    for (const key of Object.keys(doc)) {
        if (!Object.hasOwn(state, key)) {
            delete (doc as Partial<RecallIndexState>)[key as keyof RecallIndexState];
        }
    }

    Object.assign(doc, state);
}

export function pruneRecallIndexAt(
    state: RecallIndexState,
    at: number,
    conversationId: number,
): RecallIndexState {
    if (
        !Number.isSafeInteger(at) ||
        at <= 0 ||
        state.watermark <= 0 ||
        state.overflowed === true ||
        state.latestResetId > at
    ) {
        return emptyIndexState(conversationId);
    }

    const edits = state.edits.filter((edit) => edit.editEntryId <= at).map((edit) => ({ ...edit }));
    const providers = state.providers
        .filter((span) => span.startId <= at)
        .map((span) => ({ ...span, endId: Math.min(span.endId, at) }));

    return {
        conversationId,
        watermark: Math.min(state.watermark, at),
        latestResetId: state.latestResetId,
        edits,
        providers,
    };
}

export function sanitizeMetaValue(value: string, maxLen = MAX_META_VALUE_CHARS): string {
    const clean = value.replace(/[\r\n|]+/g, " ").trim();

    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function fitDefanged(text: string, maxDefangedLen: number): string {
    if (maxDefangedLen <= 0) {
        return "";
    }

    if (defang(text).length <= maxDefangedLen) {
        return text;
    }

    let low = 0;
    let high = Math.min(text.length, maxDefangedLen);

    while (low < high) {
        const mid = Math.ceil((low + high) / 2);

        if (defang(text.slice(0, mid)).length <= maxDefangedLen) {
            low = mid;
        } else {
            high = mid - 1;
        }
    }

    return text.slice(0, low);
}

export function formatTimestamp(at: number | undefined): string | undefined {
    if (at === undefined || !Number.isFinite(at) || at <= 0) {
        return undefined;
    }

    try {
        return new Date(at).toISOString();
    } catch {
        return undefined;
    }
}

export function entryTimestamp(messages: readonly Message[] | undefined): number | undefined {
    if (messages === undefined) {
        return undefined;
    }

    for (const message of messages) {
        const ts = message.timestamp;

        if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
            return ts;
        }
    }

    return undefined;
}

/** Any assistant message counts, also an aborted or failed one, so every turn marks its provider. */
export function assistantProviderOf(messages: readonly Message[]): string | undefined {
    for (const message of messages) {
        if (
            message.role === "assistant" &&
            typeof message.provider === "string" &&
            message.provider !== ""
        ) {
            return message.provider;
        }
    }

    return undefined;
}

export function applyEntryToIndex(state: RecallIndexState, entry: EntryRecord): void {
    const entryId = Number(entry.id);

    if (entryId <= state.watermark) {
        return;
    }

    if (entry.kind === "pi.reset") {
        state.latestResetId = entryId;
        state.edits = [];
        state.providers = [];
        delete state.overflowed;
        state.watermark = entryId;

        return;
    }

    if (state.overflowed === true) {
        state.watermark = entryId;

        return;
    }

    // Durable's `pi.system` entries only omit earlier `pi.system` entries, which recall never shows.
    if (entry.kind !== "pi.system" && entry.edits !== undefined && entry.edits.length > 0) {
        for (let editIndex = 0; editIndex < entry.edits.length; editIndex++) {
            const edit = entry.edits[editIndex]!;

            if (state.edits.length >= MAX_INDEXED_EDITS) {
                state.overflowed = true;
                break;
            }

            state.edits.push({
                target: Number(edit.target),
                editEntryId: entryId,
                editIndex,
                action: edit.action,
                ...(edit.action === "replace"
                    ? { assistant: edit.messages.some((message) => message.role === "assistant") }
                    : {}),
            });
        }
    }

    if (entry.kind === "pi.compaction") {
        if (state.providers.length >= MAX_INDEXED_PROVIDERS) {
            state.overflowed = true;
        } else {
            state.providers.push({ startId: entryId, endId: entryId, provider: "" });
        }
    } else if (entry.kind !== "pi.system" && entry.model !== undefined && entry.model.length > 0) {
        const provider = assistantProviderOf(entry.model);

        if (provider !== undefined) {
            const last = state.providers.at(-1);

            if (last !== undefined && last.provider === provider) {
                last.endId = entryId;
            } else if (state.providers.length >= MAX_INDEXED_PROVIDERS) {
                state.overflowed = true;
            } else {
                state.providers.push({ startId: entryId, endId: entryId, provider });
            }
        }
    }

    state.watermark = entryId;
}

export function effectiveEditMapAt(
    edits: readonly RecallEditRef[],
    snapshotTail: number,
): Map<number, RecallEditRef> {
    const out = new Map<number, RecallEditRef>();

    for (let i = edits.length - 1; i >= 0; i--) {
        const ref = edits[i]!;

        if (ref.editEntryId > snapshotTail) {
            continue;
        }

        if (!out.has(ref.target)) {
            out.set(ref.target, ref);
        }
    }

    return out;
}

export const EDITED_PROVIDER = "unknown (edited history)";

/**
 * The provider an entry was recorded under: its own assistant provider, else the nearest assistant run's. A tool
 * result follows its call, so it takes the run before it; a user turn takes the run that answered it. A neighbor
 * replaced with an assistant message can change that, so such an entry gets `EDITED_PROVIDER` (withheld).
 */
export function resolveEntryProvider(
    entry: EntryRecord,
    effectiveMessages: readonly Message[],
    spans: readonly RecallProviderSpan[],
    editMap: ReadonlyMap<number, RecallEditRef>,
    snapshotTail: number,
    currentProvider: string | undefined,
): string | undefined {
    const own =
        entry.kind === "pi.system" || entry.kind === "pi.compaction"
            ? undefined
            : assistantProviderOf(effectiveMessages);

    if (own !== undefined) {
        return own;
    }

    const entryId = Number(entry.id);
    let prev: RecallProviderSpan | undefined;
    let next: RecallProviderSpan | undefined;
    let barrier = snapshotTail;

    for (const span of spans) {
        if (span.startId > snapshotTail) {
            break;
        }

        if (span.provider === "") {
            if (span.startId > entryId && editMap.get(span.startId)?.action !== "omit") {
                barrier = span.startId;
                break;
            }

            continue;
        }

        if (span.startId < entryId) {
            prev = span;
        }

        if (Math.min(span.endId, snapshotTail) > entryId) {
            next = span;
            break;
        }
    }

    const low = prev?.startId ?? 0;
    const high = next === undefined ? barrier : Math.min(next.endId, snapshotTail);

    for (const ref of editMap.values()) {
        if (
            ref.action === "replace" &&
            ref.assistant !== false &&
            ref.target !== entryId &&
            ref.target >= low &&
            ref.target <= high
        ) {
            return EDITED_PROVIDER;
        }
    }

    return effectiveMessages.some((message) => message.role === "toolResult")
        ? (prev?.provider ?? next?.provider ?? currentProvider)
        : (next?.provider ?? prev?.provider ?? currentProvider);
}

export function rawEntryChars(messages: readonly Message[]): number {
    let chars = 0;

    for (const message of messages) {
        const content = (message as { content?: unknown }).content;

        if (typeof content === "string") {
            chars += content.length;
            continue;
        }

        if (!Array.isArray(content)) {
            continue;
        }

        for (const block of content as {
            type?: string;
            text?: unknown;
            thinking?: unknown;
            data?: unknown;
            arguments?: unknown;
        }[]) {
            if (block.type === "text" && typeof block.text === "string") {
                chars += block.text.length;
            } else if (block.type === "thinking" && typeof block.thinking === "string") {
                chars += block.thinking.length;
            } else if (block.type === "image" && typeof block.data === "string") {
                chars += block.data.length;
            } else if (block.type === "toolCall" && block.arguments !== undefined) {
                try {
                    chars += JSON.stringify(block.arguments).length;
                } catch {
                    chars += 64;
                }
            }
        }
    }

    return chars;
}

function redactJsonValue(value: unknown, redactText: (s: string) => string, depth = 0): unknown {
    if (typeof value === "string") {
        return redactText(value);
    }

    if (depth >= 8 || value === null || typeof value !== "object") {
        return value;
    }

    if (Array.isArray(value)) {
        return value.map((item) => redactJsonValue(item, redactText, depth + 1));
    }

    const out: Record<string, unknown> = {};

    for (const [k, v] of Object.entries(value)) {
        out[redactText(k)] = redactJsonValue(v, redactText, depth + 1);
    }

    return out;
}

function formatCompactArgs(args: unknown, redactText: (s: string) => string): string {
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return "";
    }

    const parts: string[] = [];

    for (const [key, value] of Object.entries(args)) {
        const safeKey = redactText(key);
        let rendered: string;

        if (typeof value === "string") {
            const safeVal = redactText(value);

            rendered =
                safeVal.length > MAX_TOOL_ARG_VALUE_CHARS
                    ? JSON.stringify(`${safeVal.slice(0, MAX_TOOL_ARG_VALUE_CHARS - 1)}…`)
                    : JSON.stringify(safeVal);
        } else {
            try {
                const safeObj = redactJsonValue(value, redactText);
                const json = redactText(JSON.stringify(safeObj) ?? "undefined");

                rendered =
                    json.length > MAX_TOOL_ARG_VALUE_CHARS
                        ? `${json.slice(0, MAX_TOOL_ARG_VALUE_CHARS - 1)}…`
                        : json;
            } catch {
                rendered = "[unserializable]";
            }
        }

        parts.push(`${safeKey}=${rendered}`);
    }

    const joined = redactText(parts.join(", "));

    if (joined.length <= MAX_TOOL_CALL_CHARS) {
        return joined;
    }

    return `${joined.slice(0, MAX_TOOL_CALL_CHARS - 1)}…`;
}

function extractContentBlocks(content: unknown, redactToolCall?: (s: string) => string): string {
    if (redactToolCall === undefined && typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    const parts: string[] = [];
    let imageIndex = 0;

    for (const block of content as {
        type?: string;
        text?: unknown;
        mimeType?: unknown;
        name?: unknown;
        arguments?: unknown;
    }[]) {
        if (
            redactToolCall !== undefined &&
            (block.type === "thinking" || block.type === "redacted_thinking")
        ) {
            continue;
        }

        if (block.type === "text" && typeof block.text === "string") {
            if (block.text !== "") {
                parts.push(block.text);
            }
        } else if (block.type === "image") {
            imageIndex++;
            const mime =
                typeof block.mimeType === "string" && block.mimeType.trim() !== ""
                    ? block.mimeType.trim()
                    : "unknown";

            parts.push(`[image #${String(imageIndex)}: ${mime}]`);
        } else if (
            redactToolCall !== undefined &&
            block.type === "toolCall" &&
            typeof block.name === "string" &&
            !RECALL_TOOL_NAMES.has(block.name)
        ) {
            parts.push(
                `[toolCall: ${redactToolCall(block.name)}(${formatCompactArgs(block.arguments, redactToolCall)})]`,
            );
        }
    }

    return parts.join("\n");
}

export function extractTextAndImages(content: unknown): string {
    return extractContentBlocks(content);
}

export function extractAssistantText(content: unknown, redactText: (s: string) => string): string {
    return extractContentBlocks(content, redactText);
}

/** `lowerPos` in `text.toLowerCase()` as a position in `text`: lowercasing can change the length (`İ`). */
export function originalIndex(text: string, lower: string, lowerPos: number): number {
    if (lowerPos <= 0 || lower.length === text.length) {
        return lowerPos;
    }

    let at = 0;
    let lowered = 0;

    for (const char of text) {
        if (lowered >= lowerPos) {
            break;
        }

        lowered += char.toLowerCase().length;
        at += char.length;
    }

    return at;
}

/** JSON a model can copy out of the evidence fence: `defang` changes `<`, and `\\u003c` is the same string. */
export function jsonArgs(value: unknown): string {
    return JSON.stringify(value).replaceAll("<", "\\u003c");
}

export function buildSnippet(text: string, matchPos: number, maxChars: number): string {
    const flat = text.replace(/\s+/g, " ").trim();

    if (flat.length <= maxChars) {
        return flat;
    }

    const prefixFlat = text.slice(0, Math.max(0, matchPos)).replace(/\s+/g, " ").trimStart();
    const flatPos = Math.min(prefixFlat.length, Math.max(0, flat.length - 1));
    const half = Math.floor(maxChars / 2);
    let start = Math.max(0, flatPos - half);
    let end = start + maxChars;

    if (end > flat.length) {
        end = flat.length;
        start = Math.max(0, end - maxChars);
    }

    const prefix = start > 0 ? "…" : "";
    const suffix = end < flat.length ? "…" : "";
    const available = Math.max(1, maxChars - prefix.length - suffix.length);
    const slice = flat.slice(start, start + available).trim();

    return `${prefix}${slice}${suffix}`;
}

export function wrapEvidence(inner: string): string {
    return `${EVIDENCE_OPEN}${defang(inner)}${EVIDENCE_CLOSE}`;
}

export function formatReadHeader(
    entry: NormalizedEntry,
    isTarget: boolean,
    showCrossProvider: boolean,
): string {
    const title = isTarget
        ? `--- e#${String(entry.entryId)} [target] ---`
        : `--- e#${String(entry.entryId)} ---`;
    const meta: string[] = [`role=${entry.role}`];

    if (entry.toolName !== undefined) {
        meta.push(`tool=${sanitizeMetaValue(entry.toolName)}`);
    }

    if (entry.authorAtTime !== undefined) {
        meta.push(`author_at_time=${sanitizeMetaValue(entry.authorAtTime)}`);
    }

    const iso = formatTimestamp(entry.at);

    if (iso !== undefined) {
        meta.push(`at=${iso}`);
    }

    if (entry.containedFencedExternalData) {
        meta.push("contained_fenced_external_data=true");
    }

    if (entry.clipped) {
        meta.push(
            entry.clipReason === undefined
                ? "clipped=true"
                : `clipped=true (${sanitizeMetaValue(entry.clipReason)})`,
        );
    }

    if (showCrossProvider && entry.providerAtTime !== undefined) {
        meta.push(`provider_at_time=${sanitizeMetaValue(entry.providerAtTime)}`);
    }

    return `${title}\n${meta.join(" | ")}\n`;
}

export function formatSearchHitLine(hit: TranscriptSearchHit): string {
    const meta: string[] = [`e#${String(hit.entryId)}`, `role=${hit.role}`];

    if (hit.toolName !== undefined) {
        meta.push(`tool=${sanitizeMetaValue(hit.toolName)}`);
    }

    if (hit.authorAtTime !== undefined) {
        meta.push(`author_at_time=${sanitizeMetaValue(hit.authorAtTime)}`);
    }

    const iso = formatTimestamp(hit.at);

    if (iso !== undefined) {
        meta.push(`at=${iso}`);
    }

    if (hit.offset !== undefined) {
        meta.push(`read offset=${String(hit.offset)}`);
    }

    if (hit.clipped === true) {
        meta.push(
            hit.clipReason === undefined
                ? "clipped=true"
                : `clipped=true (${sanitizeMetaValue(hit.clipReason)})`,
        );
    }

    return `${meta.join(" | ")}\n  ${hit.snippet}`;
}

export function clampedArg(
    value: unknown,
    name: string,
    fallback: number,
    min: number,
    max: number,
): number {
    if (value === undefined) {
        return fallback;
    }

    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`${name} must be a finite number.`);
    }

    return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function entryIdArg(
    value: number | undefined,
    name: string,
    min: 0 | 1,
): number | undefined {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {
        throw new Error(`${name} must be a ${min === 0 ? "non-negative" : "positive"} integer.`);
    }

    return value;
}

export function isWithheld(
    entry: NormalizedEntry,
    currentProvider: string | undefined,
    crossProvider: boolean,
): boolean {
    return (
        !crossProvider &&
        currentProvider !== undefined &&
        entry.providerAtTime !== undefined &&
        entry.providerAtTime !== currentProvider
    );
}

export function normalizeRecallEntry(
    entry: EntryRecord,
    edit: ContextEdit | undefined,
    entryProvider: string | undefined,
    redactText: (value: string) => string,
): NormalizedEntry | undefined {
    if (edit?.action === "omit") {
        return undefined;
    }

    if (!isCitableEntry(entry)) {
        return undefined;
    }

    const effectiveMessages = edit?.action === "replace" ? edit.messages : (entry.model ?? []);

    if (effectiveMessages.length === 0) {
        return undefined;
    }

    let role: RecallRole | undefined;
    let toolName: string | undefined;
    let authorAtTime: string | undefined;
    let at: number | undefined;
    const segments: string[] = [];

    for (const message of effectiveMessages) {
        if (!isCitableEntry(entry, message) || message.role === "system") {
            continue;
        }

        let body =
            message.role === "assistant"
                ? extractAssistantText(message.content, redactText)
                : extractTextAndImages(message.content);

        if (message.role !== "toolResult" && body.trim() === "") {
            continue;
        }

        if (message.role === "user") {
            const from = FROM_PREFIX.exec(body);

            if (from !== null) {
                authorAtTime ??= from[1]!;
                body = body.slice(from[0].length);
            }
        } else if (message.role === "toolResult") {
            toolName ??= message.toolName || "tool";
        }

        role ??= message.role;

        if (at === undefined && typeof message.timestamp === "number") {
            at = message.timestamp;
        }

        segments.push(body.replace(LINE_FROM_PREFIX, "$1[quoted-from: $2]"));
    }

    if (role === undefined || segments.length === 0) {
        return undefined;
    }

    const joined = segments.join("\n\n");
    const text = redactText(joined);
    const safeAuthor = authorAtTime === undefined ? undefined : redactText(authorAtTime);
    const safeTool = toolName === undefined ? undefined : redactText(toolName);
    const { clipped, reason: clipReason } = detectClippedSource(entry, text);

    return {
        entryId: Number(entry.id),
        role,
        text,
        ...(safeTool === undefined ? {} : { toolName: safeTool }),
        ...(safeAuthor === undefined ? {} : { authorAtTime: safeAuthor }),
        ...(at !== undefined && Number.isFinite(at) && at > 0 ? { at } : {}),
        clipped,
        ...(clipReason === undefined ? {} : { clipReason }),
        containedFencedExternalData: FENCED_EXTERNAL_DATA_RE.test(text),
        ...(entryProvider === undefined ? {} : { providerAtTime: entryProvider }),
    };
}

export function buildIncompleteSearchResult(
    budget: TurnBudget,
    params: {
        readonly query: string;
        readonly mode: RecallSearchMode;
        readonly role: RecallSearchRole;
        readonly beforeEntryId: number | undefined;
        readonly pageCeiling: number;
        readonly controlTail: number;
        readonly indexResult: ControlIndexResult;
    },
): TranscriptSearchResult {
    const { query, mode, role, beforeEntryId, pageCeiling, controlTail, indexResult } = params;
    const limitReason = indexResult.limitReason ?? "control_metadata";
    const limited = indexResult.limitExceeded === true;
    const continuation = !limited && beforeEntryId !== undefined;
    const header = [
        `Search query=${JSON.stringify(query)}`,
        `mode=${mode}`,
        `role=${role}`,
        "shown=0/0",
        ...(limited
            ? ["limitExceeded=true", `limitReason=${limitReason}`]
            : [
                  "truncated=true",
                  "indexingInProgress=true",
                  `indexedThrough=e#${String(indexResult.indexedThrough)}`,
              ]),
        `snapshotEntryId=${String(pageCeiling)}`,
        ...(continuation ? [`nextBeforeEntryId=${String(beforeEntryId)}`] : []),
    ].join(" | ");
    const body = limited
        ? `Total Recall is unavailable for this session epoch because its control metadata reached the supported safety ceiling (${formatLimitReason(limitReason)}). Retrying will not advance indexing; do not loop. Recall resumes automatically after a session reset, or verify live state directly.`
        : `Historical control metadata is still being indexed across a large unindexed gap (through e#${String(indexResult.indexedThrough)} of e#${String(controlTail)}). Call transcript_search again with the same parameters and snapshotEntryId=${String(pageCeiling)} to continue.`;
    const text = wrapEvidence(`${header}\n\n${body}`);

    budget.chars += text.length;

    return {
        text,
        details: {
            kind: "transcript_search",
            query,
            mode,
            role,
            totalHits: 0,
            ...(limited
                ? { limitExceeded: true, limitReason }
                : {
                      truncated: true,
                      indexingInProgress: true,
                      indexedThrough: indexResult.indexedThrough,
                  }),
            snapshotEntryId: pageCeiling,
            ...(continuation ? { nextBeforeEntryId: beforeEntryId } : {}),
            hits: [],
        },
    };
}

export function buildIncompleteReadResult(
    budget: TurnBudget,
    params: {
        readonly targetEntryId: number;
        readonly controlTail: number;
        readonly indexResult: ControlIndexResult;
    },
): TranscriptReadResult {
    const { targetEntryId, controlTail, indexResult } = params;
    const limitReason = indexResult.limitReason ?? "control_metadata";
    const limited = indexResult.limitExceeded === true;
    const text = wrapEvidence(
        limited
            ? `--- e#${String(targetEntryId)} [unsupported control limit] ---\nstatus=limit_exceeded | limitReason=${limitReason} | snapshotEntryId=${String(controlTail)}\nTotal Recall is unavailable for this session epoch because its control metadata reached the supported safety ceiling (${formatLimitReason(limitReason)}). Retrying will not advance verification; do not loop. Recall resumes automatically after a session reset, or verify live state directly.`
            : `--- e#${String(targetEntryId)} [indexing in progress] ---\nstatus=incomplete | indexedThrough=e#${String(indexResult.indexedThrough)} | snapshotEntryId=${String(controlTail)}\nHistorical control metadata (resets, edits, provider boundaries) is still being indexed across a large unindexed gap. Call transcript_read({ entryId: ${String(targetEntryId)} }) again to continue verification.`,
    );

    budget.chars += text.length;

    return {
        text,
        details: {
            kind: "transcript_read",
            targetEntryId,
            ...(limited
                ? { limitExceeded: true, limitReason }
                : { incomplete: true, indexedThrough: indexResult.indexedThrough }),
            snapshotEntryId: controlTail,
            entries: [],
        },
    };
}

export async function captureSnapshotTail(
    conversation: Conversation,
    maxAt: EntryId | undefined,
    callContext: Context,
): Promise<number> {
    const page = await conversation.entries(
        maxAt === undefined ? {} : { maxEntryId: maxAt },
        1,
        undefined,
        callContext,
    );

    return page.items.length > 0 ? Number(page.items[0]!.id) : 0;
}

export async function scanHeadMarkers(
    storage: Storage,
    id: ConversationId,
    snapshotTail: number,
    callContext: Context,
): Promise<HeadMarkerScanResult> {
    const epochs: CompactionEpochMarker[] = [];
    let latestResetId = 0;
    let cutoff: number | undefined = snapshotTail;

    for (let step = 0; step < MAX_HEAD_MARKER_STEPS; step++) {
        callContext.abortSignal?.throwIfAborted();

        const marker = await storage.findLatestHeadMarker(
            id,
            cutoff as unknown as EntryId,
            callContext,
        );

        if (marker === undefined) {
            return { latestResetId, epochs, complete: true };
        }

        const markerId = Number(marker.id);

        if (marker.kind === "pi.reset") {
            latestResetId = markerId;

            return { latestResetId, epochs, complete: true };
        }

        if (marker.kind === "pi.compaction") {
            const at = entryTimestamp(marker.model);

            epochs.push({
                compactionId: markerId,
                firstKept: Number(marker.head ?? 0),
                ...(at === undefined ? {} : { at }),
            });
        }

        if (markerId <= 1) {
            return { latestResetId, epochs, complete: true };
        }

        cutoff = markerId - 1;
    }

    return { latestResetId, epochs, complete: false };
}

export async function lookupReplacementEdit(
    storage: Storage,
    id: ConversationId,
    ref: RecallEditRef,
    editEntryCache: Map<number, EntryRecord | null>,
    callContext: Context,
): Promise<ContextEdit | undefined> {
    if (ref.action === "omit") {
        return { target: ref.target as unknown as EntryId, action: "omit" };
    }

    let editEntry = editEntryCache.get(ref.editEntryId);

    if (editEntry === undefined) {
        editEntry =
            (await storage.entry(id, ref.editEntryId as unknown as EntryId, callContext))?.entry ??
            null;
        editEntryCache.set(ref.editEntryId, editEntry);
    }

    const raw = editEntry?.edits?.[ref.editIndex];

    if (raw === undefined || Number(raw.target) !== ref.target) {
        return undefined;
    }

    return raw;
}

export interface VerifyCompactionSourcesDeps {
    enabled(): boolean;
    isEligible(id: ConversationId): boolean;
    conversation(id: ConversationId, ctx: Context): Promise<Conversation | undefined>;
    storage(): Storage;
    ensureControlIndex(
        id: ConversationId,
        conversation: Conversation,
        snapshotTail: number,
        headInfo: HeadMarkerScanResult,
        callContext: Context,
        options?: { persistOnComplete?: boolean },
    ): Promise<ControlIndexResult>;
    lookupVisibleEntry(
        id: ConversationId,
        entryId: number,
        callContext: Context,
    ): Promise<EntryRecord | undefined>;
    effective(
        id: ConversationId,
        entry: EntryRecord,
        editMap: ReadonlyMap<number, RecallEditRef>,
        editEntryCache: Map<number, EntryRecord | null>,
        callContext: Context,
    ): Promise<{ edit: ContextEdit | undefined; messages: readonly Message[] }>;
}

export async function verifyCompactionSourcesImpl(
    deps: VerifyCompactionSourcesDeps,
    id: ConversationId,
    candidateIds: Iterable<number>,
    options?: VerifyCompactionSourcesOptions,
): Promise<VerifiedCompactionSources> {
    const signal = options?.signal;

    signal?.throwIfAborted();

    const valid = new Map<number, VerifiedSourceInfo>();

    if (!deps.enabled() || !deps.isEligible(id)) {
        return { valid, latestResetId: 0, epochs: [] };
    }

    const wanted = new Set<number>();

    for (const candidate of candidateIds) {
        if (Number.isSafeInteger(candidate) && candidate >= 1) {
            wanted.add(candidate);
        }
    }

    const callContext =
        signal === undefined ? BACKGROUND_CONTEXT : withAbortSignal(signal, BACKGROUND_CONTEXT);
    const conversation = await deps.conversation(id, callContext);

    if (conversation === undefined) {
        return { valid, latestResetId: 0, epochs: [] };
    }

    // `options.at` only bounds the candidates; reset and edit controls come from the live tail.
    const liveTail = await captureSnapshotTail(conversation, undefined, callContext);

    if (liveTail === 0) {
        return { valid, latestResetId: 0, epochs: [] };
    }

    const candidateCeiling =
        options?.at === undefined ? liveTail : Math.min(Number(options.at), liveTail);

    if (!Number.isSafeInteger(candidateCeiling) || candidateCeiling <= 0) {
        return { valid, latestResetId: 0, epochs: [] };
    }

    const headInfo = await scanHeadMarkers(deps.storage(), id, liveTail, callContext);
    const indexResult = await deps.ensureControlIndex(
        id,
        conversation,
        liveTail,
        headInfo,
        callContext,
        { persistOnComplete: false },
    );

    // Fail closed: incomplete or capped controls never certify a carried citation.
    if (!indexResult.complete) {
        return {
            valid,
            latestResetId: indexResult.effectiveResetId,
            epochs: [...headInfo.epochs]
                .filter((epoch) => epoch.compactionId <= candidateCeiling)
                .reverse(),
            incomplete: true,
            ...(indexResult.limitExceeded === true
                ? {
                      limitExceeded: true,
                      ...(indexResult.limitReason === undefined
                          ? {}
                          : { limitReason: indexResult.limitReason }),
                  }
                : {}),
        };
    }

    const editMap = effectiveEditMapAt(indexResult.state.edits, liveTail);
    const editEntryCache = new Map<number, EntryRecord | null>();
    const epochs = headInfo.epochs
        .filter(
            (epoch) =>
                epoch.compactionId <= candidateCeiling &&
                editMap.get(epoch.compactionId)?.action !== "omit",
        )
        .reverse();
    const { effectiveResetId } = indexResult;

    for (const candidateId of wanted) {
        signal?.throwIfAborted();

        if (candidateId <= effectiveResetId || candidateId > candidateCeiling) {
            continue;
        }

        if (editMap.get(candidateId)?.action === "omit") {
            continue;
        }

        const entry = await deps.lookupVisibleEntry(id, candidateId, callContext);
        const normalized =
            entry === undefined
                ? undefined
                : normalizeRecallEntry(
                      entry,
                      (await deps.effective(id, entry, editMap, editEntryCache, callContext)).edit,
                      undefined,
                      (value: string) => value,
                  );

        if (normalized === undefined) {
            continue;
        }

        valid.set(candidateId, {
            entryId: candidateId,
            role: normalized.role,
            clipped: normalized.clipped,
            ...(normalized.clipReason === undefined ? {} : { clipReason: normalized.clipReason }),
        });
    }

    if (!deps.enabled() || !deps.isEligible(id)) {
        return { valid: new Map(), latestResetId: 0, epochs: [] };
    }

    return { valid, latestResetId: effectiveResetId, epochs };
}

export async function persistControlIndexState(
    harness: Pick<Harness, "commit">,
    id: ConversationId,
    control: Control,
    callContext: Context,
    active: () => boolean,
): Promise<void> {
    if (!active() || control.state.watermark <= control.persisted) {
        return;
    }

    const snapshot = cloneIndexState(control.state);

    let wrote = false;

    control.writing = snapshot.watermark;

    try {
        await harness.commit(async (tx) => {
            // Checked again on Durable's mutation line: a write must never land after an opt-out.
            if (!active()) {
                return;
            }

            const doc = await tx.doc(RecallIndexDoc, id);

            if (!active()) {
                throw new Error("recall index persist aborted: disabled");
            }

            if (doc.conversationId !== Number(id) || doc.watermark < snapshot.watermark) {
                writeRecallIndexState(doc, snapshot);
                wrote = true;
            }
        }, callContext);
        control.persisted = Math.max(control.persisted, snapshot.watermark);
    } catch {
        // The stored index only saves work after a restart; recall works without it.
        wrote = false;
    }

    if (!wrote && control.writing === snapshot.watermark) {
        control.writing = undefined;
    }
}
