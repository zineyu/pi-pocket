/**
 * Types, constants, disk-inspection, and upload-retention helpers for `SessionCleanup`.
 */
import { lstatSync } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { RemovedSession, SessionMeta } from "../docs.ts";
import { isEnvFile } from "../kernel/secrets.ts";
import { git } from "../workspace/git.ts";

export const ENV_STAYS = "Its worktree has an env file that git ignores. Move or delete it first.";

/** The most files a size counts in one folder tree: a huge one shows as at least that much. */
export const MAX_COUNTED = 200_000;

export const MAX_SESSIONS = 500;

/** `env`: an env file that git ignores, which `git worktree remove` would delete. Only `clean` goes. */
export type WorktreeState = "clean" | "changes" | "shared" | "busy" | "background" | "env";

export type SessionPlan = {
    id: number;
    title: string;
    updatedAt: number;
    archived: boolean;
    blocked?: string;
    worktree?: { path: string; branch: string; bytes: number; state: WorktreeState };
    uploads: UploadEstimate;
    logs: number;
    /** Approximate bytes used by this session's transcript and documents in `pocket.sqlite`. */
    dbBytes: number;
    ends: {
        schedules: number;
        background: number;
        prWatch: boolean;
        hooks: number;
        repoWatches: number;
        shares: number;
        links: number;
        lessons: number;
    };
};

export type UploadEstimate = {
    bytes: number;
    removableBytes: number;
    retainedBytes: number;
    kept: boolean;
};

export function noUploads(): UploadEstimate {
    return { bytes: 0, removableBytes: 0, retainedBytes: 0, kept: false };
}

export type CleanupOutcome = { id: number; done: boolean; why?: string; bytes?: number };

export type ScheduledPurgeSummary = {
    sessions: number;
    compact: boolean;
    requestedAt: number;
};

export type LastPurgeSummary = {
    completedAt: number;
    purgedSessions: number;
    keptForForks: number;
    compacted: boolean;
    freedBytes: number;
    afterBytes: number;
    error?: string;
};

export type StorageStatus = {
    fileBytes: number;
    freeBytes: number;
    availableBytes: number;
    estimatedCompactBytes: number;
    largeDatabase: boolean;
    pendingPurge: number;
    retainedByForks: number;
    scheduledPurge: ScheduledPurgeSummary | null;
    lastPurge: LastPurgeSummary | null;
};

export type RemoveResult = {
    outcomes: CleanupOutcome[];
};

export type CleanupJobPhase = "removing" | "releasing" | "done" | "failed";

export type CleanupJob = {
    id: string;
    kind: "remove";
    phase: CleanupJobPhase;
    detail: string;
    completed: number;
    total: number;
    removedCount: number;
    failedCount: number;
    firstError?: string;
    fileBytesFreed: number;
    startedAt: number;
    finishedAt?: number;
    error?: string;
};

