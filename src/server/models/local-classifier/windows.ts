/**
 * Pure token-windowing and token-ID truncation helpers for Pulse Nano local classification.
 */
import { cpLen, cpSlice, type LocalHeadName, type LocalWindowSpec } from "./serialize.ts";

export interface TokenizerLike {
    encode(text: string): { ids: number[] };
}

export const RELAY_SERVE_MAX_WINDOWS = 12;
export const RELAY_WINDOW_TARGET_TOKENS = 360;
export const MEMORY_SERVE_MAX_WINDOWS = 6;

/** Format one relay/memory piece, prepending the opening line on later inbound windows. */
function formatWindowPiece(spec: LocalWindowSpec, piece: string, index: number): string {
    const body =
        spec.opening !== undefined && index > 0 && !piece.startsWith(spec.opening)
            ? `[opening: ${spec.opening}]\n…\n${piece}`
            : piece;

    return spec.wrap(body);
}

/** Order windows `[head, exactTail, ...middle]` so deadlines never miss either end. */
export function prioritizeEndpoints(windows: readonly string[], maxWindows: number): string[] {
    if (windows.length <= 2) {
        return [...windows];
    }

    const first = windows[0]!;
    const last = windows[windows.length - 1]!;
    const middle = windows.slice(1, -1);

    if (windows.length <= maxWindows) {
        return [first, last, ...middle];
    }

    const middleBudget = Math.max(0, maxWindows - 2);
    const picked: string[] = [];

    for (let i = 0; i < middleBudget; i += 1) {
        const index = Math.floor(((i + 0.5) * middle.length) / middleBudget);
        const item = middle[Math.min(middle.length - 1, index)]!;

        if (!picked.includes(item)) {
            picked.push(item);
        }
    }

    return [first, last, ...picked];
}

/**
 * Split a `LocalWindowSpec` into overlapping text windows guaranteed to encode to `<= maxLen`
 * tokens (including wrapper tags and `[opening: ...]` framing), covering both start and exact tail.
 */
export function buildTokenWindows(
    tokenizer: TokenizerLike,
    spec: LocalWindowSpec,
    maxLen: number,
    maxWindows: number,
    targetTokens = maxLen,
): string[] {
    const total = cpLen(spec.body);

    if (total === 0) {
        return [spec.wrap("")];
    }

    const effectiveMax = Math.max(64, Math.min(maxLen, targetTokens));
    const full = spec.wrap(spec.body);
    const fullTokens = tokenizer.encode(full).ids.length;

    if (fullTokens <= effectiveMax) {
        return [full];
    }

    const overhead = tokenizer.encode(
        formatWindowPiece(spec, "", spec.opening === undefined ? 0 : 1),
    ).ids.length;
    const bodyBudget = Math.max(48, effectiveMax - overhead - 8);
    const avgCharsPerToken = total / Math.max(1, fullTokens - overhead);
    const initialSpan = Math.max(
        32,
        Math.min(total, Math.floor(bodyBudget * avgCharsPerToken * 0.92)),
    );

    const fitWindow = (
        maxSpan: number,
        sliceFor: (span: number) => string,
        index: number,
    ): { span: number; wrapped: string } => {
        let span = Math.min(maxSpan, initialSpan);
        let wrapped = formatWindowPiece(spec, sliceFor(span), index);

        for (let attempt = 0; attempt < 6; attempt += 1) {
            const tokens = tokenizer.encode(wrapped).ids.length;

            if (tokens <= effectiveMax || span <= 16) {
                break;
            }

            const ratio = Math.min(0.85, bodyBudget / Math.max(1, tokens - overhead));

            span = Math.max(16, Math.floor(span * ratio));
            wrapped = formatWindowPiece(spec, sliceFor(span), index);
        }

        return { span, wrapped };
    };

    const windows: string[] = [];
    let start = 0;

    while (start < total && windows.length < maxWindows * 2) {
        const { span, wrapped } = fitWindow(
            total - start,
            (s) => cpSlice(spec.body, start, start + s),
            windows.length,
        );
        const end = start + span;

        windows.push(wrapped);

        if (end >= total) {
            break;
        }

        const stride = Math.max(16, Math.floor((end - start) * 0.78));

        start += stride;
    }

    const tailWrapped = fitWindow(
        total,
        (s) => cpSlice(spec.body, total - s, total),
        windows.length,
    ).wrapped;

    if (windows[windows.length - 1] !== tailWrapped) {
        windows.push(tailWrapped);
    }

    return prioritizeEndpoints(windows, maxWindows);
}

/**
 * Truncate token IDs to `maxLen` while preserving the closing special token (`[SEP]`).
 * For `run_outcome`, keep both the start (25%) and tail (75%) so closing questions or blockers
 * after long pasted output are never cut off.
 */
export function truncateTokenIds(
    ids: readonly number[],
    maxLen: number,
    headName: LocalHeadName,
): number[] {
    if (ids.length <= maxLen) {
        return [...ids];
    }

    if (maxLen <= 1) {
        return ids.slice(0, Math.max(0, maxLen));
    }

    if (headName === "run_outcome" && maxLen >= 8) {
        const headLen = Math.floor(maxLen * 0.25);
        const tailLen = maxLen - headLen;

        return [...ids.slice(0, headLen), ...ids.slice(ids.length - tailLen)];
    }

    return [...ids.slice(0, maxLen - 1), ids[ids.length - 1]!];
}
