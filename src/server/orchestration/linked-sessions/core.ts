/**
 * Pure constants, types, run-end formatting, and git-place helpers for `LinkedSessions`.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    type AgentState,
    AssistantEntry,
    type Conversation,
    type ConversationId,
    type Harness,
    type LiveRun,
    type ModelRef,
    type Tx,
} from "@earendil-works/pi-durable";
import type { AppEventBus } from "../../kernel/app-events.ts";
import type { ConfigStore, User } from "../../kernel/config.ts";
import type { HiddenValues } from "../../conversation/hidden.ts";
import type { BackgroundTask, RunStop, SessionMeta } from "../../docs.ts";
import { UPLOAD_INPUT } from "../../conversation/entry-format.ts";
import { AppError } from "../../kernel/errors.ts";
import { INVISIBLE_CLASS, quoted } from "../../infra/fence.ts";
import type { Worktree } from "../../workspace/worktrees/index.ts";

export type StartSettings = { cwd: string; model: ModelRef; thinkingLevel: ModelThinkingLevel };
export type StartRequest = {
    title?: string;
    message: string;
    model?: string;
    thinking?: string;
    cwd?: string;
    worktree?: boolean;
};

export interface LinkedSessionsDeps {
    readonly harness: Pick<Harness, "snapshot" | "commit" | "observeCommits">;
    readonly config: Pick<ConfigStore, "subagentModels">;
    readonly models: ModelRuntime;
    readonly signInNeeded: (provider: string) => boolean;
    readonly closing: boolean;
    readonly attribution: { requesterOf(id: ConversationId): string | undefined };
    readonly spend: {
        check(user: User, id: ConversationId): void;
        heldBack(id: ConversationId, requestedBy?: string): string | undefined;
        onLimitsChanged(listener: () => void): () => void;
    };
    readonly events: Pick<AppEventBus, "on">;
    readonly hidden: Pick<HiddenValues, "replace">;
    readonly approvals: { forConversation(id: ConversationId): readonly unknown[] };
    readonly limits: { waits(): readonly { conversationId: number }[] };
    readonly providers: { problem(ref: ModelRef, fresh?: boolean): Promise<string | undefined> };
    readonly schedules: {
        list(id: ConversationId): Promise<readonly { every?: unknown; paused?: unknown }[]>;
    };
    readonly background: {
        list(id: ConversationId): Promise<readonly BackgroundTask[]>;
        stop(id: ConversationId, jobId: string, by: "pi" | "person"): Promise<unknown>;
    };
    readonly commands: {
        gate(tx: Tx, id: ConversationId): Promise<void>;
        inPlace<T>(
            cwd: string,
            isolated: boolean,
            label: string,
            create: (place: { cwd: string; worktree?: Worktree }) => Promise<T>,
        ): Promise<T>;
        abort(
            id: ConversationId,
            user: User,
            options?: { by?: "person" | "deadline" | "lead"; note?: string },
        ): Promise<{ withdrawn: number }>;
        submit(
            id: ConversationId,
            user: User,
            request: { text: string; requestId: string; mode?: "steer" | "followUp" },
            via?: string,
            admission?: {
                beforeSubmit(): Promise<{ user: User; context: Context }>;
                afterSubmit(): void;
                keep?: true;
            },
            checkCurrent?: () => void,
            checkPolicy?: (tx: Tx) => Promise<void>,
        ): Promise<unknown>;
    };
    now(): number;
    log(line: string): void;
    canSee(user: User, id: ConversationId): boolean;
    requireSee(user: User, id: ConversationId): void;
    steeringUser(id: ConversationId, personId: string | undefined): User | undefined;
    cwdOf(id: ConversationId): string;
    workspaceScheme(cwd: string): string | undefined;
    resolveCwd(cwd: string, signal?: AbortSignal): Promise<string>;
    isIsolatedWorkspace(cwd: string): boolean;
    isIsolatedConversation(id: ConversationId): boolean;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    sessions(): readonly {
        id: number;
        title?: string;
        cwd: string;
        busy: boolean;
        archived?: boolean;
        updatedAt: number;
        linkedFrom?: { id: number };
        failure?: string;
        waiting?: boolean;
        background?: number;
    }[];
    linkedFamilyIds(source: ConversationId, user: User): number[];
    isBusy(id: ConversationId): boolean;
    runAt(id: ConversationId): number | undefined;
    runFailure(id: ConversationId): string | undefined;
    runStop(id: ConversationId): RunStop | undefined;
    endedBy(id: ConversationId): { at: number; settled: ReadonlySet<number> } | undefined;
    inboxCount(id: ConversationId): number;
    backgroundCount(id: ConversationId): number;
    waitingForPerson(id: ConversationId): boolean;
    setStep(id: ConversationId, step: SessionMeta["step"]): void;
    scheduleRoom(id: ConversationId): void;
    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void;
    stopToolCall(id: ConversationId, callId: string): Promise<boolean>;
    classifyRunOutcome(
        id: ConversationId,
        answerId: number,
        answer: string,
    ): Promise<string | undefined>;
    isClosingError(error: unknown): boolean;
    agentState(id: ConversationId): Promise<AgentState | undefined>;
    conversation(id: ConversationId): Promise<Conversation>;
}

/** Stable key identifying one active run, or `null` when idle. */
export function runKey(run: LiveRun | undefined): string | null {
    if (run === undefined) {
        return null;
    }

    if (run.first !== undefined) {
        return `e:${run.first}`;
    }

    if (run.inputs[0] !== undefined) {
        return `s:${run.inputs[0]}`;
    }

    return `t:${run.taskId}`;
}

