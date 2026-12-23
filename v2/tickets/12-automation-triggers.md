# Ticket 12: Schedules, Webhooks & Unified Watches

- **ID**: `12`
- **Stage**: Stage 4 · Workspace & Tools
- **Status**: `todo`
- **Depends on**: `03`, `07`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Implement recurring/one-shot Schedules, HMAC-verified Webhooks, and a single unified GitHub `WatchService` (replacing v1's split `watches.ts` + `repo-watches.ts`), all delivering exclusively through `InboxService`.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `schedules(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, user_id TEXT NOT NULL, cron_or_at TEXT NOT NULL, prompt TEXT NOT NULL, paused INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER, task_id TEXT, created_at INTEGER NOT NULL)`
    - `webhooks(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, user_id TEXT NOT NULL, name TEXT NOT NULL, secret_hash TEXT NOT NULL, instructions TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`
    - `watches(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, user_id TEXT NOT NULL, kind TEXT NOT NULL, repo TEXT NOT NULL, target_json TEXT NOT NULL, instructions TEXT NOT NULL, state_json TEXT NOT NULL, task_id TEXT, created_at INTEGER NOT NULL)`
2. **Server (`v2/apps/server/src/automation/`)**:
    - `schedules.ts`: schedule/update/pause/cancel backed by Durable Runner; if previous trigger is still queued, skip & increment counter cleanly. Pre-schedule compaction invokes `CompactionService.run(..., { mode: "pre_schedule" })`.
    - `hooks.ts`: public `POST /hooks/:id/:token` endpoint with constant-time secret verification, body cap, and delivery via `InboxService` (`trust: "external"`, tag `"webhook-payload"`).
    - `github.ts` + `watches.ts`: salvage `../src/server/workspace/github.ts` (`parseRepo`, `parsePr`, `BRANCH`, `fromWriter`, `mentionsPi`, `GhViewers`) and build **one** `WatchService` Durable polling skeleton supporting both `kind: "pr"` (CI checks, logs, review comments) and `kind: "repo"` (issues, PRs, CI, releases, mentions), delivering via `InboxService` (`"ci-log"` / `"github-event"`).
3. **Web (`v2/apps/web/src/components/automation/`)**:
    - Unified Triggers dialog (tabs: Schedules, Webhooks, Watches) with pause/remove/rotate-secret controls.

## V1 Reference / Salvageable Core

- Salvage logic: `../src/server/workspace/github.ts`, `../src/server/execution/when.ts`.
- Leave behind: duplicate 1,156 + 863 line `watches.ts` / `repo-watches.ts` FSMs, manual per-module rate limiting and `defang` copies.

## Non-Goals / Guardrails

- All tests must inject a fake `Gh` runner — zero real GitHub network calls in CI.

## Acceptance Criteria & Verification

- Schedule survives restart and fires once at its scheduled time.
- Invalid webhook token returns `401`/`404`; valid payload arrives fenced inside `<webhook-payload>`.
- Both PR watch and Repo watch run on the single `WatchService` task handler and respect `InboxService` rate limits.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
