# Ticket 01: Auth, CSRF & Settings

- **ID**: `01`
- **Stage**: Stage 1 · Foundation
- **Status**: `done`
- **Depends on**: scaffold
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Add multi-user session authentication (HTTP-only cookie + one-time sign-in links + CSRF header middleware) and full SQLite-backed owner/user settings including feature toggles, default model, and theme preference.

## Scope & Concrete Deliverables

1. **SQLite migration (`v2/apps/server/src/db/migrations.ts`)**:
    - `users(id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL)`
    - `auth_sessions(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)`
    - `sign_in_links(token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, used_at INTEGER)`
2. **Shared schemas (`v2/packages/shared/src/protocol.ts`)**:
    - `UserSchema`, `MeResponseSchema`, `CreateSignInLinkSchema`, `UpdateProfileSchema`, and expanded `SettingsSchema` (`theme`, `features`, `defaultModel`, `limitWaitHours`, `autoCompactDefaults`).
3. **Server (`v2/apps/server/src/`)**:
    - `services/auth.ts`: create initial owner on empty DB, issue/verify/revoke cookie sessions, generate & consume one-time sign-in links (`timingSafeEqual` hash comparison), enforce `owner` vs `member` roles.
    - `http/middleware.ts`: Hono auth middleware (`requireAuth`, `requireOwner`) and single CSRF middleware requiring `X-Pocket: 1` on all non-`GET`/`HEAD` API routes.
    - Routes: `POST /api/auth/exchange`, `POST /api/auth/logout`, `POST /api/auth/links` (owner), `GET /api/me`, `PATCH /api/me`, plus gate existing `/api/*` and `/ws` upgrade behind valid session cookie.
    - Add `X-Pocket: 1` header automatically in `apps/web/src/lib/api.ts`.
4. **Web (`v2/apps/web/src/`)**:
    - Login / one-time-link exchange screen when `/api/bootstrap` returns `401`.
    - Minimal Settings dialog (built on Kobalte `Dialog`) for theme (`pocket`/`lantern`), feature toggles, display name, sign-in link generation (owner), and logout.

## V1 Reference / Salvageable Core

- Reference: `../src/server/http/auth.ts`, `../src/server/app/owner-settings.ts` (semantics of owner vs member, one-time sign-in link expiry, cookie flags).
- Leave behind: `config.json` file persistence, `EXPOSED` error symbol, inconsistent per-route CSRF checks (`extension-routes.ts` vs `api.ts`).

## Non-Goals / Guardrails

- No OAuth/SSO providers for app login (keep local owner + one-time sign-in links).
- No password storage.

## Acceptance Criteria & Verification

- Unauthenticated requests to `/api/sessions`, `/api/settings`, and `/ws` fail with `401`.
- Non-GET API requests without `X-Pocket: 1` fail with `403`.
- One-time sign-in link works once, expires properly, and rejects replay with `401`/`404`.
- `settings` edits persist across server reopen on a real temp `pocket.db` file.
- Verify: `cd v2 && pnpm check && pnpm lint && pnpm build && pnpm test`.

## Delivery Note

Implemented with a user scope override: no login, accounts, roles, sign-in links, or `/api/me`. Delivered `X-Pocket: 1` CSRF enforcement on non-GET/HEAD `/api/*`, expanded `SettingsSchema` (`theme`, `features`, `defaultModel`, `limitWaitHours`, `autoCompactDefaults: { enabled, thresholdTokens }`), SQLite persistence across reopen, and a Kobalte Settings dialog for theme and feature toggles. Acceptance criteria about 401 responses, sign-in link replay, and roles do not apply under this override.
