import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    CreateMemorySchema,
    INVISIBLE_CLASS,
    MemoryScopeSchema,
    UpdateMemorySchema,
    type CreateMemory,
    type Memory,
    type MemoryScope,
    type MemoryStatus,
    type UpdateMemory,
} from "@pi-pocket/shared";
import type { SessionsService } from "../services/sessions.ts";

const INVISIBLE = new RegExp(`[${INVISIBLE_CLASS}]`, "gu");

/** Flatten text to one line and strip every invisible control/format/blank character. */
export function sanitizeMemoryText(input: unknown): string {
    if (typeof input !== "string") {
        return "";
    }

    return input.replace(/\s+/g, " ").replace(INVISIBLE, "").replace(/ {2,}/g, " ").trim();
}

interface GitMarker {
    readonly key: string;
}

function findGitMarker(folder: string): GitMarker | undefined {
    let current = resolve(folder);

    for (let depth = 0; depth < 32; depth += 1) {
        const dotGit = join(current, ".git");

        if (existsSync(dotGit)) {
            const stat = statSync(dotGit);

            if (stat.isDirectory()) {
                return { key: `git:${realpathSync(dotGit)}` };
            }

            if (stat.isFile()) {
                const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));

                if (match?.[1] !== undefined) {
                    const gitDir = resolve(current, match[1].trim());
                    const commonDirFile = join(gitDir, "commondir");
                    let commonDir = gitDir;

                    if (existsSync(commonDirFile)) {
                        const rel = readFileSync(commonDirFile, "utf8").trim();

                        if (rel.length > 0) {
                            commonDir = resolve(gitDir, rel);
                        }
                    } else if (
                        basename(dirname(gitDir)) === "worktrees" &&
                        basename(dirname(dirname(gitDir))) === ".git"
                    ) {
                        commonDir = dirname(dirname(gitDir));
                    }

                    try {
                        commonDir = realpathSync(commonDir);
                    } catch {
                        // Keep the resolved path if realpath cannot resolve it.
                    }

                    return { key: `git:${commonDir}` };
                }
            }
        }

        const bare =
            existsSync(join(current, "HEAD")) &&
            existsSync(join(current, "objects")) &&
            existsSync(join(current, "refs"));

        if (bare) {
            return { key: `git:${current}` };
        }

        const parent = dirname(current);

        if (parent === current) {
            break;
        }

        current = parent;
    }

    return undefined;
}

/** Stable lesson scope key: shared git directory for a checkout and its worktrees, else the folder path. */
export function projectKeyFor(folder: string): string {
    const real = (() => {
        try {
            return realpathSync(folder);
        } catch {
            return resolve(folder);
        }
    })();
    const marker = findGitMarker(real);

    return marker?.key ?? `folder:${real}`;
}

interface MemoryRow {
    id: string;
    scope: string;
    scope_key: string | null;
    text: string;
    status: string;
    created_at: number;
    updated_at: number;
}

