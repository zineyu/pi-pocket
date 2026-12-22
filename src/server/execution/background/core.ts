/**
 * Pure constants, types, state summaries, byte-range helpers, and log-segment primitives for background tasks.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { ConversationId, TaskRuntime } from "@earendil-works/pi-durable";
import type { BackgroundJobSummary, BackgroundTask } from "../../docs.ts";
import { AppError } from "../../kernel/errors.ts";
import { DEFAULT_QUIET_MINUTES, DEFAULT_TASK_QUIET_MINUTES } from "../deadline.ts";
export { BACKGROUND_MARKER } from "../processes/index.ts";

/** The extension that runs background tasks; while it is off, none can start and their watches wait. */
export const BACKGROUND_EXTENSION = "pocket-background";
/** How a background task's message to Pi starts, so Pi (and people reading along) know where it came from. */
export const BACKGROUND_PREFIX = "[background] ";

/**
 * What the owner can change in Extensions. `running`: how many tasks may run at once in one session.
 * `commandQuietMs`: how long a command Pi runs (bash) may print nothing before it is stopped (`deadline.ts`).
 * `taskQuietMs`: the same for a background task, unless its start says otherwise. 0: no limit.
 * `heavy`: how many heavy tasks run at once on this machine, across sessions.
 */
export type BackgroundLimits = {
    running: number;
    commandQuietMs: number;
    taskQuietMs: number;
    heavy: number;
};
export const DEFAULT_BACKGROUND_LIMITS: Readonly<BackgroundLimits> = {
    running: 10,
    commandQuietMs: DEFAULT_QUIET_MINUTES * 60_000,
    taskQuietMs: DEFAULT_TASK_QUIET_MINUTES * 60_000,
    heavy: 1,
};

/** A task as Pi and people see it: `queued` while a heavy task waits for its turn. */
export type BackgroundView = BackgroundTask & { queued?: true };
export type BackgroundJobView = BackgroundJobSummary & { queued?: true };

/** A part of a task's output, in bytes from its very start. */
export type ByteRange = { from: number; to: number };

export const MAX_COMMAND = 4000;
/** How much a read gives Pi, and how much of the end of the output Pi's message holds. */
export const READ_CHARS = 20_000;
export const JOB_LIMIT = 20;
export const ADVERSE_LIMIT = 10;
export const TELL_CHARS = 3000;
/** How much of an ended task's output an extension's end summary reads. */
export const SUMMARY_TAIL_CHARS = 200_000;
/** How long a message waits, in a session that is idle, for the tasks that end a moment after its own. */
export const GATHER_MS = 2_000;
/** How much of a task's output one look in Background shows, and at most how much it asks for. */
export const WATCH_CHARS = 20_000;
export const WATCH_CHARS_MAX = 200_000;
/** How far into what a look in Background passes over it looks for a line's start, so no line shows cut in two. */
export const WATCH_LINE = 4096;
/** Terminal escape codes (colors, cursor moves): some tools print them even when nobody reads a terminal. */
export const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * A heavy task's turn: the wrapper takes a free one of the lock files `heavy.<n>.lock` (`flock`) before its command
 * runs, and holds it on fd 9 until it ends. The kernel frees a lock when its holder dies, so nothing is left to clear
 * after a crash or a stop. Before each try it reads the owner's count again from `heavy.turns`. With a lock, it counts
 * the other locks held (a lock that `flock -n` cannot take is held), also those past a count the owner lowered since:
 * with as many as the count, it gives its lock back. While it waits, `<id>.queued` is there, and it tries again each
 * second. It writes its marker in the lock it keeps, which says whose turn it is. A lock it cannot take for another
 * reason than a holder (no lock file, an old `flock`) lets it run at once rather than wait for good.
 */
