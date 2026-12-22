import { lstatSync, realpathSync } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { liveBackgroundTaskState } from "../../execution/background/index.ts";
import { DeletedDoc, type RemovedSession, type SessionMeta, SessionsDoc } from "../../docs.ts";
import { describe } from "../../kernel/errors.ts";
import { workspaceScheme } from "../../kernel/paths.ts";
import { git } from "../git.ts";
import { inWorktree, type Worktree } from "./index.ts";
import {
    boundedSizeOf,
    canonicalOrResolved,
    type GitLockInspection,
    type GitStatusInspection,
    hasPendingWorktreeFile,
    inspectGitLocks,
    type InspectedRepoSummary,
    inspectKnownRepo,
    inspectWorktreeGitStatus,
    INVENTORY_LIMITS,
    isPathInside,
    type PendingWorktreeRecord,
    type PorcelainWorktree,
    readDotGitPointerNoFollow,
    readPendingWorktreeRecords,
    type RepoSnapshot,
    resolveKnownRepo,
    type RetainedBranchEntry,
    type SizeBudget,
    type StaleGitWorktreeEntry,
    type WorktreeFolderEntry,
    type WorktreeFolderOwnership,
    type WorktreeGitState,
    type WorktreeInventory,
    type WorktreeInventoryDeps,
    type WorktreeInventoryLimits,
    type WorktreeInventorySummary,
} from "./inventory-inspect.ts";

export {
    boundedSizeOf,
    canonicalOrResolved,
    hasPendingWorktreeFile,
    inspectGitLocks,
    inspectWorktreeGitStatus,
    INVENTORY_LIMITS,
    readPendingWorktreeRecords,
    type GitLockInspection,
    type GitStatusInspection,
    type InspectedRepoSummary,
    type PendingWorktreeRecord,
    type RetainedBranchEntry,
    type SizeBudget,
    type StaleGitWorktreeEntry,
    type WorktreeFolderEntry,
    type WorktreeFolderOwnership,
    type WorktreeGitState,
    type WorktreeInventory,
    type WorktreeInventoryDeps,
    type WorktreeInventoryLimits,
    type WorktreeInventorySummary,
};

const context = BACKGROUND_CONTEXT;