/** A start that a repeat already made: the worktree made for it is discarded (`SessionCommands.inPlace`). */
export class Made extends Error {
    readonly session: ConversationId;

    constructor(session: ConversationId) {
        super("A repeat made this linked session already.");
        this.session = session;
    }
}
export const settingsOf = (agent: AgentState) =>
    JSON.stringify({
        cwd: agent.cwd,
        model: agent.model,
        thinkingLevel: agent.thinkingLevel ?? "off",
    });

/**
 * How long a call's record is kept, and how many: a call that runs again after a restart (the server down for a while)
 * still finds it. A call older than this is long settled.
 */
export const KEEP_CALLS_MS = 30 * 24 * 60 * 60 * 1000;
export const KEEP_CALLS = 1000;
/** The longest message a linked session gets, and the longest title. */
export const MAX_MESSAGE = 20_000;
export const MAX_TITLE = 120;
/** The longest step a session says it is at, and the most minutes left it may give. */
export const MAX_STEP = 80;
export const MAX_ETA_MINUTES = 24 * 60;
/** How much of a linked session's final answer its report carries: head + tail, with the rest readable via `team read`. */
export const MAX_REPORT = 6_000;
export const REPORT_HEAD = 3_000;
export const REPORT_TAIL = MAX_REPORT - REPORT_HEAD;
/** Maximum characters returned by one read-only `linkedSessions.read` page. */
export const MAX_READ_SLICE = 12_000;
export const INVISIBLE = new RegExp(`[${INVISIBLE_CLASS}]`, "gu");

export function tooLong(message: string): void {
    if (message.length > MAX_MESSAGE) {
        throw new AppError(
            "too_large",
            `A message to a linked session is at most ${String(MAX_MESSAGE)} characters.`,
        );
    }
}

export type StoppedJob = { id: string; command: string };
export type CallOutcome =
    | { busy: boolean; stopping?: boolean; withdrawn?: number; jobs?: StoppedJob[] }
    | { archived: boolean; repeating: number }
    | { take: boolean }
    | { sent: { busy: boolean; queued: number } }
    | { compaction: { status: "started" | "running"; taskId: number } };
export type CallRecord = {
    conversationId?: number;
    by?: string;
    at: number;
    interruptRun?: string | null;
    result?: CallOutcome;
};

/** The record of call `token` in `calls`, made when there is none, the oldest pruned only when full. */
export function recordOf(
    calls: { items: Record<string, CallRecord> },
    token: string,
    now: number,
): CallRecord {
    const known = calls.items[token];

    if (known !== undefined) {
        return known;
    }

    const keys = Object.keys(calls.items);

    if (keys.length >= KEEP_CALLS) {
        for (const key of keys) {
            if (now - calls.items[key]!.at >= KEEP_CALLS_MS) {
                delete calls.items[key];
            }
        }

        const remaining = Object.keys(calls.items);

        if (remaining.length >= KEEP_CALLS) {
            remaining.sort((a, b) => calls.items[a]!.at - calls.items[b]!.at);

            for (let i = 0; i <= remaining.length - KEEP_CALLS; i++) {
                delete calls.items[remaining[i]!];
            }
        }
    }

    calls.items[token] = { at: now };

    return calls.items[token];
}

