import { randomUUID } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { defineTask, type Task } from "@earendil-works/pi-durable";
import { mkdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AppError, type Worktree, type WorktreePost } from "@pi-pocket/shared";
import type { TaskService } from "../tasks/service.ts";
import type { SessionsService } from "../services/sessions.ts";
import { git, requireRepo, validateBranchName } from "./git.ts";

const WORKTREE_CLEANUP_TASK_KIND = "workspace.worktree-cleanup";

export const DEFAULT_WORKTREE_CLEANUP_INTERVAL_MS = 60_000;

interface WorktreeRow {
    id: string;
    session_id: string;
    repo_root: string;
    worktree_path: string;
    branch: string;
    created_at: number;
    removed_at: number | null;
}

interface CleanupTaskInput {
    readonly intervalMs: number;
}

export interface WorktreesServiceOptions {
    readonly db: DatabaseSync;
    readonly tasks: TaskService;
    readonly sessions: SessionsService;
    readonly worktreesDir: string;
    readonly cleanupIntervalMs?: number;
    readonly now?: () => number;
}

function rowToWorktree(row: WorktreeRow): Worktree {
    return {
        id: row.id,
        sessionId: row.session_id,
        repoRoot: row.repo_root,
        worktreePath: row.worktree_path,
        branch: row.branch,
        createdAt: row.created_at,
        removedAt: row.removed_at,
    };
}