export const yieldTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Links not followed; 0 when it is not there. */
/** Whether anything is at `path`: a folder, a file, or a link, even a broken one. */
export function present(path: string): boolean {
    try {
        lstatSync(path);

        return true;
    } catch (error) {
        // Only a path that is not there is gone; one that cannot be read may still hold something.
        return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
}

export async function sizeOf(path: string): Promise<number> {
    let bytes = 0;
    let counted = 0;

    const walk = async (folder: string): Promise<void> => {
        let dir;

        try {
            dir = await opendir(folder);
        } catch {
            return;
        }

        for await (const entry of dir) {
            if (++counted > MAX_COUNTED) {
                return;
            }

            const full = join(folder, entry.name);

            if (entry.isDirectory()) {
                await walk(full);
            } else {
                bytes += (await lstat(full).catch(() => undefined))?.size ?? 0;
            }
        }
    };

    const top = await lstat(path).catch(() => undefined);

    if (top === undefined) {
        return 0;
    }

    if (!top.isDirectory()) {
        return top.size;
    }

    await walk(path);

    return bytes;
}

/**
 * Whether a worktree holds an env file (`.env`, `prod.env`) that git ignores, also inside an ignored folder:
 * `git worktree remove` deletes such files with no word. Other ignored files (`dist`) do not count, and `node_modules`
 * folders are not read. A worktree with more ignored files than `MAX_COUNTED` counts as having one.
 */
export async function hasIgnoredEnv(path: string): Promise<boolean> {
    const listed = await git(path, ["status", "--porcelain", "-z", "--ignored"]);
    let counted = 0;

    const walk = async (folder: string): Promise<boolean> => {
        let dir;

        try {
            dir = await opendir(folder);
        } catch {
            return false;
        }

        for await (const entry of dir) {
            // Too many to read them all: one may still be there, so the worktree stays, as for a git error.
            if (++counted > MAX_COUNTED) {
                return true;
            }

            if (isEnvFile(entry.name)) {
                return true;
            }

            if (
                entry.isDirectory() &&
                entry.name !== "node_modules" &&
                (await walk(join(folder, entry.name)))
            ) {
                return true;
            }
        }

        return false;
    };

    for (const entry of listed.split("\0")) {
        if (!entry.startsWith("!! ")) {
            continue;
        }

        const name = entry.slice(3);

        // A package's own files: an install puts them back, and they are most of the files.
        if (name.endsWith("/") && basename(name) === "node_modules") {
            continue;
        }

        if (name.endsWith("/") ? await walk(join(path, name)) : isEnvFile(basename(name))) {
            return true;
        }
    }

    return false;
}

export type UploadHold = "all" | Set<string> | undefined;
export type UploadRetention = (owner: number) => UploadHold;

function validId(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Retention is not authorization. A damaged catalogue must not grant reads or lose files. */
export function uploadRetention(
    sessions: Record<string, SessionMeta> | undefined,
    deleted: Record<string, RemovedSession>,
    leaving: ReadonlySet<number>,
): UploadRetention {
    const holds = new Map<number, Exclude<UploadHold, undefined>>();
    let unknownOwner = sessions === undefined;

    for (const [key, meta] of Object.entries(sessions ?? {})) {
        if (leaving.has(Number(key))) {
            continue;
        }

        holds.set(Number(key), "all");

        if (meta.forkedFrom === undefined && meta.inheritedUploads === undefined) {
            continue;
        }

        const ancestors = new Set<number>();
        let uncertain = !Array.isArray(meta.inheritedUploads);
        let link = meta.forkedFrom;

        while (link !== undefined) {
            if (!validId(link?.id) || ancestors.has(link.id)) {
                unknownOwner = true;
                uncertain = true;
                break;
            }

            ancestors.add(link.id);
            const source = sessions?.[String(link.id)] ?? deleted[String(link.id)];

            if (source === undefined) {
                // A missing record can hide an earlier source whose ID we cannot recover.
                unknownOwner = true;
                uncertain = true;
                break;
            }

            link = source.forkedFrom;
        }

        for (const ref of Array.isArray(meta.inheritedUploads) ? meta.inheritedUploads : []) {
            const match = typeof ref === "string" && /^([1-9]\d*)\/([^/\\\x00-\x1f]+)$/u.exec(ref);
            const owner = match ? Number(match[1]) : NaN;

            if (!match || !validId(owner) || match[2] === "." || match[2] === "..") {
                uncertain = true;
                // A damaged name can still identify a source outside the surviving lineage.
                const source = typeof ref === "string" ? Number(ref.split("/", 1)[0]) : NaN;

                if (validId(source)) {
                    ancestors.add(source);
                }

                continue;
            }

            if (!ancestors.has(owner)) {
                uncertain = true;
                ancestors.add(owner);
            }

            const names = holds.get(owner) ?? new Set<string>();

            if (names !== "all") {
                names.add(match[2]!);
                holds.set(owner, names);
            }
        }

        if (uncertain) {
            unknownOwner ||= ancestors.size === 0;

            for (const owner of ancestors) {
                holds.set(owner, "all");
            }
        }
    }

    return (owner) => (unknownOwner ? "all" : holds.get(owner));
}
