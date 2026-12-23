# Ticket 15: CLI Launcher, E2E Suite & V1 Cutover

- **ID**: `15`
- **Stage**: Stage 5 · Optional & Cutover
- **Status**: `todo`
- **Depends on**: `01`–`14`
- **Estimated scope**: `v2/`, root repo cleanup

## Goal

Package Pi Pocket v2 as a single-command self-hosted CLI with a clean launcher, verify the entire stack with Playwright E2E smoke tests, and execute the final cutover removing legacy v1 code.

## Scope & Concrete Deliverables

1. **CLI Launcher (`v2/apps/server/src/cli.ts` + `v2/package.json` `bin`)**:
    - Flags: `--port`, `--host`, `--data-dir`, `--open`.
    - Prints URL + initial one-time owner sign-in link on first boot.
    - Clean supervisor restart signal (`POST /api/system/restart` -> exit code `75`, launcher restarts cleanly).
    - Graceful `SIGINT`/`SIGTERM` shutdown flushing SQLite WAL checkpoint.
2. **Production build verification**:
    - Single `npm run build` outputs compiled `packages/shared/dist`, `apps/server/dist`, and `apps/web/dist`.
    - Server serves `apps/web/dist` with proper MIME types, `Cache-Control` (immutable hashed assets, `no-store` `index.html`), and SPA fallback.
3. **Playwright E2E suite (`v2/e2e/smoke.spec.ts`)**:
    - First-boot owner sign-in link exchange.
    - Create session -> submit prompt against mock provider -> watch streamed tokens -> reload page -> confirm persisted history & WS `seq` sync.
    - Toggle Pocket <-> Lantern theme and confirm reload persistence.
    - Open Settings, Running Board, Workspace Files, and ConfirmDialog Escape handling on both mobile (`390x844`) and desktop (`1280x800`) viewports.
4. **Cutover checklist (run only after E2E is green and user confirms)**:
    - Measure final LOC delta vs v1 (`src/`, `web/`, `test/`).
    - Promote `v2/` contents to repo root (or switch root `package.json` `bin`/`scripts`).
    - Delete legacy `src/`, `web/`, `scripts/check-boundaries.mjs` rules for old folders, and obsolete v1 tests.
    - Update root `README.md` and `AGENTS.md` to reflect the v2 architecture.

## V1 Reference / Salvageable Core

- Reference: `../src/launcher/main.ts` (CLI UX, restart exit code convention).
- Leave behind: `v1` compatibility migration scripts, `extension-host`, `htm`, `web/style.css`, `TODO.md` v1 items.

## Non-Goals / Guardrails

- Do NOT delete v1 files until the user explicitly approves the final cutover step.

## Acceptance Criteria & Verification

- Built `v2` server starts from a fresh empty `--data-dir` with zero external services.
- All `cd v2 && npm run check && npm run lint && npm run build && npm test` plus Playwright E2E smoke tests pass.
- Clean `jj log` with updated `v2/tickets/README.md` showing `01`–`15` complete.
