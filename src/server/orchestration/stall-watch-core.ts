/**
 * Shared stall/loop supervision primitives for subagents and linked sessions.
 * Keeps durable task names, stored documents, and delivery/stop adapters in each caller.
 */
import {
    advanceLoopWatch,
    clock,
    hardLimitOf,
    LOOP_CHECK,
    type LoopWatchState,
    type RecentWork,
    span,
    type StallVerdict,
    type StallVerdictResult,
} from "./stall-facts.ts";

/** How often the stall watch stops a worker by itself until it answers again; after that, a person decides. */
export const MAX_STOPS = 2;

export interface SeenEntry {
    print: string;
    at: number;
}

export type SeenMap = Record<string, SeenEntry>;

export interface StallSpell {
    since: number;
    told?: true;
    stopped?: true;
    classified?: true;
}

export type StallVerdictSource = (
    state: Record<string, unknown>,
) => Promise<StallVerdictResult | StallVerdict | undefined>;

/** Carry forward progress-change timestamps and loop-watch streaks for currently active workers. */
export function trackActiveProgress<T>(
    items: readonly T[],
    keyOf: (item: T) => string,
    progressOfItem: (item: T) => string,
    prevSeen: SeenMap | undefined,
    prevLoops: Record<string, LoopWatchState> | undefined,
    at: number,
): { seen: SeenMap; loops: Record<string, LoopWatchState> } {
    const before = prevSeen ?? {};
    const oldLoops = prevLoops ?? {};
    const seen: SeenMap = {};
    const loops: Record<string, LoopWatchState> = {};

    for (const item of items) {
        const key = keyOf(item);
        const print = progressOfItem(item);
        const prev = Object.hasOwn(before, key) ? before[key] : undefined;

        seen[key] = { print, at: prev?.print === print ? prev.at : at };

        if (Object.hasOwn(oldLoops, key)) {
            loops[key] = oldLoops[key]!;
        }
    }

    return { seen, loops };
}

/** Build the structured classifier input payload describing a worker's current wait/recent calls. */
export function buildStallPayload(input: {
    address: string;
    waitingOn: string;
    quiet: number;
    since: number;
    callId?: string;
    ownTimeoutMs?: number;
    recent?: RecentWork;
}): Record<string, unknown> {
    return {
        address: input.address,
        waitingOn: input.waitingOn,
        quietFor: span(input.quiet),
        since: clock(input.since),
        ...(input.callId === undefined
            ? {}
            : {
                  call: {
                      id: input.callId,
                      ownTimeout:
                          input.ownTimeoutMs === undefined ? "none" : span(input.ownTimeoutMs),
                  },
              }),
        ...(input.recent === undefined ? {} : { recentCalls: input.recent.calls }),
        ...(input.recent?.output === undefined ? {} : { outputTail: input.recent.output }),
    };
}

/**
 * Evaluate soft stall reporting/classification, active loop-check eligibility, and hard-limit stops
 * for a single worker spell, mutating `spell` flags in place to preserve once-per-spell semantics.
 */