export async function scanWorktreeInventory(
    app: WorktreeInventoryDeps,
    options: { signal?: AbortSignal; maxScanMs?: number } = {},
): Promise<WorktreeInventory> {
    const scannedAt = Date.now();
    const maxScanMs = options.maxScanMs ?? INVENTORY_LIMITS.maxScanMs;
    const deadline = scannedAt + maxScanMs;
    const signal = options.signal;
    const errors: string[] = [];

    const addError = (message: string) => {
        if (errors.length < INVENTORY_LIMITS.maxErrors) {
            errors.push(message);
        }
    };

    const limits: WorktreeInventoryLimits = {
        maxEntries: INVENTORY_LIMITS.maxEntries,
        maxRepos: INVENTORY_LIMITS.maxRepos,
        maxBranchesPerRepo: INVENTORY_LIMITS.maxBranchesPerRepo,
        maxFilesPerEntry: INVENTORY_LIMITS.maxFilesPerEntry,
        maxTotalFiles: INVENTORY_LIMITS.maxTotalFiles,
        maxScanMs,
        truncatedEntries: false,
        truncatedRepos: false,
        truncatedBranches: false,
        truncatedSizes: false,
        timedOut: false,
    };

    let rootPath = join(app.managedStorage.canonicalDataDir, "worktrees");
    let rootError: string | undefined;

    try {
        rootPath = app.managedStorage.root("worktrees");
    } catch (error) {
        rootError = `Managed worktrees folder could not be verified: ${describe(error)}`;
        addError(rootError);
    }

    const [sessionsDoc, deletedDoc, pendingRecords] = await Promise.all([
        app.harness.snapshot(SessionsDoc, context),
        app.harness.snapshot(DeletedDoc, context),
        readPendingWorktreeRecords(app.dataDir),
    ]);

    const sessions = sessionsDoc?.items ?? {};
    const deleted = deletedDoc?.items ?? {};

    const sessionsByCanonical = new Map<string, { id: number; meta: SessionMeta }[]>();
    const sessionsByBranch = new Map<string, { id: number; meta: SessionMeta }[]>();
    const deletedByCanonical = new Map<string, { id: number; record: RemovedSession }>();
    const deletedByBranch = new Map<string, { id: number; record: RemovedSession }[]>();
    const pendingByName = new Map<string, PendingWorktreeRecord>();

    for (const record of pendingRecords) {
        pendingByName.set(record.name, record);
    }

    // Collect known local repository candidate paths strictly from Pocket's own records.
    const repoCandidates = new Set<string>();

    const addCandidate = (candidate: string | undefined) => {
        if (
            candidate === undefined ||
            candidate === "" ||
            workspaceScheme(candidate) !== undefined
        ) {
            return;
        }

        const resolved = canonicalOrResolved(candidate);

        // Never treat folders inside `<dataDir>/worktrees/` as known source repos to scan.
        if (resolved === rootPath || isPathInside(rootPath, resolved)) {
            return;
        }

        repoCandidates.add(candidate);
    };

    addCandidate(app.defaultCwd);

    for (const [key, meta] of Object.entries(sessions)) {
        if (meta.pip !== undefined) {
            continue;
        }

        const id = Number(key);

        addCandidate(meta.cwd);

        if (meta.worktree !== undefined) {
            addCandidate(meta.worktree.source);
            addCandidate(meta.worktree.gitDir);

            const canonical = canonicalOrResolved(meta.worktree.path);
            const list = sessionsByCanonical.get(canonical) ?? [];

            list.push({ id, meta });
            sessionsByCanonical.set(canonical, list);

            const byBranch = sessionsByBranch.get(meta.worktree.branch) ?? [];

            byBranch.push({ id, meta });
            sessionsByBranch.set(meta.worktree.branch, byBranch);
        }
    }

    for (const [key, record] of Object.entries(deleted)) {
        const id = Number(key);

        addCandidate(record.cwd);

        if (record.worktree !== undefined) {
            addCandidate(record.worktree.source);
            addCandidate(record.worktree.gitDir);

            const canonical = canonicalOrResolved(record.worktree.path);

            deletedByCanonical.set(canonical, { id, record });
            const byBranch = deletedByBranch.get(record.worktree.branch) ?? [];

            byBranch.push({ id, record });
            deletedByBranch.set(record.worktree.branch, byBranch);
        }
    }

    for (const pending of pendingRecords) {
        addCandidate(pending.worktree?.source);
        addCandidate(pending.worktree?.gitDir);
    }

    const repos: InspectedRepoSummary[] = [];
    const repoSnapshots = new Map<string, RepoSnapshot>();
    const gitWorktreeByCanonical = new Map<
        string,
        { repoPath: string; commonDir: string; entry: PorcelainWorktree }
    >();
    const seenCommonDirs = new Set<string>();

    for (const candidate of repoCandidates) {
        if (signal?.aborted || Date.now() > deadline) {
            limits.timedOut = true;
            break;
        }

        const resolved = await resolveKnownRepo(candidate, signal);

        if (
            resolved === undefined ||
            seenCommonDirs.has(resolved.commonDir) ||
            resolved.commonDir === rootPath ||
            isPathInside(rootPath, resolved.commonDir) ||
            resolved.repoPath === rootPath ||
            isPathInside(rootPath, resolved.repoPath)
        ) {
            continue;
        }

        if (seenCommonDirs.size >= INVENTORY_LIMITS.maxRepos) {
            limits.truncatedRepos = true;
            break;
        }

        seenCommonDirs.add(resolved.commonDir);

        try {
            const snapshot = await inspectKnownRepo(resolved.repoPath, resolved.commonDir, signal);

            repoSnapshots.set(resolved.commonDir, snapshot);
            repos.push({
                path: snapshot.repoPath,
                commonDir: snapshot.commonDir,
                status: "ok",
            });

            if (snapshot.branchesTruncated) {
                limits.truncatedBranches = true;
            }

            for (const wt of snapshot.worktrees) {
                gitWorktreeByCanonical.set(wt.canonicalPath, {
                    repoPath: snapshot.repoPath,
                    commonDir: snapshot.commonDir,
                    entry: wt,
                });
            }
        } catch (error) {
            const message = describe(error);

            repos.push({
                path: resolved.repoPath,
                commonDir: resolved.commonDir,
                status: "error",
                error: message,
            });
            addError(`Could not inspect repository ${resolved.repoPath}: ${message}`);
        }
    }

    const busyCwds = app
        .busyConversations()
        .map((busyId) => app.cwdOf(busyId))
        .filter((cwd) => workspaceScheme(cwd) === undefined);
    const liveSessionCwds: { id: number; cwd: string }[] = [];

    for (const [key, meta] of Object.entries(sessions)) {
        if (meta.pip !== undefined) {
            continue;
        }

        const id = Number(key);
        const liveCwd = app.cwdOf(id as unknown as ConversationId);

        if (workspaceScheme(liveCwd) === undefined) {
            liveSessionCwds.push({ id, cwd: liveCwd });
        }

        if (meta.cwd !== liveCwd && workspaceScheme(meta.cwd) === undefined) {
            liveSessionCwds.push({ id, cwd: meta.cwd });
        }
    }

    const sizeBudget: SizeBudget = {
        remainingTotal: INVENTORY_LIMITS.maxTotalFiles,
        deadline,
        signal,
    };

    const folders: WorktreeFolderEntry[] = [];
    const seenSessionWorktreePaths = new Set<string>();

    if (rootError === undefined) {
        let dir;

        try {
            dir = await opendir(rootPath);
        } catch (error) {
            addError(`Could not list ${rootPath}: ${describe(error)}`);
        }

        if (dir !== undefined) {
            let entryCount = 0;

            try {
                for await (const dirent of dir) {
                    if (signal?.aborted || Date.now() > deadline) {
                        limits.timedOut = true;
                        break;
                    }

                    if (entryCount >= INVENTORY_LIMITS.maxEntries) {
                        limits.truncatedEntries = true;
                        break;
                    }

                    entryCount++;
                    const name = dirent.name;
                    const fullPath = join(rootPath, name);
                    const stat = await lstat(fullPath).catch(() => undefined);

                    if (stat === undefined) {
                        addError(`Could not stat ${fullPath}.`);
                        continue;
                    }

                    const pushUnchecked = (
                        fields: Omit<
                            WorktreeFolderEntry,
                            "name" | "path" | "gitState" | "eligibleForRemoval"
                        >,
                    ) => {
                        folders.push({
                            name,
                            path: fullPath,
                            gitState: "not-checked",
                            eligibleForRemoval: false,
                            ...fields,
                        });
                    };

                    if (stat.isSymbolicLink()) {
                        pushUnchecked({
                            kind: "ambiguous",
                            ownership: { status: "unknown", hint: "Symbolic link" },
                            lastActivitySource: "unknown",
                            protectedReason: "Symlink in worktrees folder (not traversed).",
                        });
                        continue;
                    }

                    if (!stat.isDirectory()) {
                        pushUnchecked({
                            kind: "ambiguous",
                            ownership: {
                                status: "unknown",
                                hint: "Unexpected non-directory entry",
                            },
                            lastActivityAt: Math.round(stat.mtimeMs),
                            lastActivitySource: "folder-mtime",
                            bytes: stat.size,
                            protectedReason: "Not a managed worktree directory.",
                        });
                        continue;
                    }

                    let realPath: string;

                    try {
                        realPath = realpathSync.native(fullPath);
                    } catch {
                        pushUnchecked({
                            kind: "ambiguous",
                            ownership: { status: "unknown" },
                            lastActivitySource: "unknown",
                            protectedReason: "Folder path could not be resolved safely.",
                        });
                        continue;
                    }

                    if (realPath !== fullPath) {
                        pushUnchecked({
                            kind: "ambiguous",
                            ownership: { status: "unknown" },
                            lastActivitySource: "unknown",
                            protectedReason: "Folder resolves outside managed worktrees root.",
                        });
                        continue;
                    }

                    const matchingSessions = sessionsByCanonical.get(realPath) ?? [];
                    const gitReg = gitWorktreeByCanonical.get(realPath);
                    const gitMeta = {
                        gitRegistered: gitReg !== undefined,
                        ...(gitReg?.entry.locked ? { gitLocked: true } : {}),
                    };

                    if (matchingSessions.length > 1) {
                        seenSessionWorktreePaths.add(realPath);
                        const sized = await boundedSizeOf(fullPath, sizeBudget);

                        if (sized.truncated) {
                            limits.truncatedSizes = true;
                        }

                        pushUnchecked({
                            kind: "ambiguous",
                            ownership: {
                                status: "unknown",
                                hint: `Claimed by ${matchingSessions.length} sessions`,
                            },
                            lastActivityAt: Math.round(stat.mtimeMs),
                            lastActivitySource: "folder-mtime",
                            bytes: sized.bytes,
                            ...(sized.truncated ? { bytesTruncated: true } : {}),
                            protectedReason:
                                "Claimed by multiple sessions — inspect manually before removing.",
                            ...gitMeta,
                        });
                        continue;
                    }

                    if (matchingSessions.length === 1) {
                        const { id, meta } = matchingSessions[0]!;
                        const worktree = meta.worktree!;

                        seenSessionWorktreePaths.add(realPath);
                        const entry = await inspectOwnedSessionFolder({
                            app,
                            id,
                            meta,
                            worktree,
                            name,
                            fullPath,
                            gitReg,
                            busyCwds,
                            liveSessionCwds,
                            sizeBudget,
                            signal,
                            deletedByCanonical,
                            pendingByName,
                        });

                        if (entry.bytesTruncated) {
                            limits.truncatedSizes = true;
                        }

                        folders.push(entry);
                        continue;
                    }

                    // Not owned by any live/archived session: NEVER run git inside this folder.
                    const deletedMatch = deletedByCanonical.get(realPath);
                    const pendingMatch = pendingByName.get(name);
                    const sized = await boundedSizeOf(fullPath, sizeBudget);

                    if (sized.truncated) {
                        limits.truncatedSizes = true;
                    }

                    const sizedMeta = {
                        bytes: sized.bytes,
                        ...(sized.truncated ? { bytesTruncated: true } : {}),
                        ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
                        ...gitMeta,
                    };

                    if (deletedMatch !== undefined) {
                        const { id, record } = deletedMatch;

                        pushUnchecked({
                            kind: "incomplete-removal",
                            ownership: {
                                status: "incomplete-removal",
                                sessionId: id,
                                ...(record.title === undefined ? {} : { title: record.title }),
                            },
                            ...(record.worktree?.branch === undefined
                                ? {}
                                : { branch: record.worktree.branch }),
                            ...(record.worktree?.source === undefined
                                ? {}
                                : { source: record.worktree.source }),
                            lastActivityAt: record.at,
                            lastActivitySource: "session",
                            protectedReason:
                                record.done === undefined
                                    ? "Incomplete session removal — recovers on next start."
                                    : "Left behind by a previous removal — inspect manually.",
                            ...sizedMeta,
                        });
                        continue;
                    }

                    if (pendingMatch !== undefined) {
                        pushUnchecked({
                            kind: "pending-creation",
                            ownership: {
                                status: "pending-creation",
                                ...(pendingMatch.worktree?.branch === undefined
                                    ? {}
                                    : { branch: pendingMatch.worktree.branch }),
                                ...(pendingMatch.worktree?.source === undefined
                                    ? {}
                                    : { source: pendingMatch.worktree.source }),
                            },
                            ...(pendingMatch.worktree?.branch === undefined
                                ? {}
                                : { branch: pendingMatch.worktree.branch }),
                            ...(pendingMatch.worktree?.source === undefined
                                ? {}
                                : { source: pendingMatch.worktree.source }),
                            lastActivityAt: Math.round(stat.mtimeMs),
                            lastActivitySource: "folder-mtime",
                            protectedReason:
                                "Worktree creation is in flight or was interrupted — recovers on restart.",
                            ...sizedMeta,
                        });
                        continue;
                    }

                    const pointer = await readDotGitPointerNoFollow(fullPath);
                    const hint =
                        gitReg !== undefined
                            ? `Registered in ${gitReg.repoPath}, not owned by any Pocket session`
                            : pointer !== undefined
                              ? "Has .git worktree pointer, not linked to any Pocket session"
                              : "No Pocket session record matches this folder";

                    pushUnchecked({
                        kind: "orphan",
                        ownership: { status: "unknown", hint },
                        ...(gitReg?.entry.branch === undefined
                            ? {}
                            : { branch: gitReg.entry.branch }),
                        lastActivityAt: Math.round(stat.mtimeMs),
                        lastActivitySource: "folder-mtime",
                        protectedReason:
                            "Unowned folder — inspect manually. Pocket never deletes orphans automatically.",
                        ...sizedMeta,
                    });
                }
            } catch (error) {
                addError(`Stopped listing ${rootPath}: ${describe(error)}`);
            }
        }
    }

    // Reconcile session worktrees not seen under `rootPath` (only when the root scan itself completed cleanly).
    if (rootError === undefined && !limits.truncatedEntries && !limits.timedOut) {
        for (const [canonical, list] of sessionsByCanonical) {
            if (seenSessionWorktreePaths.has(canonical)) {
                continue;
            }

            const existsOnDisk = lstatSync(canonical, { throwIfNoEntry: false }) !== undefined;

            for (const { id, meta } of list) {
                const worktree = meta.worktree!;
                const creator =
                    meta.createdBy === undefined ? undefined : app.config.userById(meta.createdBy);

                folders.push({
                    name: basename(worktree.path),
                    path: worktree.path,
                    kind: existsOnDisk ? "ambiguous" : "session",
                    ownership: {
                        status: "session",
                        sessionId: id,
                        title: meta.title ?? "New session",
                        archived: meta.archived === true,
                        ...(creator === undefined ? {} : { ownerName: creator.name }),
                        isOwner: creator !== undefined,
                        ...(meta.linkedFrom === undefined
                            ? {}
                            : { linkedFrom: meta.linkedFrom.id }),
                    },
                    branch: worktree.branch,
                    source: worktree.source,
                    lastActivityAt: meta.updatedAt,
                    lastActivitySource: "session",
                    ...(existsOnDisk ? {} : { bytes: 0 }),
                    gitState: existsOnDisk ? "not-checked" : "missing",
                    eligibleForRemoval: false,
                    protectedReason: existsOnDisk
                        ? "Worktree path is outside managed worktrees root."
                        : "Worktree folder is missing on disk — restart recovers the session's folder.",
                    gitRegistered: gitWorktreeByCanonical.has(canonical),
                });
            }
        }
    }

    const staleRegistrations: StaleGitWorktreeEntry[] = [];

    for (const snapshot of repoSnapshots.values()) {
        // Index 0 is the repository's main worktree; only inspect linked worktrees.
        for (const wt of snapshot.worktrees.slice(1)) {
            const underRoot = isPathInside(rootPath, wt.canonicalPath);
            const sessionMatches = sessionsByCanonical.get(wt.canonicalPath) ?? [];
            const deletedMatch = deletedByCanonical.get(wt.canonicalPath);
            const pocketBranch = wt.branch?.startsWith("pocket/") === true;

            if (
                !underRoot &&
                sessionMatches.length === 0 &&
                deletedMatch === undefined &&
                !pocketBranch
            ) {
                continue;
            }

            const exists = lstatSync(wt.canonicalPath, { throwIfNoEntry: false }) !== undefined;
            const ownership: StaleGitWorktreeEntry["ownership"] =
                sessionMatches.length === 1
                    ? {
                          sessionId: sessionMatches[0]!.id,
                          title: sessionMatches[0]!.meta.title ?? "New session",
                          archived: sessionMatches[0]!.meta.archived === true,
                      }
                    : deletedMatch !== undefined
                      ? {
                            sessionId: deletedMatch.id,
                            ...(deletedMatch.record.title === undefined
                                ? {}
                                : { title: deletedMatch.record.title }),
                        }
                      : "unknown";

            if (wt.prunable || !exists) {
                staleRegistrations.push({
                    repoPath: snapshot.repoPath,
                    path: wt.path,
                    ...(wt.branch === undefined ? {} : { branch: wt.branch }),
                    status: "prunable",
                    detail: wt.prunableReason
                        ? `Missing folder (${wt.prunableReason}) — inspect or prune manually with git.`
                        : "Worktree folder is missing on disk — inspect or prune manually with git.",
                    ownership,
                });
            } else if (sessionMatches.length === 0 && deletedMatch === undefined) {
                staleRegistrations.push({
                    repoPath: snapshot.repoPath,
                    path: wt.path,
                    ...(wt.branch === undefined ? {} : { branch: wt.branch }),
                    status: wt.locked ? "locked-unowned" : "unowned",
                    detail: wt.locked
                        ? `Locked in Git${wt.lockReason ? ` (${wt.lockReason})` : ""} with no Pocket session owner — inspect manually.`
                        : "Registered in Git with no Pocket session owner — inspect manually.",
                    ownership: "unknown",
                });
            }
        }
    }

    const branches: RetainedBranchEntry[] = [];

    const matchesRepo = (worktree: Worktree, snapshot: RepoSnapshot): boolean => {
        if (worktree.gitDir !== undefined) {
            return canonicalOrResolved(worktree.gitDir) === snapshot.commonDir;
        }

        const source = canonicalOrResolved(worktree.source);

        return source === snapshot.repoPath || isPathInside(snapshot.repoPath, source);
    };

    for (const snapshot of repoSnapshots.values()) {
        for (const info of snapshot.pocketBranches) {
            const byBranchRepo = (sessionsByBranch.get(info.branch) ?? []).find(
                ({ meta }) => meta.worktree !== undefined && matchesRepo(meta.worktree, snapshot),
            );
            const byCheckedOut =
                info.worktreePath === undefined
                    ? undefined
                    : sessionsByCanonical.get(info.worktreePath)?.[0];
            const sessionMatch = byBranchRepo ?? byCheckedOut;
            const deletedMatch = (deletedByBranch.get(info.branch) ?? []).find(
                ({ record }) =>
                    record.worktree !== undefined && matchesRepo(record.worktree, snapshot),
            );

            if (sessionMatch !== undefined) {
                const liveCheckout =
                    info.worktreePath !== undefined &&
                    lstatSync(info.worktreePath, { throwIfNoEntry: false }) !== undefined;

                branches.push({
                    repoPath: snapshot.repoPath,
                    branch: info.branch,
                    commit: info.commit,
                    ...(info.lastCommitAt === undefined ? {} : { lastCommitAt: info.lastCommitAt }),
                    ...(info.worktreePath === undefined ? {} : { checkedOutIn: info.worktreePath }),
                    state: liveCheckout ? "active-worktree" : "retained",
                    ownership: {
                        status: "session",
                        sessionId: sessionMatch.id,
                        title: sessionMatch.meta.title ?? "New session",
                        archived: sessionMatch.meta.archived === true,
                    },
                });
            } else if (deletedMatch !== undefined) {
                branches.push({
                    repoPath: snapshot.repoPath,
                    branch: info.branch,
                    commit: info.commit,
                    ...(info.lastCommitAt === undefined ? {} : { lastCommitAt: info.lastCommitAt }),
                    ...(info.worktreePath === undefined ? {} : { checkedOutIn: info.worktreePath }),
                    state: "retained",
                    ownership: {
                        status: "removed-session",
                        sessionId: deletedMatch.id,
                        ...(deletedMatch.record.title === undefined
                            ? {}
                            : { title: deletedMatch.record.title }),
                    },
                });
            } else {
                branches.push({
                    repoPath: snapshot.repoPath,
                    branch: info.branch,
                    commit: info.commit,
                    ...(info.lastCommitAt === undefined ? {} : { lastCommitAt: info.lastCommitAt }),
                    ...(info.worktreePath === undefined ? {} : { checkedOutIn: info.worktreePath }),
                    state: "unknown",
                    ownership: { status: "unknown" },
                });
            }
        }
    }

    const orderOf = (entry: WorktreeFolderEntry): number => {
        if (entry.eligibleForRemoval) {
            return 0;
        }

        if (entry.kind === "orphan" || entry.kind === "ambiguous") {
            return 1;
        }

        if (entry.kind === "incomplete-removal" || entry.kind === "pending-creation") {
            return 2;
        }

        return 3;
    };

    folders.sort(
        (a, b) =>
            orderOf(a) - orderOf(b) ||
            (a.lastActivityAt ?? Number.MAX_SAFE_INTEGER) -
                (b.lastActivityAt ?? Number.MAX_SAFE_INTEGER) ||
            a.name.localeCompare(b.name),
    );

    let eligibleCount = 0;
    let eligibleBytes = 0;
    let eligibleBytesTruncated = false;
    let protectedCount = 0;
    let orphanCount = 0;
    let ambiguousCount = 0;
    let totalDiskBytes = 0;
    let totalDiskBytesTruncated = false;

    for (const folder of folders) {
        if (folder.bytes !== undefined) {
            totalDiskBytes += folder.bytes;
        }

        if (folder.bytesTruncated) {
            totalDiskBytesTruncated = true;
        }

        if (folder.eligibleForRemoval) {
            eligibleCount++;
            eligibleBytes += folder.bytes ?? 0;

            if (folder.bytesTruncated) {
                eligibleBytesTruncated = true;
            }
        } else {
            protectedCount++;
        }

        if (folder.kind === "orphan") {
            orphanCount++;
        } else if (folder.kind === "ambiguous") {
            ambiguousCount++;
        }
    }

    const liveBranchCount = branches.filter((b) => b.state === "active-worktree").length;
    const leftoverBranchCount = branches.length - liveBranchCount;

    return {
        scannedAt,
        rootPath,
        ...(rootError === undefined ? {} : { rootError }),
        folders,
        staleRegistrations,
        branches,
        repos,
        summary: {
            folderCount: folders.length,
            eligibleCount,
            eligibleBytes,
            eligibleBytesTruncated,
            protectedCount,
            orphanCount,
            ambiguousCount,
            totalDiskBytes,
            totalDiskBytesTruncated,
            staleRegistrationCount: staleRegistrations.length,
            leftoverBranchCount,
            liveBranchCount,
        },
        limits,
        errors,
    };
}