function rowToMemory(row: MemoryRow): Memory {
    return {
        id: row.id,
        scope: row.scope as MemoryScope,
        scopeKey: row.scope_key,
        text: row.text,
        status: row.status as MemoryStatus,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

export interface MemoryFilter {
    readonly scope?: MemoryScope;
    readonly scopeKey?: string | null;
    readonly status?: MemoryStatus;
    readonly sessionId?: string;
    readonly cwd?: string;
}

export interface MemoryServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly now?: () => number;
    readonly maxTextLength?: number;
}

/** Project/global/session lessons with sanitization and an approval queue. */
export class MemoryService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #now: () => number;
    readonly #maxTextLength: number;

    constructor(options: MemoryServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#now = options.now ?? Date.now;
        this.#maxTextLength = options.maxTextLength ?? 2000;
    }

    create(input: CreateMemory & { sessionId?: string }): Memory;
    create(sessionId: string, input: CreateMemory): Memory;
    create(first: (CreateMemory & { sessionId?: string }) | string, second?: CreateMemory): Memory {
        const raw = (
            typeof first === "string"
                ? { ...(second ?? ({} as CreateMemory)), sessionId: first }
                : first
        ) as Record<string, unknown>;
        const aliased = {
            ...raw,
            ...(raw.scope === "everywhere" ? { scope: "global" } : {}),
        };
        const parsed = CreateMemorySchema.safeParse(aliased);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid memory request",
            );
        }

        const text = this.#text(parsed.data.text);
        const requestedScope = (parsed.data.scope ?? "project") as MemoryScope;
        const scope = MemoryScopeSchema.parse(requestedScope);
        const rawKey =
            parsed.data.scopeKey ?? (typeof raw.scope_key === "string" ? raw.scope_key : undefined);
        const sessionId =
            typeof raw.sessionId === "string" && raw.sessionId.length > 0
                ? raw.sessionId
                : undefined;
        const scopeKey = this.#resolveScopeKey(
            scope,
            rawKey ?? undefined,
            sessionId,
            parsed.data.cwd,
        );
        const status: MemoryStatus =
            parsed.data.status ?? (parsed.data.pending === true ? "pending" : "approved");
        const id = randomUUID();
        const now = this.#now();

        this.#db
            .prepare(
                `INSERT INTO memories
                    (id, scope, scope_key, text, status, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(id, scope, scopeKey, text, status, now, now);

        return this.get(id);
    }

    add(sessionId: string, input: CreateMemory): Memory {
        return this.create(sessionId, input);
    }

    remember(sessionId: string, input: CreateMemory): Memory {
        return this.create(sessionId, input);
    }

    list(): Memory[];
    list(filter?: MemoryFilter | string): Memory[];
    list(filter?: MemoryFilter | string): Memory[] {
        if (typeof filter === "string") {
            return this.contextFor(filter);
        }

        const clauses: string[] = [];
        const values: string[] = [];

        if (filter?.scope !== undefined) {
            clauses.push("scope = ?");
            values.push(filter.scope);
        }

        if (filter?.scopeKey !== undefined) {
            if (filter.scopeKey === null) {
                clauses.push("scope_key IS NULL");
            } else {
                clauses.push("scope_key = ?");
                values.push(filter.scopeKey);
            }
        }

        if (filter?.status !== undefined) {
            clauses.push("status = ?");
            values.push(filter.status);
        }

        if (filter?.sessionId !== undefined) {
            clauses.push("scope = 'session' AND scope_key = ?");
            values.push(filter.sessionId);
        }

        if (filter?.cwd !== undefined) {
            clauses.push("scope = 'project' AND scope_key = ?");
            values.push(projectKeyFor(filter.cwd));
        }

        const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
        const rows = this.#db
            .prepare(`SELECT * FROM memories ${where} ORDER BY created_at ASC, rowid ASC`)
            .all(...values) as unknown as MemoryRow[];

        return rows.map(rowToMemory);
    }

    get(id: string): Memory {
        return rowToMemory(this.#getRow(id));
    }

    update(id: string, patch: UpdateMemory & { scopeKey?: string | null }): Memory {
        const current = this.#getRow(id);
        const parsed = UpdateMemorySchema.safeParse(patch);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid memory update",
            );
        }

        const text = parsed.data.text === undefined ? current.text : this.#text(parsed.data.text);
        const scope = parsed.data.scope ?? (current.scope as MemoryScope);
        let scopeKey = current.scope_key;

        if (
            parsed.data.scope !== undefined ||
            parsed.data.scopeKey !== undefined ||
            parsed.data.cwd !== undefined
        ) {
            scopeKey = this.#resolveScopeKey(
                scope,
                parsed.data.scopeKey,
                undefined,
                parsed.data.cwd,
            );
        } else if (scope === "global") {
            scopeKey = null;
        }

        const status = parsed.data.status ?? (current.status as MemoryStatus);
        const now = this.#now();

        this.#db
            .prepare(
                `UPDATE memories
                 SET scope = ?, scope_key = ?, text = ?, status = ?, updated_at = ?
                 WHERE id = ?`,
            )
            .run(scope, scopeKey, text, status, now, id);

        return this.get(id);
    }

    remove(id: string): void {
        this.#getRow(id);
        this.#db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    }

    delete(id: string): void {
        this.remove(id);
    }

    pending(filter: { scope?: MemoryScope; scopeKey?: string | null } = {}): Memory[] {
        const clauses = ["status = 'pending'"];
        const values: string[] = [];

        if (filter.scope !== undefined) {
            clauses.push("scope = ?");
            values.push(filter.scope);
        }

        if (filter.scopeKey !== undefined) {
            if (filter.scopeKey === null) {
                clauses.push("scope_key IS NULL");
            } else {
                clauses.push("scope_key = ?");
                values.push(filter.scopeKey);
            }
        }

        const rows = this.#db
            .prepare(
                `SELECT * FROM memories WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC, rowid ASC`,
            )
            .all(...values) as unknown as MemoryRow[];

        return rows.map(rowToMemory);
    }

    approve(id: string): Memory {
        this.#getRow(id);
        const now = this.#now();

        this.#db
            .prepare("UPDATE memories SET status = 'approved', updated_at = ? WHERE id = ?")
            .run(now, id);

        return this.get(id);
    }

    reject(id: string): void {
        this.remove(id);
    }

    projectKey(folder: string): string {
        return projectKeyFor(folder);
    }

    /** Approved lessons in force for a session: global + matching project + matching session. */
    contextFor(sessionId: string, cwd?: string): Memory[] {
        const session = this.#sessions.get(sessionId);
        const projectKey = projectKeyFor(cwd ?? session.cwd);
        const rows = this.#db
            .prepare(
                `SELECT * FROM memories
                 WHERE status = 'approved'
                   AND (
                       scope = 'global'
                       OR (scope = 'project' AND scope_key = ?)
                       OR (scope = 'session' AND scope_key = ?)
                   )
                 ORDER BY created_at ASC, rowid ASC`,
            )
            .all(projectKey, sessionId) as unknown as MemoryRow[];

        return rows.map(rowToMemory);
    }

    lessonsFor(sessionId: string, cwd?: string): Memory[] {
        return this.contextFor(sessionId, cwd);
    }

    promptContext(sessionId: string, cwd?: string): string {
        const lessons = this.contextFor(sessionId, cwd);

        if (lessons.length === 0) {
            return "";
        }

        return [
            "Memory lessons for this workspace (apply where relevant):",
            ...lessons.map((lesson) => `- ${lesson.text}`),
        ].join("\n");
    }

    forPrompt(sessionId: string, cwd?: string): string {
        return this.promptContext(sessionId, cwd);
    }

    #text(input: string): string {
        const text = sanitizeMemoryText(input);

        if (text.length === 0) {
            throw new AppError("invalid", "Say what to remember");
        }

        if (text.length > this.#maxTextLength) {
            throw new AppError(
                "invalid",
                `Keep a memory lesson to ${this.#maxTextLength} characters`,
            );
        }

        return text;
    }

    #resolveScopeKey(
        scope: MemoryScope,
        scopeKey: string | null | undefined,
        sessionId: string | undefined,
        cwd: string | undefined,
    ): string | null {
        if (scope === "global") {
            return null;
        }

        if (scope === "session") {
            const key = scopeKey ?? sessionId;

            if (key === undefined || key === null || key === "") {
                throw new AppError("invalid", "Session lessons need a session id");
            }

            this.#sessions.get(key);

            return key;
        }

        if (scopeKey !== undefined && scopeKey !== null && scopeKey !== "") {
            if (existsSync(scopeKey)) {
                return projectKeyFor(scopeKey);
            }

            return scopeKey;
        }

        if (cwd !== undefined) {
            return projectKeyFor(cwd);
        }

        if (sessionId !== undefined) {
            return projectKeyFor(this.#sessions.get(sessionId).cwd);
        }

        throw new AppError("invalid", "Project lessons need a folder or session");
    }

    #getRow(id: string): MemoryRow {
        const row = this.#db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as
            MemoryRow | undefined;

        if (row === undefined) {
            throw new AppError("not_found", `Memory lesson ${id} not found`);
        }

        return row;
    }
}
