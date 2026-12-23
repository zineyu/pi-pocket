import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    type CreateSession,
    type PatchSession,
    type PersistedEventType,
    type Session,
} from "@pi-pocket/shared";

interface SessionRow {
    id: string;
    title: string;
    cwd: string;
    archived: number;
    created_at: number;
    updated_at: number;
}

function rowToSession(row: SessionRow): Session {
    return {
        id: row.id,
        title: row.title,
        cwd: row.cwd,
        archived: row.archived === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

export class SessionsService {
    readonly #db: DatabaseSync;
    readonly #emit: (type: PersistedEventType, payload: Record<string, unknown>) => void;

    constructor(
        db: DatabaseSync,
        emit: (type: PersistedEventType, payload: Record<string, unknown>) => void,
    ) {
        this.#db = db;
        this.#emit = emit;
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

    create(input: CreateSession): Session {
        const now = Date.now();
        const session: Session = {
            id: randomUUID(),
            title: input.title,
            cwd: input.cwd,
            archived: false,
            createdAt: now,
            updatedAt: now,
        };

        this.#db
            .prepare(
                `INSERT INTO sessions (id, title, cwd, archived, created_at, updated_at)
                 VALUES (?, ?, ?, 0, ?, ?)`,
            )
            .run(session.id, session.title, session.cwd, session.createdAt, session.updatedAt);

        this.#emit("session.created", { session });

        return session;
    }

    update(id: string, patch: PatchSession): Session {
        const current = this.get(id);
        const next: Session = {
            ...current,
            title: patch.title ?? current.title,
            archived: patch.archived ?? current.archived,
            updatedAt: Date.now(),
        };

        this.#db
            .prepare("UPDATE sessions SET title = ?, archived = ?, updated_at = ? WHERE id = ?")
            .run(next.title, next.archived ? 1 : 0, next.updatedAt, next.id);

        this.#emit("session.updated", { session: next });

        return next;
    }

    remove(id: string): void {
        const result = this.#db.prepare("DELETE FROM sessions WHERE id = ?").run(id);

        if (result.changes === 0) {
            throw new AppError("not_found", `Session ${id} not found`);
        }

        this.#emit("session.deleted", { id });
    }
}
