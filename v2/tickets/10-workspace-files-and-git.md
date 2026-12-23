# Ticket 10: Workspace Files, Git Diff & Worktrees

- **ID**: `10`
- **Stage**: Stage 4 · Workspace & Tools
- **Status**: `todo`
- **Depends on**: `04`, `06`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Provide safe local workspace browsing (with symlink/no-follow protection), file viewing, git status/diff/revert, branch switching, and managed git worktree creation & automatic cleanup.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `worktrees(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, repo_root TEXT NOT NULL, worktree_path TEXT NOT NULL, branch TEXT NOT NULL, created_at INTEGER NOT NULL, removed_at INTEGER)`.
    - `folder_favorites(user_id TEXT NOT NULL, path TEXT NOT NULL, label TEXT, created_at INTEGER NOT NULL, PRIMARY KEY(user_id, path))`.
2. **Server (`v2/apps/server/src/workspace/`)**:
    - `no-follow.ts`: salvage symlink-safe file opening/checking so path traversal and symlink escapes are blocked.
    - `git.ts`: clean typed git runner (`core.fsmonitor=false`, `GIT_LITERAL_PATHSPECS=1`, `LC_ALL=C`, safe read-only flags for untrusted metadata).
    - `files.ts`: directory tree listing (with bounded cache & ignore rules), file read/preview (text size cap + binary/image detection), download stream.
    - `worktrees.ts`: create/list/remove git worktrees per session, plus a Durable cleanup task replacing `worktree-auto-cleanup.json`.
3. **Routes**: `GET /api/fs`, `POST /api/fs`, `GET /api/sessions/:id/files`, `GET /api/sessions/:id/file`, `GET /api/sessions/:id/changes`, `GET /api/sessions/:id/changes/diff`, `POST /api/sessions/:id/changes/revert`, `GET /api/sessions/:id/branches`, `POST /api/sessions/:id/branch`, `POST /api/sessions/:id/worktree`.
4. **Web (`v2/apps/web/src/components/workspace/`)**:
    - Right-side Workspace panel with tabs (Files, Changes/Diff, Worktree), branch picker popover, folder picker dialog with favorites.

## V1 Reference / Salvageable Core

- Salvage logic: `../src/server/infra/no-follow.ts`, `../src/server/workspace/git.ts`, `../src/server/workspace/worktrees/index.ts` (safety checks).
- Leave behind: `worktree-auto-cleanup.json`, global mutable `repoGates`/`sourceSnapshots` Maps, `reveal.ts` quirks unless needed.

## Non-Goals / Guardrails

- Remote SSH/workspace providers are out of scope for v2 core (keep interface extensible only if trivial).

## Acceptance Criteria & Verification

- Symlink pointing outside the session `cwd` is rejected with `403`/`404` in unit tests.
- Diff/revert, branch switch, and worktree create/remove tests pass against temp git repos.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
