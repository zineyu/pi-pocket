# Ticket 08: Unified Compaction & Total Recall

- **ID**: `08`
- **Stage**: Stage 3 · Safety & Orchestration
- **Status**: `todo`
- **Depends on**: `04`, `07`
- **Estimated scope**: `packages/shared`, `apps/server`

## Goal

Build one `CompactionService` handling manual, automatic, pre-schedule, and assistant-mode compaction through a single entry point, and port v1's citation-verified Total Recall search/read tools using FTS5 in `pocket.db`.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `compactions(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, through_message_id INTEGER NOT NULL, summary_text TEXT NOT NULL, usage_json TEXT, created_at INTEGER NOT NULL)`
    - FTS5 virtual table `messages_fts` synced via triggers for O(log N) full-text search across compacted history (replacing v1's custom deep-scan index!).
2. **Server (`v2/apps/server/src/context/compaction.ts`)**:
    - Single `CompactionService.run(sessionId, { mode: "manual" | "auto" | "pre_schedule" | "strict_external_stripped", instructions? })`.
    - Uses `@pi-pocket/shared`'s single `KNOWN_FENCED_TAGS_PATTERN` to bound or strip untrusted external blocks consistently across all modes (no drift between standard and assistant compaction!).
    - Uses the Durable Runner for retryable transient LLM errors and records usage once on `messages`/`compactions`.
    - Never mutates session settings temporarily (eliminates v1's `schedules.ts` `AgentDoc.compaction` overwrite hack).
3. **Server (`v2/apps/server/src/context/recall.ts`)**:
    - Agent tools `transcript_search` and `transcript_read` backed by `messages_fts` + range reads by `message_id`, wrapping returned snippets in `wrapFencedBlock` archival envelopes with secret redaction and per-turn character budget enforcement.
4. **Tests (`v2/apps/server/test/compaction-and-recall.test.ts`)**:
    - Multi-compaction keeps protected tail, preserves exact paths/errors, and never leaks closing `</summary>` tags.
    - `strict_external_stripped` strips ALL `KNOWN_FENCED_TAGS` (not just 3).
    - `transcript_search` finds messages from before multiple compactions in O(log N) and respects per-turn char budget.

## V1 Reference / Salvageable Core

- Salvage logic: `../src/server/conversation/compaction-evidence.ts`, `../src/server/conversation/session-compact-serialize.ts`, `../src/server/conversation/transcript-recall-core.ts`.
- Leave behind: 4 separate compaction code paths, 3 drifted fence tag lists, custom manual JSON recall chunk docs.

## Non-Goals / Guardrails

- No vector embeddings / external search engines — SQLite FTS5 covers recall cleanly with zero extra deps.

## Acceptance Criteria & Verification

- Only one `CompactionService` and one `KNOWN_FENCED_TAGS` list exist in `v2/`.
- `transcript_search` and `transcript_read` pass budget, redaction, and cross-compaction accuracy tests.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
