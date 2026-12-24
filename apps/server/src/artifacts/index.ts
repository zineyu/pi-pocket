import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    CreateArtifactSchema,
    CreateArtifactVersionSchema,
    PutArtifactStateSchema,
    type Artifact,
    type ArtifactState,
    type ArtifactVersion,
    type CreateArtifact,
    type CreateArtifactVersion,
    type PutArtifactState,
} from "@pi-pocket/shared";
import type { SessionsService } from "../services/sessions.ts";
import type { SlidingWindowLimiter } from "../services/rate-limit.ts";

const STATE_RATE_LIMIT = 20;
const STATE_WINDOW_MS = 10_000;
const MAX_STATE_BYTES = 64 * 1024;

interface ArtifactRow {
    id: string;
    session_id: string;
    name: string;
    mime: string;
    current_version: number;
    created_at: number;
    updated_at: number;
}

interface VersionRow {
    artifact_id: string;
    version: number;
    content: Uint8Array;
    sha256: string;
    created_at: number;
}

interface StateRow {
    artifact_id: string;
    user_id: string;
    schema_key: string | null;
    value_json: string;
    updated_at: number;
}

export interface ArtifactsServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly limiter: SlidingWindowLimiter;
    readonly now?: () => number;
    readonly stateRateLimit?: number;
    readonly stateWindowMs?: number;
}

