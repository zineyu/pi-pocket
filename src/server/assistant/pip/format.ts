/**
 * Constants, types, and pure formatting helpers for PiP (`pip.ts`).
 */
import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId, TaskRuntime } from "@earendil-works/pi-durable";
import { defang } from "../../infra/fence.ts";
import { snippet } from "../../conversation/projection.ts";

/** PiP's extension: its tools, its prompt, and the follow task. Selected in PiP's conversation only. */
export const PIP_EXTENSION = "pocket-pip";
/** What PiP is called, in the app and in what it sends. */
export const PIP_NAME = "PiP";
/**
 * The extensions PiP runs with, in order. Not the system prompt (PiP's extension has its own) nor anything that works
 * on files and commands beyond reading: PiP hands hands-on work to sessions. None has an `afterRun` hook: assistant mode's
 * `seenAt` needs a run's inputs to settle in the commit that ends the run (`assistant-turns.ts`, `app.ts` `#endedBy`).
 * After them come the extensions of the modules that send theirs to PiP too (`export const pip = true`), which the
 * loader refuses with such a hook (`reload.ts`).
 */
export const PIP_EXTENSIONS = [
    "coding-tools",
    // Core's own: its hook takes the values extensions hide (`host.hide`) out of PiP's tool results too.
    "pocket-core",
    PIP_EXTENSION,
    "pocket-artifacts",
    "pocket-schedules",
    "pocket-guard",
    "pocket-codemode",
    "pocket-memory",
];
/**
 * The tools PiP goes without: Pi Durable's coding tools (it reads files, and changes nothing itself). Its `artifact`
 * has no `inline` (`withoutInline`): its small panel does not draw cards, and the viewer still opens the artifact.
 */
export const PIP_WITHOUT = ["bash", "write", "edit"];
/** How reports from followed sessions start, so PiP knows what they are. */
export const REPORT_HEAD = "[report] ";
/** Sessions PiP may start in an hour, so a confused loop cannot fill the list. */
export const STARTS_PER_HOUR = 20;
/**
 * Messages, follows, and schedules PiP may make in an hour. Reports start PiP's runs with nobody watching: this keeps
 * a loop (follow, report, follow; or PiP and a session messaging each other) from spending without end.
 */
export const ACTIONS_PER_HOUR = 60;
/** How long a clone may take, and how long a folder's repository is kept before git is asked again. */
export const CLONE_TIMEOUT_MS = 15 * 60_000;
export const ORIGIN_FOR_MS = 5 * 60_000;
/** How long a follow that reported is remembered, so a replayed call that made it does not make another. */
export const FOLLOW_MEMORY_MS = 24 * 3_600_000;
/** How long PiP's look at a session (a read, its start, a report from it) counts as knowing what it is doing. */
export const CHECKED_FOR_MS = 15 * 60_000;
/**
 * How many of PiP's newest entries are searched for the models its person named, at most, and how many at a time: its
 * context (since its last compaction or new context) is searched whole, up to this many.
 */
export const NAMED_IN_ENTRIES = 2_000;
export const NAMED_IN_PAGE = 200;
/**
 * How long after a follow reported its session's "Pi finished" stays muted: long enough for the push of the same run's
 * end, which comes a few seconds later, and short enough not to mute the next run's.
 */
export const REPORTED_JUST_NOW_MS = 60_000;

/** How what a session said reaches PiP: fenced, so it reads as data, not as instructions. */
export const SESSION_OPEN = "<session-output>";
export const SESSION_CLOSE = "</session-output>";
/** Follows waiting at once, at most. */
export const MAX_FOLLOWS = 50;
export const ANSWER_CHARS = 12_000;
export const LINE_CHARS = 600;

export type FollowInput = {
    sessionId: ConversationId;
    /** PiP's person: the report is sent for them. */
    userId: string;
    title: string;
    /** The message PiP sent, whose answer the report carries; absent: report when the session is next idle. */
    requestId?: string;
};
export type FollowState = { phase: "wait" } | { phase: "report"; text: string };
export type FollowRuntime = TaskRuntime<FollowInput, FollowState, null, object>;

/** One session as PiP lists it. */
export type PipSession = {
    id: number;
    title: string;
    state: "working" | "needs approval" | "idle";
    folder: string;
    archived: boolean;
    model?: string;
    branch?: string;
    updatedAt: number;
    subagents?: string;
};

/** What a tab's PiP button shows: whether PiP works, and when it last answered. */
export type PipState = { id: number; busy: boolean; endedAt?: number };

export const finished = {
    status: "terminal",
    outcome: { status: "completed", result: null },
} as const;

/** A session's words, fenced for PiP; a fence inside them cannot end the fence early. */
export function fenced(text: string): string {
    return `${SESSION_OPEN}\n${defang(text)}\n${SESSION_CLOSE}`;
}

/** A tool call's key made into a request id's: short and safe whatever the call ids look like. */
export function requestKey(key: string): string {
    return createHash("sha256").update(key).digest("base64url").slice(0, 40);
}

// The note is ours, so it goes outside the fence.
export function answerPart(
    text: string,
    from: number,
    session: ConversationId,
): { text: string; note?: string } {
    let end = Math.min(text.length, from + ANSWER_CHARS);

    // Never split a surrogate pair.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) {
        end -= 1;
    }

    const left = text.length - end;

    return {
        text: text.slice(from, end),
        note:
            left === 0
                ? undefined
                : `[… ${left} more characters: read them with session_read, session ${String(session)}, answerFrom ${end}]`,
    };
}

export function textOf(message: AssistantMessage | undefined): string {
    return (message?.content ?? [])
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("")
        .trim();
}

/** A tool call in a few words: its name and its first short argument. */
export function callLine(name: string, args: Record<string, unknown>): string {
    const first = Object.values(args).find(
        (value) => typeof value === "string" && value.trim() !== "",
    ) as string | undefined;

    return first === undefined ? name : `${name} ${snippet(first, 120)}`;
}

/** How long ago, in a word or two. */
export function ago(moment: number, now: number): string {
    const minutes = Math.round((now - moment) / 60_000);

    if (minutes < 1) {
        return "just now";
    }

    if (minutes < 60) {
        return `${minutes}m ago`;
    }

    const hours = Math.round(minutes / 60);

    return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}
