export interface Migration {
    version: number;
    name: string;
    sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
    {
        version: 1,
        name: "initial-schema",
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
                model_spec TEXT,
                thinking_level TEXT,
                system_instructions TEXT,
                forked_from_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
                parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
                role_kind TEXT NOT NULL DEFAULT 'primary',
                team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
                report_policy TEXT NOT NULL DEFAULT 'always',
                pip_user_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_sessions_updated_at
                ON sessions (updated_at DESC);

            CREATE INDEX IF NOT EXISTS idx_sessions_parent
                ON sessions (parent_session_id);

            CREATE INDEX IF NOT EXISTS idx_sessions_team
                ON sessions (team_id);

            CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_pip_user
                ON sessions (pip_user_id) WHERE pip_user_id IS NOT NULL;

            CREATE TABLE IF NOT EXISTS teams (
                id TEXT PRIMARY KEY,
                lead_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_teams_lead
                ON teams (lead_session_id);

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

            CREATE INDEX IF NOT EXISTS idx_idempotency_expires_at
                ON idempotency_keys (expires_at);

            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
                role TEXT NOT NULL,
                content_json TEXT NOT NULL,
                parent_id INTEGER,
                usage_json TEXT,
                entry_id INTEGER,
                created_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_messages_session
                ON messages (session_id, id);

            CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_entry
                ON messages (session_id, entry_id) WHERE entry_id IS NOT NULL;

            CREATE TABLE IF NOT EXISTS session_conversations (
                session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
                conversation_id INTEGER NOT NULL UNIQUE,
                last_entry_id INTEGER NOT NULL DEFAULT 0,
                created_at INTEGER NOT NULL
            );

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

            CREATE TABLE IF NOT EXISTS rate_limit_hits (
                scope_key TEXT NOT NULL,
                hit_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_rate_limit_hits_scope_hit
                ON rate_limit_hits (scope_key, hit_at);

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
                artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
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

            CREATE TABLE IF NOT EXISTS owner_sign_in (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                token_hash TEXT NOT NULL,
                used_at INTEGER,
                created_at INTEGER NOT NULL
            );
        `,
    },
];
