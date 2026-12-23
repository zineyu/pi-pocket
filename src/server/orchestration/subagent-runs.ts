/**
 * How a subagent's run ended, in the words its record keeps: shared by the subagent tool's reports of Pi's work
 * (`extensions/subagents.ts`) and a person's own messages to a failed subagent (`commands/subagent-failures.ts`).
 */
import type { ConversationId } from "@earendil-works/pi-durable";

/** The text a subagent report starts with; the UI renders these as report cards. */
export const REPORT_PREFIX = "[subagent ";

/** Why a subagent that was stopped did not answer, in its report and its record. */
export const STOPPED = "stopped before it answered";

/** Why a subagent did not answer, for its report and its row: what went wrong, in a line, or that it was stopped. */
export function whyUnanswered(reason: string, detail: unknown): string {
    if (reason === "aborted") {
        return STOPPED;
    }

    if (reason === "no_model") {
        return "its model is not available here";
    }

    const text = typeof detail === "string" && detail.trim() !== "" ? detail : reason;

    // One line, and no "]", which ends a report's head.
    return text.replace(/\s+/g, " ").replace(/]/g, ")").trim().slice(0, 200);
}

/** Minimal subagent view fields needed to classify, cap, and summarize subagents on boards and session rows. */
export type SubagentSummaryEntry = {
    name: string;
    conversationId: ConversationId | number;
    busy: boolean;
    waiting?: boolean;
    stopped?: boolean;
    failed?: boolean;
    dealt?: boolean;
    reporting?: boolean;
    askedAt?: number;
    answeredAt?: number;
};

/** Where a subagent is. Waiting for an approval comes before working: it is working, held up. */
export type SubagentState = "waiting" | "working" | "failed" | "stopped" | "done";

/**
 * On the subagents board, a session's finished subagents (done, stopped, or failed and dealt with) past this many, the
 * oldest, are left out: the session list counts them, and the board says how many more there are. Those that work,
 * wait, failed with nobody dealing with it yet, or have a report on its way always show.
 */
const BOARD_FINISHED = 24;
const FAILED_AGENTS = 5;

export function subagentState(entry: SubagentSummaryEntry): SubagentState {
    if (entry.waiting === true) {
        return "waiting";
    }

    if (entry.busy) {
        return "working";
    }

    return entry.stopped === true ? "stopped" : entry.failed === true ? "failed" : "done";
}

/** A session's subagents as the board gets them: all but its oldest finished ones past `BOARD_FINISHED`. */
export function boardSubagents<T extends SubagentSummaryEntry>(entries: readonly T[]): T[] {
    const finished = (entry: T) =>
        entry.reporting !== true &&
        (["done", "stopped"].includes(subagentState(entry)) ||
            (subagentState(entry) === "failed" && entry.dealt === true));
    const done = entries.filter(finished);

    if (done.length <= BOARD_FINISHED) {
        return [...entries];
    }

    const when = (entry: T) => entry.answeredAt ?? entry.askedAt ?? 0;
    const kept = new Set(done.sort((a, b) => when(b) - when(a)).slice(0, BOARD_FINISHED));

    return entries.filter((entry) => !finished(entry) || kept.has(entry));
}

/**
 * How many of a session's subagents are in each state, without the empty ones, and how many of those that failed a
 * person dealt with (`dealt`): the rest need someone. Undefined for none at all.
 */
export function countSubagents(
    entries: readonly SubagentSummaryEntry[],
): (Partial<Record<SubagentState, number>> & { dealt?: number }) | undefined {
    if (entries.length === 0) {
        return undefined;
    }

    const counts: Partial<Record<SubagentState, number>> & { dealt?: number } = {};

    for (const entry of entries) {
        const state = subagentState(entry);

        counts[state] = (counts[state] ?? 0) + 1;

        if (state === "failed" && entry.dealt === true) {
            counts.dealt = (counts.dealt ?? 0) + 1;
        }
    }

    return counts;
}

export function failedSubagents(
    entries: readonly SubagentSummaryEntry[],
): { name: string; conversationId: number; at: number }[] {
    return entries
        .filter((entry) => subagentState(entry) === "failed" && entry.dealt !== true)
        .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))
        .slice(0, FAILED_AGENTS)
        .map((entry) => ({
            name: entry.name,
            conversationId: Number(entry.conversationId),
            at: entry.answeredAt ?? 0,
        }));
}
