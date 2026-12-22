/**
 * Types, constants, errors, and state persistence for `WorktreeAutoCleanup`.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { LiveBackgroundTaskStateDeps } from "../../execution/background/index.ts";
import type { ConfigStore, User, WorktreeAutoCleanupConfig } from "../../kernel/config.ts";
import type { SessionMeta } from "../../docs.ts";
import type { ManagedStorage } from "../../infra/managed-storage.ts";
import { INVENTORY_LIMITS } from "./inventory-inspect.ts";
import type { Worktree } from "./index.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
/** Delay after startup before the first scheduled sweep runs, avoiding heavy startup disk/git work. */
export const INITIAL_DELAY_MS = 5 * 60 * 1000;
export const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const MAX_AUTO_REMOVALS_PER_SWEEP = 20;
/** Maximum archived worktree candidates evaluated in a single preview or sweep (including protected entries). */
export const MAX_AUTO_EVALUATIONS_PER_RUN = INVENTORY_LIMITS.maxEntries;
export const MAX_AUTO_RUN_MS = INVENTORY_LIMITS.maxScanMs;
export const MAX_STORED_SKIPPED = 50;
export const AUTO_CLEANUP_STATE_FILE = "worktree-auto-cleanup.json";

export type AutoCleanupCursor = {
    updatedAt: number;
    sessionId: number;
};

export type AutoCleanupBudgetOptions = {
    maxEvaluations: number;
    maxRunMs: number;
    clock: () => number;
};

export type AutoCleanupPreviewItem = {
    sessionId: number;
    title: string;
    branch: string;
    path: string;
    updatedAt: number;
    bytes: number;
    bytesTruncated?: boolean;
};

export type AutoCleanupSkippedItem = {
    sessionId: number;
    title: string;
    branch?: string;
    reason: string;
};

export type AutoCleanupPreview = {
    idleDays: number;
    eligible: AutoCleanupPreviewItem[];
    skipped: AutoCleanupSkippedItem[];
    skippedTotal: number;
    estimatedBytes: number;
    bytesTruncated: boolean;
    maxRemovalsPerSweep: number;
    evaluatedCount: number;
    totalCandidates: number;
    truncated: boolean;
    timedOut: boolean;
};

export type AutoCleanupRemovedItem = {
    sessionId: number;
    title: string;
    branch: string;
    bytes: number;
};

export type AutoCleanupOutcome = {
    version: 1;
    ranAt: number;
    finishedAt: number;
    trigger: "scheduled" | "manual";
    idleDays: number;
    removed: AutoCleanupRemovedItem[];
    skipped: AutoCleanupSkippedItem[];
    skippedTotal: number;
    bytesFreed: number;
    evaluatedCount?: number;
    totalCandidates?: number;
    truncated?: boolean;
    timedOut?: boolean;
    cancelled?: boolean;
    nextCursor?: AutoCleanupCursor;
    error?: string;
};

export type AutoCleanupStatus = {
    config: WorktreeAutoCleanupConfig;
    running: boolean;
    lastOutcome: AutoCleanupOutcome | null;
    minIdleDays: number;
    maxIdleDays: number;
    maxRemovalsPerSweep: number;
    maxEvaluationsPerRun: number;
};

/** Internal refusal raised during revalidation so `removeWorktree` aborts cleanly with a clear skip reason. */
export class AutoCleanupSkipError extends Error {
    readonly skipReason: string;

    constructor(reason: string) {
        super(reason);
        this.skipReason = reason;
    }
}

/** Internal refusal raised when the run time budget expires before `git worktree remove` starts. */
export class AutoCleanupBudgetError extends Error {
    constructor() {
        super("Automatic cleanup reached its time budget before removal.");
    }
}

export function writeJsonAtomic(file: string, value: unknown): void {
    const tmp = `${file}.${process.pid}.tmp`;

    writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
    renameSync(tmp, file);
}

export function readLastOutcome(dataDir: string): AutoCleanupOutcome | null {
    const file = join(dataDir, AUTO_CLEANUP_STATE_FILE);

    if (!existsSync(file)) {
        return null;
    }

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<AutoCleanupOutcome>;

        if (
            parsed.version !== 1 ||
            typeof parsed.ranAt !== "number" ||
            typeof parsed.finishedAt !== "number" ||
            typeof parsed.idleDays !== "number" ||
            !Array.isArray(parsed.removed) ||
            !Array.isArray(parsed.skipped)
        ) {
            return null;
        }

        const rawCursor = parsed.nextCursor as Partial<AutoCleanupCursor> | undefined;
        const nextCursor =
            rawCursor !== undefined &&
            typeof rawCursor === "object" &&
            rawCursor !== null &&
            typeof rawCursor.updatedAt === "number" &&
            Number.isFinite(rawCursor.updatedAt) &&
            typeof rawCursor.sessionId === "number" &&
            Number.isInteger(rawCursor.sessionId)
                ? { updatedAt: rawCursor.updatedAt, sessionId: rawCursor.sessionId }
                : undefined;

        return {
            version: 1,
            ranAt: parsed.ranAt,
            finishedAt: parsed.finishedAt,
            trigger: parsed.trigger === "manual" ? "manual" : "scheduled",
            idleDays: parsed.idleDays,
            removed: parsed.removed,
            skipped: parsed.skipped.slice(0, MAX_STORED_SKIPPED),
            skippedTotal:
                typeof parsed.skippedTotal === "number"
                    ? parsed.skippedTotal
                    : parsed.skipped.length,
            bytesFreed: typeof parsed.bytesFreed === "number" ? parsed.bytesFreed : 0,
            ...(typeof parsed.evaluatedCount === "number"
                ? { evaluatedCount: parsed.evaluatedCount }
                : {}),
            ...(typeof parsed.totalCandidates === "number"
                ? { totalCandidates: parsed.totalCandidates }
                : {}),
            ...(parsed.truncated === true ? { truncated: true } : {}),
            ...(parsed.timedOut === true ? { timedOut: true } : {}),
            ...(parsed.cancelled === true ? { cancelled: true } : {}),
            ...(nextCursor === undefined ? {} : { nextCursor }),
            ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
        };
    } catch {
        return null;
    }
}

export interface WorktreeAutoCleanupDeps extends LiveBackgroundTaskStateDeps {
    readonly dataDir: string;
    readonly managedStorage: Pick<ManagedStorage, "root" | "folder">;
    readonly harness: Pick<Harness, "snapshot">;
    readonly config: Pick<
        ConfigStore,
        "userById" | "extensionChoice" | "worktreeAutoCleanup" | "owner"
    >;
    readonly attribution: {
        requesterOf(id: ConversationId): string | undefined;
    };
    readonly commands: {
        readonly stopping: boolean;
        isWorktreeInFlight(
            worktree: Worktree,
            options?: { ignoreSelfRemoving?: string },
        ): "removing" | "moving" | "placing" | undefined;
        removeWorktree(
            id: ConversationId,
            user: User,
            force: unknown,
            options?: {
                beforeRemove?: () => Promise<void>;
                check?: () => void;
                skipBackgroundCheck?: boolean;
            },
        ): Promise<void>;
    };
    cwdOf(id: ConversationId): string;
    isBusy(id: ConversationId): boolean;
    busyConversations(): ConversationId[];
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    sessions(): readonly { id: number }[];
    log(line: string): void;
}
