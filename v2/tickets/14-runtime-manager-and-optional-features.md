# Ticket 14: RuntimeManager, Memory & PiP Mode

- **ID**: `14`
- **Stage**: Stage 5 · Optional & Cutover
- **Status**: `todo`
- **Depends on**: `05`, `07`, `08`, `11`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Build one unified `RuntimeManager` to handle all optional on-demand local runtimes/models, then implement Memory lessons and the optional PiP assistant mode as clean static feature modules gated by SQLite feature flags.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `runtime_installs(id TEXT PRIMARY KEY, version TEXT, state TEXT NOT NULL, detail TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    - `memories(id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_key TEXT, text TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`
2. **Server**:
    - `runtime/manager.ts`: single `RuntimeManager` unifying HTTPS-redirect-safe download, pinned manifest SHA-256 verification, symlink-checked atomic directory swap, progress reporting over WS, idle-timeout child unloading, and serialized swap locking.
    - Plug in optional adapters cleanly on top of `RuntimeManager`:
        - `voice` (Hush STT + Pippen TTS, salvaging `normalizeSpeechText`)
        - `local-classifier` (Pulse Nano ONNX)
        - `guard` (Lancet Guard tool-safety check hook)
        - `sandbox` (Gondolin isolated runner, optional)
    - `features/memory.ts`: project/global/session lesson CRUD, approval queue, invisible-char stripping, injection into prompt context.
    - `features/pip.ts`: dedicated assistant session per user orchestrating sessions/watches/schedules via `InboxService` + `CompactionService.run(..., { mode: "strict_external_stripped" })`.
3. **Web**:
    - `MemorySheet.tsx` (approved & pending queue tabs), `RuntimesPanel.tsx` (install/update/remove progress cards), and lightweight `PipDrawer.tsx` + optional voice record/speak buttons.

## V1 Reference / Salvageable Core

- Salvage logic: `../src/server/infra/{model-bundle,staged-swap,onnx-runtime}.ts`, `../src/server/extensions/pippen-voice.ts` (`normalizeSpeechText`), `../src/server/assistant/memory.ts` (sanitization rules).
- Leave behind: 4 separate download/install/swap/progress state machines across `local-model.ts`, `local-classifier/index.ts`, `lancet.ts`, and `gondolin/manager.ts`.

## Non-Goals / Guardrails

- Core `v2` install must remain pure JS/TS with zero native ML binaries downloaded at `npm install` time.

## Acceptance Criteria & Verification

- `RuntimeManager` tests cover pinned SHA-256 mismatch, HTTPS downgrade refusal, symlink rejection, rollback on failed swap, and idle unload.
- Memory rejects invisible control chars and scopes lessons accurately across projects/sessions.
- PiP compaction strips all `KNOWN_FENCED_TAGS`.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