function isWithin(root: string, candidate: string): boolean {
    const rel = relative(root, candidate);

    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Managed git worktrees with SQLite ownership and a durable cleanup sweep. */
export class WorktreesService {
    readonly #db: DatabaseSync;
    readonly #tasks: TaskService;
    readonly #sessions: SessionsService;
    readonly #worktreesDir: string;
    readonly #cleanupIntervalMs: number;
    readonly #now: () => number;
    readonly #definition: Task<CleanupTaskInput, { phase: "sweep" }, null, object>;
    #taskId = "0";

    constructor(options: WorktreesServiceOptions) {
        this.#db = options.db;
        this.#tasks = options.tasks;
        this.#sessions = options.sessions;
        this.#worktreesDir = resolve(options.worktreesDir);
        this.#cleanupIntervalMs = Math.max(
            1,
            options.cleanupIntervalMs ?? DEFAULT_WORKTREE_CLEANUP_INTERVAL_MS,
        );
        this.#now = options.now ?? Date.now;

        this.#definition = defineTask<CleanupTaskInput, { phase: "sweep" }, null, object>({
            name: WORKTREE_CLEANUP_TASK_KIND,
            version: 1,
            initial: () => ({ phase: "sweep" }),
            phases: {
                sweep: async (_task, runtime, context) => {
                    await this.sweep();
                    await runtime.commit(
                        () => ({
                            status: "sleeping",
                            until: this.#now() + this.#cleanupIntervalMs,
                            checkpoint: { phase: "sweep" },
                        }),
                        context,
                    );
                },
            },
            abort: async (_task, runtime, context) => {
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                );
            },
        });
        this.#tasks.registerTask(this.#definition, ({ input }) => ({
            label: "Worktree cleanup",
            detail: `every ${Math.round(input.intervalMs / 1000)}s`,
        }));
    }

    async init(): Promise<void> {
        const existing = await this.#tasks.findActive(WORKTREE_CLEANUP_TASK_KIND);

        if (existing !== undefined) {
            this.#taskId = String(existing.record.id);
            return;
        }

        const taskId = await this.#tasks.createTask(this.#definition, {
            intervalMs: this.#cleanupIntervalMs,
        });

        this.#taskId = String(taskId);
    }

    get worktreesDir(): string {
        return this.#worktreesDir;
    }

    get taskId(): string {
        return this.#taskId;
    }

    async create(sessionId: string, input: WorktreePost): Promise<Worktree> {
        if (input.path !== undefined) {
            const candidate = isAbsolute(input.path)
                ? resolve(input.path)
                : resolve(this.#worktreesDir, input.path);

            if (!isWithin(this.#worktreesDir, candidate)) {
                throw new AppError("forbidden", "Worktree path must be inside managed worktrees");
            }
        }

        const session = this.#sessions.get(sessionId);
        const repoRoot = await requireRepo(session.cwd);
        const id = randomUUID();
        const branch = input.branch?.trim() || `pocket/${id.slice(0, 8)}`;
        const worktreePath =
            input.path === undefined
                ? resolve(this.#worktreesDir, id)
                : isAbsolute(input.path)
                  ? resolve(input.path)
                  : resolve(this.#worktreesDir, input.path);

        if (!isWithin(this.#worktreesDir, worktreePath)) {
            throw new AppError("forbidden", "Worktree path must be inside managed worktrees");
        }

        await validateBranchName(repoRoot, branch);

        if (input.baseRef !== undefined && input.baseRef.includes("\0")) {
            throw new AppError("invalid", "Invalid base ref");
        }

        await mkdir(this.#worktreesDir, { recursive: true });

        if (lstatSafe(worktreePath) !== null) {
            throw new AppError("conflict", "Worktree destination already exists");
        }

        if (this.#activePathExists(worktreePath)) {
            throw new AppError("conflict", "Worktree path belongs to another active session");
        }

        let branchExists = true;

        try {
            await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
                cwd: repoRoot,
            });
        } catch {
            branchExists = false;
        }

        try {
            if (branchExists) {
                await git(["worktree", "add", worktreePath, branch], { cwd: repoRoot });
            } else {
                await git(
                    ["worktree", "add", "-b", branch, worktreePath, input.baseRef ?? "HEAD"],
                    { cwd: repoRoot },
                );
            }
        } catch (error) {
            const created = lstatSafe(worktreePath);

            if (
                created !== null &&
                !created.isSymbolicLink() &&
                isWithin(this.#worktreesDir, worktreePath) &&
                !this.#activePathExists(worktreePath)
            ) {
                rmSync(worktreePath, { recursive: true, force: true });
                await git(["worktree", "prune"], { cwd: repoRoot }).catch(() => "");
            }

            throw new AppError(
                "conflict",
                error instanceof Error ? error.message : "Could not create git worktree",
            );
        }

        const createdAt = this.#now();

        this.#db
            .prepare(
                `INSERT INTO worktrees
                    (id, session_id, repo_root, worktree_path, branch, created_at, removed_at)
                 VALUES (?, ?, ?, ?, ?, ?, NULL)`,
            )
            .run(id, sessionId, repoRoot, worktreePath, branch, createdAt);

        return this.#get(id);
    }

    list(sessionId: string): Worktree[] {
        this.#sessions.get(sessionId);
        const rows = this.#db
            .prepare("SELECT * FROM worktrees WHERE session_id = ? ORDER BY created_at DESC")
            .all(sessionId) as unknown as WorktreeRow[];

        return rows.map(rowToWorktree);
    }

    async remove(
        sessionId: string,
        input: WorktreePost & { id?: string } = {},
    ): Promise<{ ok: true }> {
        this.#sessions.get(sessionId);
        const rows = this.#db
            .prepare("SELECT * FROM worktrees WHERE session_id = ? ORDER BY created_at DESC")
            .all(sessionId) as unknown as WorktreeRow[];
        const target =
            input.id === undefined
                ? rows.find((row) => row.removed_at === null)
                : rows.find((row) => row.id === input.id && row.removed_at === null);

        if (!target) {
            throw new AppError("not_found", "No active worktree found for this session");
        }

        await this.#cleanupRow(target, input.force === true);

        const removedAt = this.#now();

        this.#db
            .prepare("UPDATE worktrees SET removed_at = ? WHERE id = ?")
            .run(removedAt, target.id);

        return { ok: true };
    }

    async sweep(): Promise<number> {
        const rows = this.#db
            .prepare("SELECT * FROM worktrees WHERE removed_at IS NOT NULL")
            .all() as unknown as WorktreeRow[];
        let cleaned = 0;

        for (const row of rows) {
            try {
                await this.#cleanupRow(row, false);
                cleaned += 1;
            } catch {
                // Retry on the next durable cleanup sweep.
            }
        }

        await Promise.all(
            [...new Set(rows.map((row) => row.repo_root))].map((repoRoot) =>
                git(["worktree", "prune"], { cwd: repoRoot, allowExit: [0] }).catch(() => ""),
            ),
        );

        return cleaned;
    }

    async #cleanupRow(row: WorktreeRow, force: boolean): Promise<void> {
        if (!isWithin(this.#worktreesDir, resolve(row.worktree_path))) {
            throw new AppError("forbidden", "Worktree path is outside managed worktrees");
        }

        if (this.#activePathExists(row.worktree_path, row.id)) {
            throw new AppError("conflict", "Worktree path belongs to another active session");
        }

        const before = lstatSafe(row.worktree_path);

        if (before !== null && before.isSymbolicLink()) {
            throw new AppError("conflict", "Worktree path is a symbolic link");
        }

        try {
            await git(
                ["worktree", "remove", ...(force ? ["--force"] : []), "--", row.worktree_path],
                { cwd: row.repo_root },
            );
        } catch (error) {
            if (lstatSafe(row.worktree_path) !== null) {
                await git(["worktree", "prune"], { cwd: row.repo_root }).catch(() => "");

                if (!force) {
                    throw new AppError(
                        "conflict",
                        error instanceof Error ? error.message : "Could not remove worktree",
                    );
                }
            } else {
                await git(["worktree", "prune"], { cwd: row.repo_root }).catch(() => "");
            }
        }

        const after = lstatSafe(row.worktree_path);

        if (after === null) {
            return;
        }

        if (!force || after.isSymbolicLink()) {
            throw new AppError("conflict", "Dirty worktree requires explicit force removal");
        }

        rmSync(row.worktree_path, { recursive: true, force: true });
        await git(["worktree", "prune"], { cwd: row.repo_root }).catch(() => "");
    }

    #activePathExists(worktreePath: string, excludeId?: string): boolean {
        const row =
            excludeId === undefined
                ? this.#db
                      .prepare(
                          "SELECT 1 AS present FROM worktrees WHERE worktree_path = ? AND removed_at IS NULL LIMIT 1",
                      )
                      .get(worktreePath)
                : this.#db
                      .prepare(
                          `SELECT 1 AS present FROM worktrees
                           WHERE worktree_path = ? AND removed_at IS NULL AND id != ? LIMIT 1`,
                      )
                      .get(worktreePath, excludeId);

        return row !== undefined;
    }

    #get(id: string): Worktree {
        const row = this.#db.prepare("SELECT * FROM worktrees WHERE id = ?").get(id) as
            WorktreeRow | undefined;

        if (!row) {
            throw new AppError("not_found", `Worktree ${id} not found`);
        }

        return rowToWorktree(row);
    }
}

function lstatSafe(path: string) {
    try {
        return lstatSync(path);
    } catch {
        return null;
    }
}
