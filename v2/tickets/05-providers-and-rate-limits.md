# Ticket 05: Providers, Auth Flows & Rate-Limit Gate

- **ID**: `05`
- **Stage**: Stage 2 · Core Agent
- **Status**: `todo`
- **Depends on**: `04`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Add full model provider management (API keys, OAuth flows, custom OpenAI-compatible providers, model catalog refresh) and port v1's battle-tested rate-limit header parser and shared gate backed by SQLite.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - `provider_limits(gate_key TEXT PRIMARY KEY, kind TEXT NOT NULL, until_ms INTEGER NOT NULL, tries INTEGER NOT NULL, reason TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    - `provider_usage(provider TEXT PRIMARY KEY, windows_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`
    - `custom_providers(id TEXT PRIMARY KEY, config_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`
2. **Server (`v2/apps/server/src/models/`)**:
    - `limits.ts`: salvage pure header parsing (`anthropic-ratelimit-unified-*`, `x-codex-*`, `x-ratelimit-*`, `retry-after*`, `moment`, `durationMs`) and unified usage window parsing into one clean module (no duplicate `limits.ts` vs `usage.ts` parsers!).
    - `limit-gate.ts`: shared per-account/per-model wait gate persisted in `provider_limits` table with single-canary probing, `limitWaitHours` setting support, and `releaseAll()`.
    - `providers.ts`: wrap `@earendil-works/pi-coding-agent` `ModelRuntime` for listing available models, API key / OAuth login flow state machine, logout, custom provider discovery/CRUD, and on-demand subscription usage refresh with cooldown.
3. **Routes**: `GET /api/providers`, `POST /api/providers/:id/login`, `POST /api/providers/:id/logout`, `POST /api/auth/flows/:flowId/:action`, `GET/POST/PUT/DELETE /api/custom-providers`, `GET /api/usage`, `POST /api/usage/refresh`.
4. **Web (`v2/apps/web/src/components/settings/`)**:
    - Providers & Usage dialog tabs (Kobalte `Tabs` + `Dialog`), model picker popover (`@kobalte/core/popover` or `combobox`) showing provider/model/thinking level.

## V1 Reference / Salvageable Core

- Salvage directly: `../src/server/limits/limits.ts` (header classification & `durationMs`/`moment`), `../src/server/limits/usage.ts` (window builders & OAuth usage endpoints), `../src/server/limits/limit-gate-policy.ts`.
- Leave behind: `provider-usage.json`, `provider-limits.json`, `custom-providers.json` standalone JSON files.

## Non-Goals / Guardrails

- Keep `limit-gate` wait behavior tested strictly with fake timers/injected clocks.

## Acceptance Criteria & Verification

- Unit tests cover all 4 header families (Anthropic unified, Codex, counted OpenAI/Anthropic, plain OpenRouter) and `Retry-After`.
- Two concurrent requests hitting a closed gate wait and send a single canary probe; reopening persists across DB reopen.
- Provider login/custom-provider CRUD/usage endpoints are fully typed via Hono RPC.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