async function inspectOwnedSessionFolder(params: {
    app: WorktreeInventoryDeps;
    id: number;
    meta: SessionMeta;
    worktree: Worktree;
    name: string;
    fullPath: string;
    gitReg: { repoPath: string; commonDir: string; entry: PorcelainWorktree } | undefined;
    busyCwds: readonly string[];
    liveSessionCwds: readonly { id: number; cwd: string }[];
    sizeBudget: SizeBudget;
    signal?: AbortSignal;
    deletedByCanonical: ReadonlyMap<string, { id: number; record: RemovedSession }>;
    pendingByName: ReadonlyMap<string, PendingWorktreeRecord>;
}): Promise<WorktreeFolderEntry> {
    const {
        app,
        id,
        meta,
        worktree,
        name,
        fullPath,
        gitReg,
        busyCwds,
        liveSessionCwds,
        sizeBudget,
        signal,
        deletedByCanonical,
        pendingByName,
    } = params;
    const convId = id as unknown as ConversationId;
    const creator = meta.createdBy === undefined ? undefined : app.config.userById(meta.createdBy);
    const ownership: WorktreeFolderOwnership = {
        status: "session",
        sessionId: id,
        title: meta.title ?? "New session",
        archived: meta.archived === true,
        ...(creator === undefined ? {} : { ownerName: creator.name }),
        isOwner: creator !== undefined,
        ...(meta.linkedFrom === undefined ? {} : { linkedFrom: meta.linkedFrom.id }),
    };

    // Verify managedStorage pin before trusting folder for git commands.
    let verifiedFolder: string | undefined;

    try {
        verifiedFolder = app.managedStorage.folder("worktrees", name);
    } catch {
        verifiedFolder = undefined;
    }

    const sized = await boundedSizeOf(fullPath, sizeBudget);

    if (verifiedFolder !== fullPath) {
        return {
            name,
            path: fullPath,
            kind: "ambiguous",
            ownership,
            branch: worktree.branch,
            source: worktree.source,
            ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
            lastActivityAt: meta.updatedAt,
            lastActivitySource: "session",
            bytes: sized.bytes,
            ...(sized.truncated ? { bytesTruncated: true } : {}),
            gitState: "not-checked",
            eligibleForRemoval: false,
            protectedReason: "Worktree folder identity could not be verified by managed storage.",
            gitRegistered: gitReg !== undefined,
            ...(gitReg?.entry.locked ? { gitLocked: true } : {}),
        };
    }

    const tree = app.conversationsOf(convId);
    const treeIds = new Set(tree.map(Number));
    const inside = (cwd: string) => inWorktree(worktree, cwd);
    const busy = tree.some((each) => app.isBusy(each)) || busyCwds.some(inside);
    const backgroundState =
        meta.archived === true && !busy
            ? await liveBackgroundTaskState(app, convId, {
                  interrupted: () => signal?.aborted === true || Date.now() > sizeBudget.deadline,
              })
            : "none";
    const sharedWith = liveSessionCwds.find((other) => !treeIds.has(other.id) && inside(other.cwd));
    const inFlight = app.commands.isWorktreeInFlight(worktree);
    const locks = await inspectGitLocks(fullPath, gitReg?.commonDir ?? worktree.gitDir);
    const gitLocked = locks.locked || gitReg?.entry.locked === true;
    const lockReason = locks.lockReason ?? gitReg?.entry.lockReason;
    let detached = gitReg?.entry.detached === true;
    let status: GitStatusInspection;

    if (!locks.validPointer) {
        status = {
            state: "unknown",
            hasIgnored: false,
            hasIgnoredEnv: false,
            hasUntracked: false,
            hasTrackedChanges: false,
            detail: "Worktree .git pointer could not be verified safely.",
        };
    } else {
        if (!detached && gitReg === undefined) {
            const sym = await git(fullPath, ["symbolic-ref", "-q", "HEAD"], {
                safeReadOnly: true,
                allowExit: [1],
                timeoutMs: INVENTORY_LIMITS.gitTimeoutMs,
                signal,
            }).catch(() => undefined);

            if (sym !== undefined && sym.trim() === "") {
                detached = true;
            }
        }

        status = await inspectWorktreeGitStatus(fullPath, { signal });
    }

    const gitState: WorktreeGitState = gitLocked ? "locked" : detached ? "detached" : status.state;

    let protectedReason: string | undefined;

    if (deletedByCanonical.has(fullPath)) {
        protectedReason = "Held by an incomplete removal record.";
    } else if (pendingByName.has(name) || hasPendingWorktreeFile(app.dataDir, name)) {
        protectedReason = "Worktree creation record is still pending.";
    } else if (meta.archived !== true) {
        protectedReason = "Session is active (archive it first).";
    } else if (busy) {
        protectedReason = "Pi is working in this worktree.";
    } else if (backgroundState === "live") {
        protectedReason = "Session has active background tasks.";
    } else if (backgroundState !== "none") {
        protectedReason = "Could not verify background tasks.";
    } else if (inFlight !== undefined) {
        protectedReason =
            inFlight === "removing"
                ? "Worktree is currently being removed."
                : inFlight === "moving"
                  ? "A session is moving into this worktree."
                  : "A session is being created in this worktree.";
    } else if (sharedWith !== undefined) {
        protectedReason = "Another session works in this worktree.";
    } else if (!locks.validPointer) {
        protectedReason = "Worktree .git metadata could not be verified safely.";
    } else if (gitLocked) {
        protectedReason = lockReason
            ? `Locked in Git (${lockReason}).`
            : "Worktree is locked in Git.";
    } else if (locks.busyLock !== undefined) {
        protectedReason = `Git operation in progress (${locks.busyLock}).`;
    } else if (detached) {
        protectedReason = "HEAD is detached — commits may not be on a branch.";
    } else if (status.state === "changes") {
        protectedReason = "Has uncommitted changes.";
    } else if (status.state === "untracked") {
        protectedReason = "Has untracked files.";
    } else if (status.state === "ignored-env") {
        protectedReason = "Has an ignored .env file.";
    } else if (status.state === "unknown") {
        protectedReason = status.detail
            ? `Could not verify Git status: ${status.detail}`
            : "Could not verify Git status.";
    }

    return {
        name,
        path: fullPath,
        kind: "session",
        ownership,
        branch: worktree.branch,
        source: worktree.source,
        ...(gitReg === undefined ? {} : { repoPath: gitReg.repoPath }),
        lastActivityAt: meta.updatedAt,
        lastActivitySource: "session",
        bytes: sized.bytes,
        ...(sized.truncated ? { bytesTruncated: true } : {}),
        gitState,
        eligibleForRemoval: protectedReason === undefined,
        ...(protectedReason === undefined ? {} : { protectedReason }),
        gitRegistered: gitReg !== undefined,
        ...(gitLocked ? { gitLocked: true } : {}),
    };
}