export const running = (job: BackgroundTask) =>
    job.status === "running" || job.status === "starting";

/** How often owed run-end reports are tried again, besides each change of a spend limit. */
export const OWED_RETRY_MS = 30_000;
/** How far back the sweep at start looks for run ends that did not reach their lead. */
export const SWEEP_MS = 24 * 60 * 60 * 1000;
/** How many of a transcript's newest entries the sweep reads for a run's answer and input. */
export const SWEEP_ENTRIES = 512;
/** How many of a session's newest runs the sweep reports at most. */
export const MAX_SWEPT = 5;
/** How many failed runs' counts of withdrawn lead messages a session keeps, for their reports (`#unstrand`). */
export const MAX_WITHDRAWN = 20;

/**
 * What a run-end report says, and the entries that name it: `anchor` keys it. For the sweep, `latest` is the newest entry,
 * which keyed it before 0.33.0.
 */
export type RunEnd = {
    outcome: "done" | "failed" | "aborted";
    failure?: string;
    stop?: RunStop;
    answer?: number;
    anchor: number;
    latest?: number;
};

/** How long a change to a file counts for the same-file note, and how many changes and folders memory keeps. */
export const CHANGED_MS = 60 * 60 * 1000;
export const KEEP_CHANGES = 2000;

/** Each folder's repository, for the same-file note: its main `.git` folder and its top folder, or none. */
const places = new Map<string, { repo?: string; top: string }>();

/** The main `.git` folder of a repository: `.git` itself, or the one a worktree's `.git` file points into. */
export function repoOf(dotGit: string): string {
    try {
        if (statSync(dotGit).isDirectory()) {
            return dotGit;
        }

        const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
        const dir = target === undefined ? dotGit : resolve(dirname(dotGit), target);

        return basename(dirname(dir)) === "worktrees" ? dirname(dirname(dir)) : dir;
    } catch {
        return dotGit;
    }
}

/**
 * Where a file is, for the same-file note: its repository and its path from that repository's top, so two worktrees of
 * one repository match; or its own real path when it is in none.
 */
export function placeOf(path: string): string {
    let file = path;

    // The file itself when it is there (a link counts as its target), else its folder: a file not written yet.
    try {
        file = realpathSync.native(path);
    } catch {
        try {
            file = join(realpathSync.native(dirname(path)), basename(path));
        } catch {
            // A folder that is not there yet: the path as given.
        }
    }

    const folder = dirname(file);

    let place = places.get(folder);

    if (place === undefined) {
        let at = folder;

        while (!existsSync(join(at, ".git")) && dirname(at) !== at) {
            at = dirname(at);
        }

        place = existsSync(join(at, ".git"))
            ? { repo: repoOf(join(at, ".git")), top: at }
            : { top: folder };

        if (places.size >= KEEP_CHANGES) {
            places.clear();
        }

        places.set(folder, place);
    }

    return place.repo === undefined ? file : `${place.repo}:${relative(place.top, file)}`;
}

/** Keep `map` (oldest first) under `KEEP_CHANGES`: what is older than an hour goes first, then the oldest. */
export function trim(map: Map<string, { at: number }>, now: number): void {
    if (map.size < KEEP_CHANGES) {
        return;
    }

    for (const [key, each] of map) {
        if (now - each.at > CHANGED_MS) {
            map.delete(key);
        }
    }

    for (const key of map.keys()) {
        if (map.size < KEEP_CHANGES) {
            break;
        }

        map.delete(key);
    }
}

/** Entries that hold a message to Pi. */
export const INPUTS = new Set(["pi.user", UPLOAD_INPUT]);

/** A run as its transcript shows it: its newest input, and its newest assistant message with how that ended. */
export type RunEntries = { input?: number; answer?: number; stopReason?: string };

/**
 * The newest runs in `id`'s transcript, newest first: at most `max`, none past a reset of the context, and none that took
 * its input before `since`. Each goes from a message to Pi to the newest assistant message after it. An older part that
 * ends in a tool call, or in no answer, or in an answer by the task that then took the next message into the same run (a
 * steer or a follow-up), belongs to the run after it, so it is left out.
 */
