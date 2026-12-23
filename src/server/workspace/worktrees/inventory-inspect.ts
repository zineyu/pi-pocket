/**
 * Low-level Git porcelain, lock, size-budget, and pending-record inspection helpers for worktree inventory.
 */
import { lstatSync, realpathSync } from "node:fs";
import { lstat, opendir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import type { ConfigStore } from "../../kernel/config.ts";
import type { LiveBackgroundTaskStateDeps } from "../../execution/background/index.ts";
import { describe } from "../../kernel/errors.ts";
import { git } from "../git.ts";
import type { ManagedStorage } from "../../infra/managed-storage.ts";
import { openNoFollow } from "../../infra/no-follow.ts";
import { workspaceScheme } from "../../kernel/paths.ts";
import { isEnvFile } from "../../conversation/core-secrets.ts";
import type { Worktree } from "./index.ts";

export const INVENTORY_LIMITS = {
    maxEntries: 200,
    maxRepos: 64,
    maxBranchesPerRepo: 500,
    maxFilesPerEntry: 50_000,
    maxTotalFiles: 250_000,
    maxScanMs: 15_000,
    gitTimeoutMs: 5_000,
    maxErrors: 40,
} as const;

const MAX_DOT_GIT_BYTES = 4096;
const MAX_PENDING_JSON_BYTES = 64 * 1024;
const YIELD_EVERY = 500;

export type WorktreeGitState =
    | "clean"
    | "changes"
    | "untracked"
    | "ignored"
    | "ignored-env"
    | "locked"
    | "detached"
    | "missing"
    | "not-checked"
    | "unknown";

export type WorktreeFolderOwnership =
    | {
          status: "session";
          sessionId: number;
          title: string;
          archived: boolean;
          ownerName?: string;
          isOwner: boolean;
          linkedFrom?: number;
      }
    | {
          status: "incomplete-removal";
          sessionId: number;
          title?: string;
      }
    | {
          status: "pending-creation";
          branch?: string;
          source?: string;
      }
    | {
          status: "unknown";
          hint?: string;
      };

export type WorktreeFolderEntry = {
    name: string;
    path: string;
    kind: "session" | "incomplete-removal" | "pending-creation" | "orphan" | "ambiguous";
    ownership: WorktreeFolderOwnership;
    branch?: string;
    source?: string;
    repoPath?: string;
    lastActivityAt?: number;
    lastActivitySource: "session" | "folder-mtime" | "unknown";
    bytes?: number;
    bytesTruncated?: boolean;
    gitState: WorktreeGitState;
    eligibleForRemoval: boolean;
    protectedReason?: string;
    gitRegistered?: boolean;
    gitLocked?: boolean;
};

export type StaleGitWorktreeEntry = {
    repoPath: string;
    path: string;
    branch?: string;
    status: "prunable" | "unowned" | "locked-unowned";
    detail: string;
    ownership: "unknown" | { sessionId: number; title?: string; archived?: boolean };
};

export type RetainedBranchEntry = {
    repoPath: string;
    branch: string;
    commit: string;
    lastCommitAt?: number;
    checkedOutIn?: string;
    state: "active-worktree" | "retained" | "unknown";
    ownership:
        | { status: "session"; sessionId: number; title: string; archived: boolean }
        | { status: "removed-session"; sessionId: number; title?: string }
        | { status: "unknown" };
};

export type InspectedRepoSummary = {
    path: string;
    commonDir: string;
    status: "ok" | "error";
    error?: string;
};

export type WorktreeInventoryLimits = {
    maxEntries: number;
    maxRepos: number;
    maxBranchesPerRepo: number;
    maxFilesPerEntry: number;
    maxTotalFiles: number;
    maxScanMs: number;
    truncatedEntries: boolean;
    truncatedRepos: boolean;
    truncatedBranches: boolean;
    truncatedSizes: boolean;
    timedOut: boolean;
};

export type WorktreeInventorySummary = {
    folderCount: number;
    eligibleCount: number;
    eligibleBytes: number;
    eligibleBytesTruncated: boolean;
    protectedCount: number;
    orphanCount: number;
    ambiguousCount: number;
    totalDiskBytes: number;
    totalDiskBytesTruncated: boolean;
    staleRegistrationCount: number;
    leftoverBranchCount: number;
    liveBranchCount: number;
};

export type WorktreeInventory = {
    scannedAt: number;
    rootPath: string;
    rootError?: string;
    folders: WorktreeFolderEntry[];
    staleRegistrations: StaleGitWorktreeEntry[];
    branches: RetainedBranchEntry[];
    repos: InspectedRepoSummary[];
    summary: WorktreeInventorySummary;
    limits: WorktreeInventoryLimits;
    errors: string[];
};

export type PendingWorktreeRecord = {
    fileName: string;
    name: string;
    worktree?: Partial<Worktree>;
};

export type SizeBudget = {
    remainingTotal: number;
    deadline: number;
    signal?: AbortSignal;
};

export type GitStatusInspection = {
    state: "clean" | "changes" | "untracked" | "ignored" | "ignored-env" | "unknown";
    hasIgnored: boolean;
    hasIgnoredEnv: boolean;
    hasUntracked: boolean;
    hasTrackedChanges: boolean;
    detail?: string;
};

export type GitLockInspection = {
    validPointer: boolean;
    wtAdmin?: string;
    commonDir?: string;
    locked: boolean;
    lockReason?: string;
    busyLock?: string;
};

export type PorcelainWorktree = {
    path: string;
    canonicalPath: string;
    head?: string;
    branch?: string;
    bare: boolean;
    detached: boolean;
    locked: boolean;
    lockReason?: string;
    prunable: boolean;
    prunableReason?: string;
};

export type RepoBranchInfo = {
    branch: string;
    commit: string;
    lastCommitAt?: number;
    worktreePath?: string;
};

export type RepoSnapshot = {
    repoPath: string;
    commonDir: string;
    worktrees: PorcelainWorktree[];
    pocketBranches: RepoBranchInfo[];
    branchesTruncated: boolean;
};

export interface WorktreeInventoryDeps extends LiveBackgroundTaskStateDeps {
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly managedStorage: Pick<ManagedStorage, "canonicalDataDir" | "root" | "folder">;
    readonly harness: Pick<Harness, "snapshot">;
    readonly config: Pick<ConfigStore, "userById">;
    readonly commands: {
        isWorktreeInFlight(
            worktree: Worktree,
            options?: { ignoreSelfRemoving?: string },
        ): "removing" | "moving" | "placing" | undefined;
    };
    cwdOf(id: ConversationId): string;
    isBusy(id: ConversationId): boolean;
    busyConversations(): ConversationId[];
}

const yieldTurn = (): Promise<void> => new Promise((resolveTurn) => setImmediate(resolveTurn));

/** Normalize a path for identity comparisons without throwing on missing leaf folders. */
export function canonicalOrResolved(target: string): string {
    try {
        return realpathSync.native(target);
    } catch {
        const absolute = resolve(target);
        const parent = dirname(absolute);

        return parent === absolute
            ? absolute
            : join(canonicalOrResolved(parent), basename(absolute));
    }
}

export function isPathInside(root: string, candidate: string): boolean {
    const prefix = root.endsWith(sep) ? root : root + sep;

    return candidate.startsWith(prefix);
}

export async function boundedSizeOf(
    target: string,
    budget: SizeBudget,
    maxFilesPerEntry: number = INVENTORY_LIMITS.maxFilesPerEntry,
): Promise<{ bytes: number; truncated: boolean }> {
    let bytes = 0;
    let entryCount = 0;
    let truncated = false;

    const top = await lstat(target).catch(() => undefined);

    if (top === undefined || top.isSymbolicLink()) {
        return { bytes: 0, truncated: false };
    }

    if (!top.isDirectory()) {
        return { bytes: top.size, truncated: false };
    }

    const walk = async (folder: string): Promise<void> => {
        if (truncated || budget.signal?.aborted || Date.now() > budget.deadline) {
            truncated = true;

            return;
        }

        let dir;

        try {
            dir = await opendir(folder);
        } catch {
            return;
        }

        try {
            for await (const entry of dir) {
                if (budget.signal?.aborted || Date.now() > budget.deadline) {
                    truncated = true;

                    return;
                }

                entryCount++;
                budget.remainingTotal--;

                if (entryCount > maxFilesPerEntry || budget.remainingTotal < 0) {
                    truncated = true;

                    return;
                }

                if (entryCount % YIELD_EVERY === 0) {
                    await yieldTurn();
                }

                if (entry.isSymbolicLink()) {
                    continue;
                }

                const full = join(folder, entry.name);

                if (entry.isDirectory()) {
                    await walk(full);
                } else {
                    const stat = await lstat(full).catch(() => undefined);

                    if (stat !== undefined && !stat.isSymbolicLink()) {
                        bytes += stat.size;
                    }
                }
            }
        } catch {
            // Unreadable directory entries do not abort the rest of the inventory.
        }
    };

    await walk(target);

    return { bytes, truncated };
}

export async function readDotGitPointerNoFollow(folder: string): Promise<string | undefined> {
    const dotGit = join(folder, ".git");
    let handle;

    try {
        handle = await openNoFollow(dotGit);
        const stat = await handle.stat();

        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_DOT_GIT_BYTES) {
            return undefined;
        }

        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
        const text = buffer.subarray(0, bytesRead).toString("utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(text);

        if (match === null) {
            return undefined;
        }

        const target = match[1]!.trim();

        return target === "" ? undefined : resolve(folder, target);
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

async function readSmallTextFileNoFollow(
    filePath: string,
    maxBytes: number,
): Promise<string | undefined> {
    let handle;

    try {
        handle = await openNoFollow(filePath);
        const info = await handle.stat();

        if (!info.isFile() || info.size === 0 || info.size > maxBytes) {
            return undefined;
        }

        const buffer = Buffer.alloc(info.size);
        const { bytesRead } = await handle.read(buffer, 0, info.size, 0);

        return buffer.subarray(0, bytesRead).toString("utf8");
    } catch {
        return undefined;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

export async function inspectGitLocks(
    worktreePath: string,
    knownCommonDir?: string,
): Promise<GitLockInspection> {
    const pointer = await readDotGitPointerNoFollow(worktreePath);

    if (pointer === undefined) {
        return { validPointer: false, locked: false };
    }

    // Check lstat on `pointer` BEFORE resolving symlinks so a symlinked admin dir fails closed.
    const pointerStat = lstatSync(pointer, { throwIfNoEntry: false });

    if (pointerStat === undefined || pointerStat.isSymbolicLink() || !pointerStat.isDirectory()) {
        return { validPointer: false, locked: false };
    }

    let wtAdmin: string;

    try {
        wtAdmin = realpathSync.native(pointer);
    } catch {
        return { validPointer: false, locked: false };
    }

    let resolvedCommonDir: string | undefined;

    if (knownCommonDir !== undefined) {
        try {
            resolvedCommonDir = realpathSync.native(knownCommonDir);
        } catch {
            return { validPointer: false, locked: false };
        }
    } else {
        const commonRaw = await readSmallTextFileNoFollow(
            join(wtAdmin, "commondir"),
            MAX_DOT_GIT_BYTES,
        );

        if (commonRaw === undefined || commonRaw.trim() === "") {
            return { validPointer: false, locked: false };
        }

        const candidateCommon = resolve(wtAdmin, commonRaw.trim());
        const commonStat = lstatSync(candidateCommon, { throwIfNoEntry: false });

        if (commonStat === undefined || commonStat.isSymbolicLink() || !commonStat.isDirectory()) {
            return { validPointer: false, locked: false };
        }

        try {
            resolvedCommonDir = realpathSync.native(candidateCommon);
        } catch {
            return { validPointer: false, locked: false };
        }
    }

    if (!isPathInside(resolvedCommonDir, wtAdmin)) {
        return { validPointer: false, locked: false };
    }

    let locked = false;
    let lockReason: string | undefined;
    let busyLock: string | undefined;
    const lockedFile = join(wtAdmin, "locked");

    if (lstatSync(lockedFile, { throwIfNoEntry: false }) !== undefined) {
        locked = true;
        const reason = (await readSmallTextFileNoFollow(lockedFile, 256))?.trim();

        if (reason !== undefined && reason !== "") {
            lockReason = reason.split(/\r?\n/, 1)[0]!.slice(0, 120);
        }
    }

    for (const name of ["index.lock", "HEAD.lock"]) {
        if (lstatSync(join(wtAdmin, name), { throwIfNoEntry: false }) !== undefined) {
            busyLock = name;
            break;
        }
    }

    if (busyLock === undefined) {
        for (const name of ["index.lock", "packed-refs.lock", "config.lock"]) {
            if (lstatSync(join(resolvedCommonDir, name), { throwIfNoEntry: false }) !== undefined) {
                busyLock = name;
                break;
            }
        }
    }

    return {
        validPointer: true,
        wtAdmin,
        commonDir: resolvedCommonDir,
        locked,
        ...(lockReason === undefined ? {} : { lockReason }),
        ...(busyLock === undefined ? {} : { busyLock }),
    };
}

async function folderHasEnvFile(
    folder: string,
    maxCounted: number,
    signal?: AbortSignal,
): Promise<boolean> {
    let counted = 0;

    const walk = async (dirPath: string): Promise<boolean> => {
        if (signal?.aborted) {
            return true;
        }

        let dir;

        try {
            dir = await opendir(dirPath);
        } catch {
            // Unreadable ignored folder: fail closed for env protection.
            return true;
        }

        try {
            for await (const entry of dir) {
                if (++counted > maxCounted || signal?.aborted) {
                    return true;
                }

                if (isEnvFile(entry.name)) {
                    return true;
                }

                if (
                    entry.isDirectory() &&
                    !entry.isSymbolicLink() &&
                    entry.name !== "node_modules" &&
                    (await walk(join(dirPath, entry.name)))
                ) {
                    return true;
                }
            }
        } catch {
            return true;
        }

        return false;
    };

    return walk(folder);
}

/**
 * Inspect a verified Pocket-owned worktree with read-only Git status (including untracked and ignored files).
 * Never call this on abandoned/unowned folders!
 */
export async function inspectWorktreeGitStatus(
    worktreePath: string,
    options: { timeoutMs?: number; signal?: AbortSignal; maxIgnoredFiles?: number } = {},
): Promise<GitStatusInspection> {
    const {
        timeoutMs = INVENTORY_LIMITS.gitTimeoutMs,
        signal,
        maxIgnoredFiles = INVENTORY_LIMITS.maxFilesPerEntry,
    } = options;

    let raw: string;

    try {
        raw = await git(worktreePath, ["status", "--porcelain", "-z", "--ignored=matching"], {
            safeReadOnly: true,
            timeoutMs,
            signal,
        });
    } catch (error) {
        return {
            state: "unknown",
            hasIgnored: false,
            hasIgnoredEnv: false,
            hasUntracked: false,
            hasTrackedChanges: false,
            detail: describe(error),
        };
    }

    let hasTrackedChanges = false;
    let hasUntracked = false;
    let hasIgnored = false;
    let hasIgnoredEnv = false;
    const tokens = raw.split("\0");

    for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i]!;

        if (entry === "") {
            continue;
        }

        if (entry.startsWith("!! ")) {
            hasIgnored = true;
            const rel = entry.slice(3);

            if (!hasIgnoredEnv) {
                if (rel.endsWith("/")) {
                    if (
                        basename(rel) !== "node_modules" &&
                        (await folderHasEnvFile(join(worktreePath, rel), maxIgnoredFiles, signal))
                    ) {
                        hasIgnoredEnv = true;
                    }
                } else if (isEnvFile(basename(rel))) {
                    hasIgnoredEnv = true;
                }
            }

            continue;
        }

        if (entry.startsWith("?? ")) {
            hasUntracked = true;
            continue;
        }

        hasTrackedChanges = true;

        // Rename/copy porcelain entries include an extra NUL-terminated original path token.
        if (
            entry.length >= 2 &&
            (entry[0] === "R" || entry[0] === "C" || entry[1] === "R" || entry[1] === "C")
        ) {
            i++;
        }
    }

    const state: GitStatusInspection["state"] = hasTrackedChanges
        ? "changes"
        : hasUntracked
          ? "untracked"
          : hasIgnoredEnv
            ? "ignored-env"
            : hasIgnored
              ? "ignored"
              : "clean";

    return { state, hasIgnored, hasIgnoredEnv, hasUntracked, hasTrackedChanges };
}

export function hasPendingWorktreeFile(dataDir: string, name: string): boolean {
    if (name === "" || name === "." || name === ".." || basename(name) !== name) {
        return true;
    }

    const folder = join(dataDir, "worktree-pending");

    return (
        lstatSync(join(folder, `${name}.json`), { throwIfNoEntry: false }) !== undefined ||
        lstatSync(join(folder, `.${name}.tmp`), { throwIfNoEntry: false }) !== undefined
    );
}

export async function readPendingWorktreeRecords(
    dataDir: string,
    maxRecords: number = INVENTORY_LIMITS.maxEntries,
): Promise<PendingWorktreeRecord[]> {
    const folder = join(dataDir, "worktree-pending");
    const records: PendingWorktreeRecord[] = [];
    let dir;

    try {
        dir = await opendir(folder);
    } catch {
        return records;
    }

    try {
        for await (const entry of dir) {
            if (records.length >= maxRecords) {
                break;
            }

            if (
                !entry.name.endsWith(".json") ||
                entry.name.startsWith(".") ||
                entry.isSymbolicLink()
            ) {
                continue;
            }

            const full = join(folder, entry.name);
            const fallbackName = entry.name.slice(0, -".json".length);
            let handle;

            try {
                handle = await openNoFollow(full);
                const info = await handle.stat();

                if (!info.isFile() || info.size > MAX_PENDING_JSON_BYTES) {
                    records.push({ fileName: entry.name, name: fallbackName });
                    continue;
                }

                const buf = Buffer.alloc(info.size);
                const { bytesRead } = await handle.read(buf, 0, info.size, 0);
                const raw = JSON.parse(buf.subarray(0, bytesRead).toString("utf8")) as unknown;
                const obj =
                    raw !== null && typeof raw === "object" && !Array.isArray(raw)
                        ? (raw as Record<string, unknown>)
                        : undefined;
                const sanitized: Partial<Worktree> = {};

                if (obj !== undefined) {
                    if (typeof obj.path === "string") {
                        sanitized.path = obj.path;
                    }

                    if (typeof obj.branch === "string") {
                        sanitized.branch = obj.branch;
                    }

                    if (typeof obj.source === "string") {
                        sanitized.source = obj.source;
                    }

                    if (typeof obj.base === "string") {
                        sanitized.base = obj.base;
                    }

                    if (typeof obj.gitDir === "string") {
                        sanitized.gitDir = obj.gitDir;
                    }
                }

                const name =
                    sanitized.path !== undefined && basename(sanitized.path) !== ""
                        ? basename(sanitized.path)
                        : fallbackName;

                records.push({ fileName: entry.name, name, worktree: sanitized });
            } catch {
                records.push({ fileName: entry.name, name: fallbackName });
            } finally {
                await handle?.close().catch(() => undefined);
            }
        }
    } catch {
        // Ignore directory iteration errors after partial reads.
    }

    return records;
}

export function parseWorktreeListPorcelain(output: string): PorcelainWorktree[] {
    const entries: PorcelainWorktree[] = [];
    let current: PorcelainWorktree | undefined;

    const finish = () => {
        if (current !== undefined) {
            entries.push(current);
            current = undefined;
        }
    };

    for (const rawLine of output.replace(/\r\n/g, "\n").split("\n")) {
        const line = rawLine.trimEnd();

        if (line === "") {
            finish();
            continue;
        }

        if (line.startsWith("worktree ")) {
            finish();
            const path = line.slice("worktree ".length);

            current = {
                path,
                canonicalPath: canonicalOrResolved(path),
                bare: false,
                detached: false,
                locked: false,
                prunable: false,
            };
            continue;
        }

        if (current === undefined) {
            continue;
        }

        if (line.startsWith("HEAD ")) {
            current.head = line.slice("HEAD ".length).trim();
        } else if (line.startsWith("branch ")) {
            const ref = line.slice("branch ".length).trim();

            current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
        } else if (line === "bare") {
            current.bare = true;
        } else if (line === "detached") {
            current.detached = true;
        } else if (line === "locked" || line.startsWith("locked ")) {
            current.locked = true;
            const reason = line.slice("locked".length).trim();

            if (reason !== "") {
                current.lockReason = reason;
            }
        } else if (line === "prunable" || line.startsWith("prunable ")) {
            current.prunable = true;
            const reason = line.slice("prunable".length).trim();

            if (reason !== "") {
                current.prunableReason = reason;
            }
        }
    }

    finish();

    return entries;
}

export async function resolveKnownRepo(
    candidate: string,
    signal?: AbortSignal,
): Promise<{ commonDir: string; repoPath: string } | undefined> {
    if (candidate === "" || workspaceScheme(candidate) !== undefined) {
        return undefined;
    }

    const info = await stat(candidate).catch(() => undefined);

    if (info === undefined || !info.isDirectory()) {
        return undefined;
    }

    try {
        const out = await git(candidate, ["rev-parse", "--git-common-dir", "--show-toplevel"], {
            safeReadOnly: true,
            timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
            signal,
        });
        const [commonRaw = "", topRaw = ""] = out.replace(/\r\n/g, "\n").split("\n");

        if (commonRaw.trim() === "") {
            return undefined;
        }

        const commonDir = canonicalOrResolved(resolve(candidate, commonRaw.trim()));
        const repoPath =
            topRaw.trim() !== "" ? canonicalOrResolved(topRaw.trim()) : dirname(commonDir);

        return { commonDir, repoPath };
    } catch {
        // Candidate might be a bare `.git` directory (`worktree.gitDir`) where `--show-toplevel` fails.
        try {
            const out = await git(candidate, ["rev-parse", "--git-common-dir"], {
                safeReadOnly: true,
                timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
                signal,
            });

            if (out.trim() === "") {
                return undefined;
            }

            const commonDir = canonicalOrResolved(resolve(candidate, out.trim()));

            return { commonDir, repoPath: dirname(commonDir) };
        } catch {
            return undefined;
        }
    }
}

export async function inspectKnownRepo(
    repoPath: string,
    commonDir: string,
    signal?: AbortSignal,
): Promise<RepoSnapshot> {
    const cwd = lstatSync(repoPath, { throwIfNoEntry: false })?.isDirectory()
        ? repoPath
        : commonDir;
    const gitPrefix = cwd === commonDir ? ["--git-dir=."] : [];
    const [wtOut, refOut] = await Promise.all([
        git(cwd, [...gitPrefix, "worktree", "list", "--porcelain"], {
            safeReadOnly: true,
            timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
            signal,
        }),
        git(
            cwd,
            [
                ...gitPrefix,
                "for-each-ref",
                "--sort=-committerdate",
                "--format=%(refname)%00%(objectname:short)%00%(committerdate:unix)%00%(worktreepath)%00",
                "refs/heads/pocket/",
            ],
            {
                safeReadOnly: true,
                timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
                signal,
            },
        ),
    ]);

    const worktrees = parseWorktreeListPorcelain(wtOut);
    const pocketBranches: RepoBranchInfo[] = [];
    const values = refOut.split("\0");
    let branchesTruncated = false;

    for (let i = 0; i + 4 <= values.length; i += 4) {
        const ref = (values[i] ?? "").replace(/^\n/, "");

        if (!ref.startsWith("refs/heads/pocket/")) {
            continue;
        }

        if (pocketBranches.length >= INVENTORY_LIMITS.maxBranchesPerRepo) {
            branchesTruncated = true;
            break;
        }

        const commit = values[i + 1] ?? "";
        const unix = Number(values[i + 2] ?? "");
        const wtPath = values[i + 3] ?? "";

        pocketBranches.push({
            branch: ref.slice("refs/heads/".length),
            commit,
            ...(Number.isFinite(unix) && unix > 0 ? { lastCommitAt: unix * 1000 } : {}),
            ...(wtPath === "" ? {} : { worktreePath: canonicalOrResolved(wtPath) }),
        });
    }

    const main = worktrees[0];
    const resolvedRepoPath = main !== undefined && !main.bare ? main.canonicalPath : repoPath;

    return {
        repoPath: resolvedRepoPath,
        commonDir,
        worktrees,
        pocketBranches,
        branchesTruncated,
    };
}