export const TURN =
    'if [ -n "$turn" ]; then i=0; queued="${out%.exit}.queued"; while exec 9>>"$turn.$i.lock"; do ' +
    'read -r n < "$turn.turns" && [[ $n =~ ^[1-9][0-9]*$ ]] && turns=$n; flock -n -E 75 9; taken=$?; ' +
    'if [ $taken = 0 ]; then held=0; for f in "$turn".*.lock; do [ "$f" = "$turn.$i.lock" ] || { flock -n -E 75 8 8>>"$f"; [ $? != 75 ] || held=$((held + 1)); }; done; ' +
    'if [ $held -ge $turns ]; then exec 9>&-; taken=75; else printf "%s" "$PI_POCKET_BACKGROUND" > "$turn.$i.holder.$$" && mv -f "$turn.$i.holder.$$" "$turn.$i.holder"; fi; fi; ' +
    '[ $taken = 75 ] || break; i=$(( (i + 1) % turns )); if [ $i = 0 ]; then : > "$queued"; sleep 1; fi; done; rm -f "$queued"; fi; ';

/**
 * After its command, a heavy task keeps its turn while another live process of its group runs (a child the command
 * started with `&`, which the watch counts as the task's): the wrapper looks in `/proc` each second (Linux, as turns).
 */
export const HOLD =
    '; if [ -n "$turn" ]; then while :; do others=; for s in /proc/[0-9]*/stat; do [ "$s" = "/proc/$$/stat" ] && continue; read -r line < "$s" || continue; set -- ${line##*) }; [ "$3" = "$$" ] && [ "$1" != Z ] && others=1 && break; done; [ -z "$others" ] && break; sleep 1; done; fi';

/**
 * Runs the command in a child shell, so that an `exit` in it ends only that shell, with its output and errors through
 * `split` into segments of the log: `<id>.log.aaaaaa`, `.aaaaab`, … Old segments can then go whole, by a deletion,
 * without rewriting a file the command still writes to. The command's exit code, and `split`'s, are written once the
 * pipe ends: a log that failed (a full disk) is told, not hidden behind the command's code. A stop
 * signals the whole group, the wrapper too, so a stopped command leaves no exit code. Neither gets fd 9, a heavy
 * task's turn: a daemon the command leaves cannot keep it.
 */
export const WRAPPER =
    "cmd=$PI_POCKET_BACKGROUND_COMMAND; out=$PI_POCKET_BACKGROUND_EXIT; log=$PI_POCKET_BACKGROUND_LOG; size=$PI_POCKET_BACKGROUND_SEGMENT; turn=$PI_POCKET_BACKGROUND_TURN; turns=$PI_POCKET_BACKGROUND_TURNS; unset PI_POCKET_BACKGROUND_COMMAND PI_POCKET_BACKGROUND_EXIT PI_POCKET_BACKGROUND_LOG PI_POCKET_BACKGROUND_SEGMENT PI_POCKET_BACKGROUND_TURN PI_POCKET_BACKGROUND_TURNS; " +
    TURN +
    'bash -c "$cmd" 9>&- 2>&1 | split -a 6 -b "$size" - "$log" 9>&-; codes=("${PIPESTATUS[@]}"); printf "%s %s" "${codes[0]}" "${codes[1]}" > "$out"' +
    HOLD;
/** How often a watch reads a task's CPU time, at most: a task that used a fifteenth of a core since is at work. */
export const CPU_LOOK_MS = 15_000;
export const CPU_SHARE = 1 / 15;
/** The size of a log's segments, unless a test sets another; each task keeps the size it started with. */
export const SEGMENT_BYTES = 4 * 1024 * 1024;
/** How often a watch keeps its task's log short, whatever its looks at the processes. */
export const TICK_MS = 250;
/** The time over which steady output is measured against `sizes.sustained`. */
export const SUSTAINED_MS = 10_000;
/** A segment's name after its task's prefix: six letters, `aaaaaa` the first (enough for 300 million segments). */
export const SEGMENT_NAME = /^[a-z]{6}$/;

/** A segment's number from its letters. */
export function segmentIndex(name: string): number {
    let index = 0;

    for (const char of name) {
        index = index * 26 + (char.charCodeAt(0) - 97);
    }

    return index;
}