function rowToArtifact(row: ArtifactRow): Artifact {
    return {
        id: row.id,
        sessionId: row.session_id,
        name: row.name,
        mime: row.mime,
        currentVersion: row.current_version,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}

function rowToVersion(row: VersionRow): ArtifactVersion {
    return {
        artifactId: row.artifact_id,
        version: row.version,
        sha256: row.sha256,
        size: row.content.byteLength,
        createdAt: row.created_at,
    };
}

function toBytes(content: string | number[]): Uint8Array {
    return typeof content === "string"
        ? new TextEncoder().encode(content)
        : Uint8Array.from(content);
}

function versionRowWithSize(row: VersionRow): ArtifactVersion & { content: Uint8Array } {
    return {
        ...rowToVersion(row),
        content: row.content,
    };
}

export interface ArtifactDownload {
    readonly artifact: Artifact;
    readonly version: number;
    readonly mime: string;
    readonly filename: string;
    readonly content: Uint8Array;
    readonly sha256: string;
}

/** Versioned stored artifacts plus per-user artifact state. */
export class ArtifactsService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #limiter: SlidingWindowLimiter;
    readonly #now: () => number;
    readonly #stateRateLimit: number;
    readonly #stateWindowMs: number;

    constructor(options: ArtifactsServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#limiter = options.limiter;
        this.#now = options.now ?? Date.now;
        this.#stateRateLimit = options.stateRateLimit ?? STATE_RATE_LIMIT;
        this.#stateWindowMs = options.stateWindowMs ?? STATE_WINDOW_MS;
    }

    create(input: CreateArtifact & { sessionId: string }): Artifact;
    create(sessionId: string, input: CreateArtifact): Artifact;
    create(
        first: (CreateArtifact & { sessionId: string }) | string,
        second?: CreateArtifact,
    ): Artifact {
        const raw =
            typeof first === "string"
                ? { ...(second ?? ({} as CreateArtifact)), sessionId: first }
                : first;
        const parsed = CreateArtifactSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid artifact request",
            );
        }

        const session = this.#sessions.get(raw.sessionId);
        const bytes = toBytes(parsed.data.content);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const id = randomUUID();
        const now = this.#now();
        const mime = parsed.data.mime ?? defaultMime(parsed.data.name);

        this.#db.exec("SAVEPOINT pocket_host_tx;");

        try {
            this.#db
                .prepare(
                    `INSERT INTO artifacts
                        (id, session_id, name, mime, current_version, created_at, updated_at)
                     VALUES (?, ?, ?, ?, 1, ?, ?)`,
                )
                .run(id, session.id, parsed.data.name, mime, now, now);
            this.#db
                .prepare(
                    `INSERT INTO artifact_versions
                        (artifact_id, version, content, sha256, created_at)
                     VALUES (?, 1, ?, ?, ?)`,
                )
                .run(id, bytes, sha256, now);
            this.#db.exec("RELEASE pocket_host_tx;");
        } catch (error) {
            this.#db.exec("ROLLBACK TO pocket_host_tx; RELEASE pocket_host_tx;");

            throw error;
        }

        return this.get(id);
    }

    add(sessionId: string, input: CreateArtifact): Artifact {
        return this.create(sessionId, input);
    }

    list(sessionId?: string): Artifact[] {
        if (sessionId !== undefined) {
            this.#sessions.get(sessionId);
        }

        const rows = (sessionId === undefined
            ? this.#db.prepare("SELECT * FROM artifacts ORDER BY updated_at DESC, id DESC").all()
            : this.#db
                  .prepare(
                      "SELECT * FROM artifacts WHERE session_id = ? ORDER BY updated_at DESC, id DESC",
                  )
                  .all(sessionId)) as unknown as ArtifactRow[];

        return rows.map(rowToArtifact);
    }

    get(id: string): Artifact {
        return rowToArtifact(this.#getRow(id));
    }

    versions(id: string): ArtifactVersion[] {
        this.#getRow(id);
        const rows = this.#db
            .prepare(
                "SELECT artifact_id, version, content, sha256, created_at FROM artifact_versions WHERE artifact_id = ? ORDER BY version ASC",
            )
            .all(id) as unknown as VersionRow[];

        return rows.map((row) => rowToVersion(row));
    }

    getVersion(id: string, version?: number): ArtifactVersion & { content: Uint8Array } {
        const artifact = this.#getRow(id);
        const wanted = version ?? artifact.current_version;
        const row = this.#db
            .prepare(
                "SELECT artifact_id, version, content, sha256, created_at FROM artifact_versions WHERE artifact_id = ? AND version = ?",
            )
            .get(id, wanted) as unknown as VersionRow | undefined;

        if (row === undefined) {
            throw new AppError("not_found", `Artifact version ${wanted} not found`);
        }

        return versionRowWithSize({
            ...row,
            content: row.content instanceof Uint8Array ? row.content : new Uint8Array(row.content),
        });
    }

    addVersion(id: string, input: CreateArtifactVersion): Artifact {
        const current = this.#getRow(id);
        const parsed = CreateArtifactVersionSchema.safeParse(input);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid artifact version",
            );
        }

        const bytes = toBytes(parsed.data.content);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const nextVersion = current.current_version + 1;
        const now = this.#now();

        this.#db.exec("SAVEPOINT pocket_host_tx;");

        try {
            this.#db
                .prepare(
                    `INSERT INTO artifact_versions
                        (artifact_id, version, content, sha256, created_at)
                     VALUES (?, ?, ?, ?, ?)`,
                )
                .run(id, nextVersion, bytes, sha256, now);
            this.#db
                .prepare(
                    "UPDATE artifacts SET current_version = ?, mime = ?, updated_at = ? WHERE id = ?",
                )
                .run(nextVersion, parsed.data.mime ?? current.mime, now, id);
            this.#db.exec("RELEASE pocket_host_tx;");
        } catch (error) {
            this.#db.exec("ROLLBACK TO pocket_host_tx; RELEASE pocket_host_tx;");

            throw error;
        }

        return this.get(id);
    }

    update(id: string, input: CreateArtifactVersion): Artifact {
        return this.addVersion(id, input);
    }

    download(id: string, version?: number): ArtifactDownload {
        const artifact = this.get(id);
        const found = this.getVersion(id, version);

        return {
            artifact,
            version: found.version,
            mime: artifact.mime,
            filename: artifact.name,
            content: found.content,
            sha256: found.sha256,
        };
    }

    remove(id: string): void {
        this.#getRow(id);
        this.#db.exec("SAVEPOINT pocket_host_tx;");

        try {
            this.#db.prepare("DELETE FROM artifact_state WHERE artifact_id = ?").run(id);
            this.#db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
            this.#db.exec("RELEASE pocket_host_tx;");
        } catch (error) {
            this.#db.exec("ROLLBACK TO pocket_host_tx; RELEASE pocket_host_tx;");

            throw error;
        }
    }

    delete(id: string): void {
        this.remove(id);
    }

    getState(artifactId: string, userId: string): ArtifactState | null {
        this.#getRow(artifactId);
        const row = this.#db
            .prepare("SELECT * FROM artifact_state WHERE artifact_id = ? AND user_id = ?")
            .get(artifactId, userId) as StateRow | undefined;

        if (row === undefined) {
            return null;
        }

        return {
            artifactId: row.artifact_id,
            userId: row.user_id,
            schemaKey: row.schema_key,
            value: JSON.parse(row.value_json),
            updatedAt: row.updated_at,
        };
    }

    putState(artifactId: string, userId: string, input: PutArtifactState): ArtifactState;
    putState(artifactId: string, input: PutArtifactState & { userId: string }): ArtifactState;
    putState(
        artifactId: string,
        userIdOrInput: string | (PutArtifactState & { userId: string }),
        maybeInput?: PutArtifactState,
    ): ArtifactState {
        const raw =
            typeof userIdOrInput === "string"
                ? { ...(maybeInput ?? ({} as PutArtifactState)), userId: userIdOrInput }
                : userIdOrInput;
        const parsed = PutArtifactStateSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid artifact state",
            );
        }

        const userId = parsed.data.userId ?? "local";
        const artifact = this.get(artifactId);
        const schemaKey = parsed.data.schemaKey ?? null;

        if (
            !this.#limiter.allow(
                `artifact-state:${userId}:${artifact.id}`,
                this.#stateRateLimit,
                this.#stateWindowMs,
            )
        ) {
            throw new AppError("rate_limited", "Too many artifact state updates: wait a moment");
        }

        let encoded: string;

        try {
            encoded = JSON.stringify(parsed.data.value ?? null);
        } catch {
            throw new AppError("invalid", "Artifact state value must be JSON");
        }

        if (
            encoded === undefined ||
            new TextEncoder().encode(encoded).byteLength > MAX_STATE_BYTES
        ) {
            throw new AppError("too_large", "Artifact state is too large");
        }

        const now = this.#now();

        this.#db
            .prepare(
                `INSERT INTO artifact_state
                    (artifact_id, user_id, schema_key, value_json, updated_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(artifact_id, user_id) DO UPDATE SET
                    schema_key = excluded.schema_key,
                    value_json = excluded.value_json,
                    updated_at = excluded.updated_at`,
            )
            .run(artifact.id, userId, schemaKey, encoded, now);

        return this.getState(artifact.id, userId)!;
    }

    setState(artifactId: string, userId: string, input: PutArtifactState): ArtifactState {
        return this.putState(artifactId, userId, input);
    }

    #findRow(id: string): ArtifactRow | undefined {
        return this.#db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as
            ArtifactRow | undefined;
    }

    #getRow(id: string): ArtifactRow {
        const row = this.#findRow(id);

        if (row === undefined) {
            throw new AppError("not_found", `Artifact ${id} not found`);
        }

        return row;
    }
}

function defaultMime(name: string): string {
    const lower = name.toLowerCase();

    if (lower.endsWith(".html") || lower.endsWith(".htm")) {
        return "text/html; charset=utf-8";
    }

    if (lower.endsWith(".svg")) {
        return "image/svg+xml";
    }

    if (lower.endsWith(".md")) {
        return "text/markdown; charset=utf-8";
    }

    return "text/plain; charset=utf-8";
}
