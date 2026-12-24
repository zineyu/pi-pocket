export interface Migration {
    version: number;
    name: string;
    sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
    {
        version: 1,
        name: "initial-core-tables",
        sql: `
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                cwd TEXT NOT NULL,
                archived INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS idempotency_keys (
                scope TEXT NOT NULL,
                key TEXT NOT NULL,
                result_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                PRIMARY KEY (scope, key)
            );

            CREATE TABLE IF NOT EXISTS durable_tasks (
                id TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                status TEXT NOT NULL,
                input_json TEXT NOT NULL,
                checkpoint_json TEXT NOT NULL,
                wake_at INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_updated_at
                ON sessions (updated_at DESC);

            CREATE INDEX IF NOT EXISTS idx_durable_tasks_wake
                ON durable_tasks (status, wake_at);

            CREATE INDEX IF NOT EXISTS idx_idempotency_expires_at
                ON idempotency_keys (expires_at);
        `,
    },
    {
        version: 2,
        name: "durable-task-state-columns",
        sql: `
            ALTER TABLE durable_tasks ADD COLUMN phase TEXT;
            ALTER TABLE durable_tasks ADD COLUMN result_json TEXT;
            ALTER TABLE durable_tasks ADD COLUMN error TEXT;
        `,
    },
    {
        version: 3,
        name: "sessions-agent-tables",
        sql: `
            ALTER TABLE sessions ADD COLUMN model_spec TEXT;
            ALTER TABLE sessions ADD COLUMN thinking_level TEXT;
            ALTER TABLE sessions ADD COLUMN system_instructions TEXT;
            ALTER TABLE sessions ADD COLUMN forked_from_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;

            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                role TEXT NOT NULL,
                content_json TEXT NOT NULL,
                parent_id INTEGER,
                usage_json TEXT,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_messages_session
                ON messages (session_id, id);

            CREATE TABLE IF NOT EXISTS session_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                request_id TEXT NOT NULL,
                text TEXT NOT NULL,
                mode TEXT NOT NULL,
                attachments_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(session_id, request_id)
            );

            CREATE INDEX IF NOT EXISTS idx_session_queue_session
                ON session_queue (session_id, id);

            CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                mime TEXT NOT NULL,
                size INTEGER NOT NULL,
                sha256 TEXT NOT NULL,
                storage_path TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
        `,
    },
    {
        version: 4,
        name: "provider-state-tables",
        sql: `
            CREATE TABLE IF NOT EXISTS provider_limits (
                gate_key TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                until_ms INTEGER NOT NULL,
                tries INTEGER NOT NULL,
                reason TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS provider_usage (
                provider TEXT PRIMARY KEY,
                windows_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS custom_providers (
                id TEXT PRIMARY KEY,
                config_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
        `,
    },
    {
        version: 5,
        name: "session-queue-position",
        sql: `
            ALTER TABLE session_queue ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
            UPDATE session_queue SET position = id;
        `,
    },
    {
        version: 6,
        name: "rate-limit-hits",
        sql: `
            CREATE TABLE IF NOT EXISTS rate_limit_hits (
                scope_key TEXT NOT NULL,
                hit_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_scope_hit
                ON rate_limit_hits (scope_key, hit_at);
        `,
    },
    {
        version: 7,
        name: "compactions-and-messages-fts",
        sql: `
            CREATE TABLE IF NOT EXISTS compactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                through_message_id INTEGER NOT NULL,
                summary_text TEXT NOT NULL,
                usage_json TEXT,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_compactions_session
                ON compactions (session_id, id);

            CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
                content,
                session_id UNINDEXED,
                message_id UNINDEXED
            );

            CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
                INSERT INTO messages_fts(rowid, content, session_id, message_id)
                VALUES (new.id, new.content_json, new.session_id, new.id);
            END;

            CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
                DELETE FROM messages_fts WHERE rowid = old.id;
            END;

            CREATE TRIGGER IF NOT EXISTS messages_fts_update
            AFTER UPDATE OF content_json, session_id ON messages BEGIN
                DELETE FROM messages_fts WHERE rowid = old.id;
                INSERT INTO messages_fts(rowid, content, session_id, message_id)
                VALUES (new.id, new.content_json, new.session_id, new.id);
            END;

            INSERT INTO messages_fts(rowid, content, session_id, message_id)
            SELECT id, content_json, session_id, id
            FROM messages
            WHERE id NOT IN (SELECT rowid FROM messages_fts);
        `,
    },
    {
        version: 8,
        name: "subagents-teams-and-running-board",
        sql: `
            CREATE TABLE IF NOT EXISTS teams (
                id TEXT PRIMARY KEY,
                lead_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL;
            ALTER TABLE sessions ADD COLUMN role_kind TEXT NOT NULL DEFAULT 'primary';
            ALTER TABLE sessions ADD COLUMN team_id TEXT REFERENCES teams(id) ON DELETE SET NULL;
            ALTER TABLE sessions ADD COLUMN report_policy TEXT NOT NULL DEFAULT 'always';

            CREATE INDEX IF NOT EXISTS idx_sessions_parent
                ON sessions (parent_session_id);

            CREATE INDEX IF NOT EXISTS idx_sessions_team
                ON sessions (team_id);

            CREATE INDEX IF NOT EXISTS idx_teams_lead
                ON teams (lead_session_id);
        `,
    },
    {
        version: 9,
        name: "workspace-worktrees-and-favorites",
        sql: `
            CREATE TABLE IF NOT EXISTS worktrees (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                repo_root TEXT NOT NULL,
                worktree_path TEXT NOT NULL,
                branch TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                removed_at INTEGER
            );

            CREATE INDEX IF NOT EXISTS idx_worktrees_session
                ON worktrees (session_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS folder_favorites (
                user_id TEXT NOT NULL,
                path TEXT NOT NULL,
                label TEXT,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, path)
            );
        `,
    },
    {
        version: 10,
        name: "background-jobs-and-approvals",
        sql: `
            CREATE TABLE IF NOT EXISTS background_jobs (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                task_id TEXT,
                command TEXT NOT NULL,
                cwd TEXT NOT NULL,
                status TEXT NOT NULL,
                exit_code INTEGER,
                log_path TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                ended_at INTEGER
            );

            CREATE INDEX IF NOT EXISTS idx_background_jobs_session
                ON background_jobs (session_id, started_at DESC);

            CREATE TABLE IF NOT EXISTS approvals (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                tool TEXT NOT NULL,
                summary TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL,
                decided_by TEXT,
                decided_at INTEGER,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_approvals_session
                ON approvals (session_id, created_at DESC);

            CREATE INDEX IF NOT EXISTS idx_approvals_status
                ON approvals (status, created_at ASC);
        `,
    },
    {
        version: 11,
        name: "automation-schedules-webhooks-watches",
        sql: `
            CREATE TABLE IF NOT EXISTS schedules (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                user_id TEXT NOT NULL,
                cron_or_at TEXT NOT NULL,
                prompt TEXT NOT NULL,
                paused INTEGER NOT NULL DEFAULT 0,
                next_run_at INTEGER,
                task_id TEXT,
                skipped_count INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_schedules_session
                ON schedules (session_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS webhooks (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                secret_hash TEXT NOT NULL,
                instructions TEXT NOT NULL,
                enabled INTEGER NOT NULL DEFAULT 1,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_webhooks_session
                ON webhooks (session_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS watches (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                user_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                repo TEXT NOT NULL,
                target_json TEXT NOT NULL,
                instructions TEXT NOT NULL,
                state_json TEXT NOT NULL,
                task_id TEXT,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_watches_session
                ON watches (session_id, created_at DESC);
        `,
    },
    {
        version: 12,
        name: "artifacts-and-surfaces",
        sql: `
            CREATE TABLE IF NOT EXISTS artifacts (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                mime TEXT NOT NULL,
                current_version INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_artifacts_session
                ON artifacts (session_id, updated_at DESC);

            CREATE TABLE IF NOT EXISTS artifact_versions (
                artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
                version INTEGER NOT NULL,
                content BLOB NOT NULL,
                sha256 TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (artifact_id, version)
            );

            CREATE TABLE IF NOT EXISTS artifact_state (
                artifact_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                schema_key TEXT,
                value_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (artifact_id, user_id)
            );

            CREATE TABLE IF NOT EXISTS surfaces (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                message_id INTEGER,
                spec_json TEXT NOT NULL,
                data_json TEXT NOT NULL,
                status TEXT NOT NULL,
                pv INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_surfaces_session
                ON surfaces (session_id, updated_at DESC);
        `,
    },
    {
        version: 13,
        name: "runtime-installs-and-memories",
        sql: `
            CREATE TABLE IF NOT EXISTS runtime_installs (
                id TEXT PRIMARY KEY,
                version TEXT,
                state TEXT NOT NULL,
                detail TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY,
                scope TEXT NOT NULL,
                scope_key TEXT,
                text TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_memories_scope
                ON memories (scope, scope_key, status);
        `,
    },
    {
        version: 14,
        name: "owner-sign-in-link",
        sql: `
            CREATE TABLE IF NOT EXISTS owner_sign_in (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                token_hash TEXT NOT NULL,
                used_at INTEGER,
                created_at INTEGER NOT NULL
            );
        `,
    },
    {
        version: 15,
        name: "provider-credentials-and-model-catalogs",
        sql: `
            CREATE TABLE IF NOT EXISTS provider_credentials (
                provider_id TEXT PRIMARY KEY,
                credential_json TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS provider_model_catalogs (
                provider_id TEXT PRIMARY KEY,
                models_json TEXT NOT NULL,
                last_modified INTEGER,
                checked_at INTEGER,
                etag TEXT,
                updated_at INTEGER NOT NULL
            );
        `,
    },
    {
        version: 16,
        name: "pi-durable-runtime",
        sql: `
            DROP TABLE IF EXISTS durable_tasks;
            DROP TABLE IF EXISTS session_queue;
            DROP TABLE IF EXISTS pocket_task_index;

            ALTER TABLE messages ADD COLUMN entry_id INTEGER;

            CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_entry
                ON messages (session_id, entry_id) WHERE entry_id IS NOT NULL;

            CREATE TABLE IF NOT EXISTS session_conversations (
                session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
                conversation_id INTEGER NOT NULL UNIQUE,
                last_entry_id INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

        `,
    },
];