export type WatchInput = { backgroundId: string };
export type WatchState = { phase: "watch" } | { phase: "tell" };
export type Runtime = TaskRuntime<WatchInput, WatchState, null, object>;
export type ProcessEvidence = {
    group: boolean | undefined;
    left: number[];
    processAlive: boolean | undefined;
    processObservedAt: number;
};

export const finished = {
    status: "terminal",
    outcome: { status: "completed", result: null },
} as const;

/** Tests only: thrown by `beforeRecord`, it cuts a start off as a crash would, leaving its reservation and process. */
export class StartCutOff extends Error {}

export type BackgroundStart = {
    command: string;
    jobId?: string;
    expectedAttempt?: string;
    /** How long it may print nothing before it is stopped; 0: no limit. Left out: the owner's setting. */
    quietMinutes?: number;
    /** Whether Pi gets a message when it ends: true unless Pi says otherwise. */
    notify?: boolean;
    /** It loads the machine (a benchmark, a full test suite): it waits for a turn, `limits.heavy` at once. */
    heavy?: boolean;
    /** Whom Pi works for. */
    requestedBy?: string;
    /** The same key starts the same task once: a tool call replayed after a restart finds the one it started. */
    key?: string;
};

export function currentAttempt(
    items: Record<string, BackgroundTask>,
    jobId: string,
    expectedAttempt: string,
): BackgroundTask {
    const item = Object.hasOwn(items, expectedAttempt) ? items[expectedAttempt] : undefined;

    if (item === undefined || item.superseded || item.jobId !== jobId) {
        throw new AppError(
            "conflict",
            "The job or expected attempt is no longer current. Check jobs.",
        );
    }

    return item;
}

export function summary(item: BackgroundTask): BackgroundJobSummary {
    const outcome = item.launchFailed
        ? "failure"
        : item.status === "stopped" && (item.timedOut || item.why?.endsWith(", its quiet limit"))
          ? "timeout"
          : item.status === "stopped" || item.status === "lost"
            ? item.status
            : item.status !== "exited"
              ? undefined
              : item.code === 0 && item.logFailed === undefined
                ? "exited"
                : "failure";

    return {
        jobId: item.jobId,
        attemptId: item.id,
        attempt: item.attempt ?? 1,
        ...(item.resumedFrom === undefined ? {} : { resumedFrom: item.resumedFrom }),
        startedAt: item.startedAt,
        status: item.status,
        ...(outcome === undefined ? {} : { outcome }),
        ...(item.endedAt === undefined ? {} : { endedAt: item.endedAt }),
        ...(item.code === undefined ? {} : { code: item.code }),
        ...(item.processObservedAt === undefined
            ? {}
            : { processObservedAt: item.processObservedAt }),
        ...(item.processAlive === undefined ? {} : { processAlive: item.processAlive }),
        ...(item.lastOutputAt === undefined ? {} : { lastOutputAt: item.lastOutputAt }),
        ...(item.outputBytes === undefined ? {} : { outputBytes: item.outputBytes }),
    };
}

export function recordObservation(
    stored: BackgroundTask,
    observation: { processAlive: boolean | undefined; processObservedAt: number },
): void {
    stored.processObservedAt = observation.processObservedAt;

    if (observation.processAlive === undefined) {
        delete stored.processAlive;
    } else {
        stored.processAlive = observation.processAlive;
    }
}

export function recentAdverse(items: BackgroundJobSummary[]): BackgroundJobSummary[] {
    return items
        .filter((row) => row.outcome !== undefined && row.outcome !== "exited")
        .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
        .slice(0, ADVERSE_LIMIT);
}

// ─── Words ──────────────────────────────────────────────────────────────────

/** A length of time in words: 45s, 3m 12s, 3m 05s, 2h 05m. */
export function duration(ms: number): string {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
    }

    return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

export function isLiveBackgroundTask(item: BackgroundView): boolean {
    return (
        item.status === "running" ||
        item.status === "starting" ||
        (item.left !== undefined && item.left.length > 0)
    );
}

export type LiveBackgroundTaskState = "none" | "live" | "uncertain" | "interrupted";