export async function recentRuns(
    tx: Tx,
    id: ConversationId,
    since: number,
    max: number,
): Promise<RunEntries[]> {
    const runs: RunEntries[] = [];
    let answer: { answer: number; stopReason?: string } | undefined;
    // The task that placed the input after the part read so far: one that wrote the answer before it took that input
    // into the same run.
    let placedBy: string | undefined;
    let cursor: Parameters<Tx["scanEntries"]>[2];
    let read = 0;

    do {
        const page = await tx.scanEntries({ conversationId: id, order: "descending" }, 64, cursor);

        for (const entry of page.items) {
            if (entry.kind === "pi.reset") {
                return runs;
            }

            if (INPUTS.has(entry.kind)) {
                const at = (entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp;

                if ((at ?? 0) < since) {
                    return runs;
                }

                if (
                    runs.length === 0 ||
                    (answer !== undefined && answer.stopReason !== "toolUse")
                ) {
                    runs.push({ input: Number(entry.id), ...answer });
                }

                if (runs.length >= max) {
                    return runs;
                }

                answer = undefined;
                placedBy = entry.byTaskId === undefined ? undefined : String(entry.byTaskId);
                continue;
            }

            if (answer === undefined && AssistantEntry.is(entry)) {
                const stopReason = (entry.model?.[0] as { stopReason?: string } | undefined)
                    ?.stopReason;
                const continued =
                    placedBy !== undefined && String(entry.byTaskId ?? "") === placedBy;

                answer = {
                    answer: Number(entry.id),
                    ...(continued
                        ? { stopReason: "toolUse" }
                        : stopReason === undefined
                          ? {}
                          : { stopReason }),
                };
            }
        }

        read += page.items.length;
        cursor = page.next;
    } while (cursor !== undefined && read < SWEEP_ENTRIES);

    return runs;
}

/**
 * The report of `run`: its outcome when given, else what its answer says (none, a stopped one, or one that called a tool
 * the run never answered: stopped; a failed one with no known line: nothing). Keyed by its answer when done, else its
 * input, else `latest`. The newest run that the sweep reports (`swept`) keeps `latest` for the key before 0.33.0, and
 * gives nothing when the transcript shows no run (a reset after it).
 */
export function endOf(
    run: RunEntries,
    outcome: RunEnd["outcome"] | undefined,
    failure: string | undefined,
    stop: RunStop | undefined,
    latest: number,
    swept: boolean,
): RunEnd | undefined {
    const ended =
        outcome ??
        (run.answer === undefined || run.stopReason === "aborted" || run.stopReason === "toolUse"
            ? "aborted"
            : run.stopReason === "error"
              ? undefined
              : "done");

    if (ended === undefined || (swept && run.input === undefined && run.answer === undefined)) {
        return undefined;
    }

    return {
        outcome: ended,
        ...(failure === undefined ? {} : { failure }),
        ...(stop === undefined ? {} : { stop }),
        ...(ended === "done" && run.answer !== undefined ? { answer: run.answer } : {}),
        anchor: (ended === "done" ? run.answer : run.input) ?? latest,
        ...(swept ? { latest } : {}),
    };
}

/**
 * What a lead hears of a run that was stopped, after "Linked session ADDRESS ": who or what stopped it, and what to do.
 * Each starts with "was stopped", as the app shows such a report.
 */
export function stoppedWords(stop: RunStop | undefined): string {
    // Outside the fence: a person's name and a note are data, quoted.
    const who = stop?.who === undefined ? "a person" : quoted(stop.who, 60);
    const note = stop?.note === undefined ? "" : quoted(stop.note);

    switch (stop?.by) {
        case "person":
            return `was stopped by ${who}. Do not send it the work again unless the person asks.`;
        case "spend":
            return `was stopped: a spend limit was reached${note === "" ? "" : ` (${note})`}. Tell the person.`;
        case "interrupt":
            return `was stopped by an Interrupt from ${who}, and works on the new message now.`;
        case "access":
            return `was stopped: ${who} can no longer use it.`;
        case "deadline":
            return `was stopped by Pi Pocket: it made no progress${note === "" ? "" : ` for ${note}`}. Send it the work again if it is still needed.`;
        default:
            return "was stopped before it answered. Send it the work again if it is still needed.";
    }
}

/** Stable across restarts, short enough that Commands.submit preserves the entire request key. */
export function callKey(source: ConversationId, key: string): string {
    return createHash("sha256").update(`${source}:${key}`).digest("hex");
}
