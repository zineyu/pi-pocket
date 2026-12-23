# Ticket 13: Browser CDP, Surfaces & Artifacts

- **ID**: `13`
- **Stage**: Stage 4 · Workspace & Tools
- **Status**: `todo`
- **Depends on**: `02`, `06`, `11`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Bring Pi Pocket's three rich interactive outputs to v2 cleanly: headless Chromium CDP browser panel streaming JPEG frames over the Ticket 02 binary WS channel, interactive A2UI Surfaces cards, and versioned HTML/document Artifacts stored in `pocket.db`.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `artifacts(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, name TEXT NOT NULL, mime TEXT NOT NULL, current_version INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
    - `artifact_versions(artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE, version INTEGER NOT NULL, content BLOB NOT NULL, sha256 TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(artifact_id, version))`
    - `artifact_state(artifact_id TEXT NOT NULL, user_id TEXT NOT NULL, schema_key TEXT, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(artifact_id, user_id))`
    - `surfaces(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, message_id INTEGER, spec_json TEXT NOT NULL, data_json TEXT NOT NULL, status TEXT NOT NULL, pv INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
2. **Server**:
    - `browser/`: salvage `../src/server/browser/{cdp,discovery,urls,viewport,local-servers}.ts`; emit JPEG frames via `ws.broadcastBinary(CHANNEL_BROWSER_FRAME, streamId, jpeg)`; unified `AppError` (delete `BrowserError`).
    - `surfaces/`: salvage `../src/shared/surfaces-expr.js` (port to TS in `packages/shared/src/surfaces-expr.ts`) + validation/bindings; rate-limit actions via `SlidingWindowLimiter`.
    - `artifacts/`: CRUD, sandboxed download route, per-user state API rate-limited via `SlidingWindowLimiter`.
3. **Web**:
    - `BrowserPanel.tsx`: renders binary WS JPEG frames onto `<canvas>`, forwards pointer/key/nav actions over RPC, shows console logs and local server quick links.
    - `SurfaceCard.tsx`: SolidJS renderer for A2UI interactive controls with optimistic version (`pv`) conflict handling.
    - `ArtifactViewer.tsx`: sandboxed iframe preview, version switcher, and `AllArtifacts` dialog.

## V1 Reference / Salvageable Core

- Salvage logic: `../src/server/browser/*`, `../src/shared/surfaces-expr.js`, `../src/server/surfaces/{validate,bindings,patch}.ts`.
- Leave behind: `BrowserError`, HTTP long-poll JPEG frame endpoint, `ArtifactStateDoc` / `SurfacesDoc` per-conversation JSON bloat.

## Non-Goals / Guardrails

- Browser tests must mock CDP when Chromium is unavailable (keep CI headless-friendly).

## Acceptance Criteria & Verification

- `surfaces-expr` evaluator tests pass all expression/path edge cases in `packages/shared`.
- Surface actions reject stale `pv` with `409` and rate-limit floods with `429`.
- Artifact versions and per-user state round-trip through SQLite and respect `no-store` / `nosniff` headers.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