/**
 * Whether `id` or any of its subagents has a live background task (including ended commands with live `left`
 * processes). Fails closed as `"uncertain"` on lookup error, or `"interrupted"` if `interrupted()` fires.
 */
export interface LiveBackgroundTaskStateDeps {
    conversationsOf(id: ConversationId): ConversationId[];
    readonly background: {
        list(id: ConversationId): Promise<readonly BackgroundView[]>;
    };
}

export async function liveBackgroundTaskState(
    app: LiveBackgroundTaskStateDeps,
    id: ConversationId,
    options: { interrupted?: () => boolean } = {},
): Promise<LiveBackgroundTaskState> {
    for (const each of app.conversationsOf(id)) {
        if (options.interrupted?.() === true) {
            return "interrupted";
        }

        const tasks = await app.background.list(each).catch(() => undefined);

        if (tasks === undefined) {
            return "uncertain";
        }

        if (tasks.some(isLiveBackgroundTask)) {
            return "live";
        }
    }

    return "none";
}

/** How a task ended, in words, with what it left running. */
export function outcome(item: BackgroundView): string {
    const left = item.left?.length ?? 0;

    return left === 0
        ? ending(item)
        : `${ending(item)}; ${left === 1 ? "1 process it started still runs" : `${left} processes it started still run`} outside it (a daemon: pid ${item.left!.join(", ")}), which a stop ends`;
}

export function ending(item: BackgroundView): string {
    switch (item.status) {
        case "starting":
            return "starting";
        case "running":
            return item.queued ? "queued: it waits for a turn among the heavy tasks" : "running";
        case "stopped":
            if (item.by === "person") {
                return "stopped by a person";
            }

            return item.why === undefined ? "stopped" : `stopped by Pi Pocket: ${item.why}`;
        case "lost":
            return item.pid === 0
                ? "has an unknown outcome: a restart cut its start off, and no process or exit code of it was found (it may have run and ended, or never started)"
                : "ended without an exit code (killed by a signal, or the machine restarted)";
        default:
            return item.logFailed === undefined
                ? `exited with code ${item.code ?? "?"}`
                : `exited with code ${item.code ?? "?"}, but its log failed (split exited with code ${item.logFailed}; a full disk?), so its output may stop short`;
    }
}

/** Wait `ms`, or less when `signal` aborts; it leaves no listener behind either way. */
export function wait(ms: number, signal?: AbortSignal): Promise<void> {
    // An aborted signal fires no more: an abort listener added now would never run.
    if (signal?.aborted) {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", done);
            resolve();
        };

        const timer = setTimeout(done, ms);

        signal?.addEventListener("abort", done, { once: true });
    });
}

// ─── Bytes ──────────────────────────────────────────────────────────────────

/** Bytes at the end of `buffer` that begin a character still to be completed. */
export function openTail(buffer: Buffer): number {
    for (let back = 1; back <= Math.min(3, buffer.length); back++) {
        const byte = buffer[buffer.length - back]!;

        if ((byte & 0xc0) === 0x80) {
            continue;
        }

        const needs = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;

        return needs > back ? back : 0;
    }

    return 0;
}

/** Bytes at the start of `buffer` that end a character begun before it. */
export function closingHead(buffer: Buffer): number {
    let at = 0;

    while (at < Math.min(3, buffer.length) && (buffer[at]! & 0xc0) === 0x80) {
        at++;
    }

    return at;
}

/** Bytes `from` to `to` of a file; none from a file that is not there (a start cut off before its log). */
export function readBytes(path: string, from: number, to: number): Buffer {
    if (to <= from) {
        return Buffer.alloc(0);
    }

    let fd: number;

    try {
        fd = openSync(path, "r");
    } catch {
        return Buffer.alloc(0);
    }

    try {
        const buffer = Buffer.alloc(to - from);
        const read = readSync(fd, buffer, 0, buffer.length, from);

        return buffer.subarray(0, read);
    } finally {
        closeSync(fd);
    }
}

export function sizeOf(path: string): number {
    try {
        return statSync(path).size;
    } catch {
        return 0;
    }
}

// ─── Tasks ──────────────────────────────────────────────────────────────────
