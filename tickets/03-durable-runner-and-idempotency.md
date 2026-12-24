# Ticket 03: SQLite Durable Task Runner & Idempotency

- **ID**: `03`
- **Stage**: Stage 1 · Foundation
- **Status**: `done`
- **Depends on**: `01`
- **Estimated scope**: `apps/server`

## Goal

Implement a single, minimal SQLite-backed Durable Task Runner (built directly on `durable_tasks`) and a unified `IdempotencyStore` (built directly on `idempotency_keys`) so all long-running work, timers, retries, and deduplication survive process restarts cleanly.

## Scope & Concrete Deliverables

1. **Idempotency (`v2/apps/server/src/services/idempotency.ts`)**:
    - Single `IdempotencyStore` operating on `idempotency_keys(scope, key, result_json, created_at, expires_at)`.
    - `runOnce<T>(scope, key, ttlMs, fn)` + `lookup<T>(scope, key)` + `prune(now)`.
    - Replaces v1's 10 separate receipt docs (`LinkedSessionCallsDoc`, `BackgroundCallDoc`, `CommandRequestsDoc`, `ShellRequestsDoc`, etc.) with one scoped table.
2. **Durable Runner (`v2/apps/server/src/durable/runner.ts`)**:
    - Task registry: `registerTask({ kind, phases, onAbort, describe })` where `describe` powers Ticket 09's declarative Running Board!
    - Persistent states: `"queued" | "running" | "sleeping" | "completed" | "failed" | "aborted"`.
    - Runtime context passed to phase handlers: `checkpoint` (read/write JSON atomically), `sleepUntil(timestamp, nextPhase)`, `transition(nextPhase, patch)`, `complete(result)`, `fail(error)`, `signal: AbortSignal`.
    - Single wake scheduler timer reading `MIN(wake_at) FROM durable_tasks WHERE status = 'sleeping'`.
    - `start()` recovery scan: resumes orphaned `"running"` tasks from their last committed checkpoint and arms the next sleep timer.
    - `abort(taskId)`: aborts live `AbortController`, invokes `onAbort`, persists `"aborted"`.
    - Graceful `stop()`: aborts in-flight controllers without marking tasks terminal so restart resumes them.
3. **Tests (`v2/apps/server/test/durable.test.ts`)**:
    - Multi-phase task persists checkpoint, sleeps, survives close + reopen on a temp `pocket.db`, and completes exactly once.
    - Orphaned `"running"` task recovers on reopen.
    - Abort invokes `onAbort` and prevents further phases.
    - `IdempotencyStore` replays cached results across reopen and prunes expired keys.

## V1 Reference / Salvageable Core

- Reference: mental model from `@earendil-works/pi-durable` and `../src/server/execution/running.ts` (declarative `describe` contract).
- Leave behind: Pi Durable doc-family schema pinning constraints, `deltasSinceBase >= 64` rebase boilerplate, prefix-sharing receipt docs.

## Non-Goals / Guardrails

- Do not register domain tasks yet (just the engine + unit/restart tests).
- Keep the runner under ~300 lines of clean TypeScript.

## Acceptance Criteria & Verification

- Crash/reopen tests prove checkpoint durability, sleep wake recovery, and idempotent replay.
- `describe(task)` hook returns normalized board metadata without the runner importing any feature module.
- Verify: `cd v2 && pnpm check && pnpm lint && pnpm build && pnpm test`.

## Delivery Note

Delivered `IdempotencyStore` (`runOnce`/`lookup`/`prune` with in-flight dedupe), `DurableRunner` with six persistent states, phase context (`checkpoint`, `sleepUntil`, `transition`, `complete`, `fail`, `signal`), single wake timer, recovery scan for queued/running tasks, abort/stop semantics, and normalized `describe` board metadata. Migration 2 adds `phase`, `result_json`, and `error` columns to `durable_tasks`. Runner logic lives in `runner.ts`, with exported types and row helpers in `model.ts`.
