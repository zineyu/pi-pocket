# Ticket 04: Sessions, Pi Agent Loop & Turn Queue

- **ID**: `04`
- **Stage**: Stage 2 · Core Agent
- **Status**: `done`
- **Depends on**: `02`, `03`
- **Estimated scope**: `packages/shared`, `apps/server`

## Goal

Connect `@earendil-works/pi-ai` and the self-hosted Pi Pocket model runtime/agent loop to `pocket.db` and the Durable Runner so users can send prompts, queue follow-ups, stream assistant/tool deltas over WebSocket, stop/interrupt runs, and fork or resend from any message.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, role TEXT NOT NULL, content_json TEXT NOT NULL, parent_id INTEGER, usage_json TEXT, created_at INTEGER NOT NULL)`
    - `session_queue(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, request_id TEXT NOT NULL, text TEXT NOT NULL, mode TEXT NOT NULL, attachments_json TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(session_id, request_id))`
    - `attachments(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, storage_path TEXT NOT NULL, created_at INTEGER NOT NULL)`
    - Add `model_spec`, `thinking_level`, `system_instructions`, `forked_from_session_id` columns on `sessions`.
2. **Shared protocol**:
    - Message/entry block schemas (text, thinking, tool call, tool result, image).
    - WS events: `message.appended`, `run.started`, `run.delta`, `run.finished`, `queue.updated`.
    - API routes: `GET /api/sessions/:id/messages`, `POST /api/sessions/:id/submit`, `POST /api/sessions/:id/stop`, `POST /api/sessions/:id/interrupt`, `DELETE /api/sessions/:id/queue/:queueId`, `POST /api/sessions/:id/fork`, `POST /api/sessions/:id/attachments`.
3. **Server (`v2/apps/server/src/agent/`)**:
    - `runner.ts`: registers `"agent.turn"` task on the Durable Runner; uses `IdempotencyStore` for `requestId` dedupe; streams assistant text/thinking/tool deltas via WS (coalesced ~30–50ms) and commits final messages + token usage to SQLite.
    - `queue.ts`: FIFO queue supporting `steer` / `followUp` / `interrupt` (stops active run, waits for settlement, starts interrupt prompt).
    - `attachments.ts`: streaming upload with size cap (50 MB), SHA-256, safe filename sanitization, and model image resizing/HEIC handling.

## V1 Reference / Salvageable Core

- Reference: `../src/server/conversation/commands/`, `../src/server/agent/prompts.ts`, `../src/server/agent/images.ts`, `../src/server/uploads/`.
- Leave behind: `AppState`'s 53 mutable fields, `room.ts` snapshot projection layers, dual SSE/long-poll delta encodings.

## Non-Goals / Guardrails

- Provider OAuth login UI & rate-limit gate belong to Ticket 05 (support env/API-key mock provider for tests here).
- Compaction & Total Recall belong to Ticket 08.

## Acceptance Criteria & Verification

- Submitting a prompt streams deltas over WS, persists complete messages in `pocket.db`, and deduplicates repeated `requestId`.
- Stop/Interrupt cancels an active run and drains the next queued message cleanly.
- Fork creates an independent child session copying history up to the selected message ID.
- Verify: `cd v2 && pnpm check && pnpm lint && pnpm build && pnpm test`.

## Delivery Note

Delivered migration 3, shared message/run/queue/attachment schemas, `MessageStore` with independent session fork, streaming `AttachmentService` (50 MB cap, SHA-256, sanitized names, HEIC conversion, image resize), `AgentTurnRunner` on `agent.turn` using the self-hosted SQLite-backed model runtime and agent loop, coalesced WS deltas and idempotent request/message persistence, and `TurnQueue` with steer/followUp FIFO queuing, stop draining, interrupt precedence, and per-session withdrawal. Tests cover streaming/persistence/dedupe, stop, interrupt, fork, tool call/results, and attachments.