export function evaluateStallSpell(input: {
    address: string;
    waitingOn: string;
    callId?: string;
    ownTimeoutMs?: number;
    recent?: RecentWork;
    spell: StallSpell;
    loopState?: LoopWatchState;
    epoch: number;
    quiet: number;
    since: number;
    at: number;
    soft: number;
    hardLimit: number;
    stops: number;
    hasClassifier: boolean;
    checkActiveLoops: boolean;
}): {
    payload: Record<string, unknown>;
    hard: number;
    due: number;
    softAction: "none" | "classify" | "report";
    checkLoop: boolean;
    hardAction: "none" | "stop" | "exhausted";
} {
    const payload = buildStallPayload({
        address: input.address,
        waitingOn: input.waitingOn,
        quiet: input.quiet,
        since: input.since,
        callId: input.callId,
        ownTimeoutMs: input.ownTimeoutMs,
        recent: input.recent,
    });
    const hard = input.hardLimit <= 0 ? 0 : hardLimitOf(input.hardLimit, input.ownTimeoutMs);
    const due = Math.max(input.soft, input.ownTimeoutMs ?? 0);
    let softAction: "none" | "classify" | "report" = "none";
    let checkLoop = false;
    let hardAction: "none" | "stop" | "exhausted" = "none";

    if (
        input.quiet >= (input.spell.classified === true ? due * 2 : due) &&
        input.spell.told !== true
    ) {
        if (input.hasClassifier && input.spell.classified !== true) {
            input.spell.classified = true;
            softAction = "classify";
        } else {
            input.spell.told = true;
            softAction = "report";
        }
    } else if (
        input.checkActiveLoops &&
        input.spell.told !== true &&
        input.recent !== undefined &&
        input.recent.calls.length >= LOOP_CHECK.minCalls
    ) {
        const matched = input.loopState?.epoch === input.epoch ? input.loopState : undefined;

        if (matched?.warned !== true && input.at - (matched?.checkedAt ?? 0) >= LOOP_CHECK.ms) {
            checkLoop = true;
        }
    }

    if (hard > 0 && input.quiet >= hard && input.spell.stopped !== true) {
        input.spell.stopped = true;
        hardAction = input.stops >= MAX_STOPS ? "exhausted" : "stop";
    }

    return { payload, hard, due, softAction, checkLoop, hardAction };
}

/** Annotate a stall report line (inserting before a trailing `]` bracket when present). */
export function appendVerdictNote(text: string, verdict: "looping" | "stuck"): string {
    const note = `A classifier model reads its recent activity as ${verdict}.`;

    return text.endsWith("]") ? `${text.slice(0, -1)} ${note}]` : `${text} ${note}`;
}

/**
 * Evaluate held stall reports in parallel. `progressing` holds the line until 2x soft limit;
 * `looping` and `stuck` attach the verdict; a failed/timed-out call sends the plain line.
 */
export async function evaluateHeldStalls<TItem extends { state: Record<string, unknown> }>(
    items: readonly TItem[] | undefined,
    verdictOf: StallVerdictSource,
    textOfItem: (item: TItem) => string,
): Promise<{ entries: Array<{ item: TItem; text: string }>; sent: TItem[] }> {
    const list = items ?? [];

    if (list.length === 0) {
        return { entries: [], sent: [] };
    }

    const verdicts = await Promise.all(
        list.map((one) => verdictOf(one.state).catch(() => undefined)),
    );
    const entries: Array<{ item: TItem; text: string }> = [];
    const sent: TItem[] = [];

    for (const [index, item] of list.entries()) {
        const raw = verdicts[index];
        const verdict = typeof raw === "string" ? raw : raw?.verdict;
        const text = textOfItem(item);

        if (verdict === "looping" || verdict === "stuck") {
            entries.push({ item, text: appendVerdictNote(text, verdict) });
            sent.push(item);
        } else if (verdict !== "progressing") {
            entries.push({ item, text });
            sent.push(item);
        }
    }

    return { entries, sent };
}

/**
 * Evaluate active-worker loop checks in parallel and update hysteresis streaks.
 * Returns the items that crossed `LOOP_CHECK.streak` consecutive high-confidence `looping` verdicts.
 */
export async function evaluateLoopChecks<
    TItem extends { epoch: number; state: Record<string, unknown> },
>(
    items: readonly TItem[] | undefined,
    keyOf: (item: TItem) => string,
    previous: Record<string, LoopWatchState> | undefined,
    at: number,
    verdictOf: (state: Record<string, unknown>) => Promise<StallVerdictResult | undefined>,
): Promise<{ warned: TItem[]; loops: Record<string, LoopWatchState> }> {
    const loops: Record<string, LoopWatchState> = { ...(previous ?? {}) };
    const list = items ?? [];

    if (list.length === 0) {
        return { warned: [], loops };
    }

    const results = await Promise.all(
        list.map((one) => verdictOf(one.state).catch(() => undefined)),
    );
    const warned: TItem[] = [];

    for (const [index, item] of list.entries()) {
        const key = keyOf(item);
        const { next, warn } = advanceLoopWatch(loops[key], results[index], at, item.epoch);

        loops[key] = next;

        if (warn) {
            warned.push(item);
        }
    }

    return { warned, loops };
}
