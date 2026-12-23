# Ticket 11: Background Shell, PTY & Approvals

- **ID**: `11`
- **Stage**: Stage 4 · Workspace & Tools
- **Status**: `todo`
- **Depends on**: `03`, `06`, `07`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Add a single bounded subprocess runner for background jobs and agent shell commands, live log tailing over WebSocket, and a unified approval system backed by SQLite and Kobalte dialogs.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `background_jobs(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, task_id TEXT, command TEXT NOT NULL, cwd TEXT NOT NULL, status TEXT NOT NULL, exit_code INTEGER, log_path TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER)`
    - `approvals(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, tool TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL, decided_by TEXT, decided_at INTEGER, created_at INTEGER NOT NULL)`
2. **Server (`v2/apps/server/src/execution/`)**:
    - `run-process.ts`: salvage bounded `StreamCollector` (`head`/`tail`/`kill-on-limit`), chunk-safe `onLine`, `SIGTERM -> SIGKILL` escalation, `stdin` EPIPE guard.
    - `background.ts`: start/list/output/stop long-running shell commands tracked in `background_jobs` + Durable watchdog task; deliver completion reports via `InboxService` (`<background-output>`).
    - `approvals.ts`: `requestApproval(...)` pauses agent tool execution until answered via API or aborted; broadcasts `approval.created` / `approval.resolved` via WS.
3. **Routes**: `GET /api/sessions/:id/background`, `GET /api/sessions/:id/background/:jobId/output`, `POST /api/sessions/:id/background/:jobId/stop`, `POST /api/approvals/:id`.
4. **Web (`v2/apps/web/src/components/execution/`)**:
    - Background job list & live output tail sheet (Kobalte `Dialog`).
    - Unified Approval card/modal (renders inline in transcript and as a quick-action toast).

## V1 Reference / Salvageable Core

- Salvage logic: `../src/server/infra/run-process.ts`, `../src/server/execution/processes/posix.ts` & `windows.ts` process-group killing ideas.
- Leave behind: `BackgroundCallDoc`/`ShellRequestsDoc` separate receipt stores, raw `window.confirm()` fallbacks.

## Non-Goals / Guardrails

- Interactive PTY terminal UI is optional (add only if needed; bounded command/background logs are the required core).

## Acceptance Criteria & Verification

- Child ignoring `SIGTERM` is killed via `SIGKILL` after grace period without hanging tests.
- Output exceeding `maxBytes` is cleanly clipped and flagged.
- Approval decision resolves parked caller exactly once; duplicate answer returns `409`.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
