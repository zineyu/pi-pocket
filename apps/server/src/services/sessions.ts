import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    type CreateSession,
    type PatchSession,
    type PersistedEventType,
    type Session,
    type SessionReportPolicy,
    type SessionRoleKind,
} from "@pi-pocket/shared";

interface SessionRow {
    id: string;
    title: string;
    cwd: string;
    archived: number;
    model_spec: string | null;
    thinking_level: string | null;
    system_instructions: string | null;
    forked_from_session_id: string | null;
    parent_session_id: string | null;
    role_kind: SessionRoleKind;
    team_id: string | null;
    report_policy: SessionReportPolicy;
    pip_user_id: string | null;
    created_at: number;
    updated_at: number;
}

export interface CreateSessionOptions {
    forkedFromSessionId?: string;
    parentSessionId?: string | null;
    roleKind?: SessionRoleKind;
    teamId?: string | null;
    reportPolicy?: SessionReportPolicy;
    pipUserId?: string | null;
}

function rowToSession(row: SessionRow): Session {
    return {
        id: row.id,
        title: row.title,
        cwd: row.cwd,
        archived: row.archived === 1,
        modelSpec: row.model_spec,
        thinkingLevel: row.thinking_level,
        systemInstructions: row.system_instructions,
        forkedFromSessionId: row.forked_from_session_id,
        parentSessionId: row.parent_session_id,
        roleKind: row.role_kind,
        teamId: row.team_id,
        reportPolicy: row.report_policy,
        pipUserId: row.pip_user_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

export class SessionsService {
    readonly #db: DatabaseSync;
    readonly #emit: (type: PersistedEventType, payload: Record<string, unknown>) => void;
    readonly #now: () => number;
    readonly #beforeRemove: Array<(sessionId: string) => void> = [];

    constructor(
        db: DatabaseSync,
        emit: (type: PersistedEventType, payload: Record<string, unknown>) => void,
        now: () => number = Date.now,
    ) {
        this.#db = db;
        this.#emit = emit;
        this.#now = now;
    }

    onBeforeRemove(listener: (sessionId: string) => void): void {
        this.#beforeRemove.push(listener);
    }

    list(): Session[] {
        const rows = this.#db
            .prepare("SELECT * FROM sessions ORDER BY updated_at DESC")
            .all() as unknown as SessionRow[];

        return rows.map(rowToSession);
    }

    get(id: string): Session {
        const row = this.#db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as unknown as
            SessionRow | undefined;

        if (!row) {
            throw new AppError("not_found", `Session ${id} not found`);
        }

        return rowToSession(row);
    }

    findByPipUserId(userId: string): Session | undefined {
        const row = this.#db
            .prepare("SELECT * FROM sessions WHERE pip_user_id = ?")
            .get(userId) as unknown as SessionRow | undefined;

        return row === undefined ? undefined : rowToSession(row);
    }

    create(input: CreateSession, options: CreateSessionOptions = {}): Session {
        const now = this.#now();
        const parentSessionId = options.parentSessionId ?? input.parentSessionId ?? null;

        if (parentSessionId !== null) {
            this.get(parentSessionId);
        }

        const session: Session = {
            id: randomUUID(),
            title: input.title,
            cwd: input.cwd,
            archived: false,
            modelSpec: input.modelSpec ?? null,
            thinkingLevel: input.thinkingLevel ?? null,
            systemInstructions: input.systemInstructions ?? null,
            forkedFromSessionId: options.forkedFromSessionId ?? null,
            parentSessionId,
            roleKind: options.roleKind ?? input.roleKind ?? "primary",
            teamId: options.teamId ?? input.teamId ?? null,
            reportPolicy: options.reportPolicy ?? input.reportPolicy ?? "always",
            pipUserId: options.pipUserId ?? null,
            createdAt: now,
            updatedAt: now,
        };

        this.#db
            .prepare(
                `INSERT INTO sessions
                    (id, title, cwd, archived, model_spec, thinking_level, system_instructions,
                     forked_from_session_id, parent_session_id, role_kind, team_id, report_policy,
                     pip_user_id, created_at, updated_at)
                 VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                session.id,
                session.title,
                session.cwd,
                session.modelSpec,
                session.thinkingLevel,
                session.systemInstructions,
                session.forkedFromSessionId,
                session.parentSessionId,
                session.roleKind,
                session.teamId,
                session.reportPolicy,
                session.pipUserId,
                session.createdAt,
                session.updatedAt,
            );

        this.#emit("session.created", { session });

        return session;
    }

    update(id: string, patch: PatchSession): Session {
        const current = this.get(id);
        const next: Session = {
            ...current,
            title: patch.title ?? current.title,
            cwd: patch.cwd ?? current.cwd,
            archived: patch.archived ?? current.archived,
            modelSpec: patch.modelSpec !== undefined ? patch.modelSpec : current.modelSpec,
            thinkingLevel:
                patch.thinkingLevel !== undefined ? patch.thinkingLevel : current.thinkingLevel,
            systemInstructions:
                patch.systemInstructions !== undefined
                    ? patch.systemInstructions
                    : current.systemInstructions,
            reportPolicy: patch.reportPolicy ?? current.reportPolicy,
            teamId: patch.teamId !== undefined ? patch.teamId : current.teamId,
            updatedAt: this.#now(),
        };

        this.#db
            .prepare(
                `UPDATE sessions
                 SET title = ?, cwd = ?, archived = ?, model_spec = ?, thinking_level = ?,
                     system_instructions = ?, report_policy = ?, team_id = ?, updated_at = ?
                 WHERE id = ?`,
            )
            .run(
                next.title,
                next.cwd,
                next.archived ? 1 : 0,
                next.modelSpec,
                next.thinkingLevel,
                next.systemInstructions,
                next.reportPolicy,
                next.teamId,
                next.updatedAt,
                next.id,
            );

        this.#emit("session.updated", { session: next });

        return next;
    }

    remove(id: string): void {
        this.get(id);

        for (const listener of this.#beforeRemove) {
            listener(id);
        }

        const result = this.#db.prepare("DELETE FROM sessions WHERE id = ?").run(id);

        if (result.changes === 0) {
            throw new AppError("not_found", `Session ${id} not found`);
        }

        this.#emit("session.deleted", { id });
    }
}
