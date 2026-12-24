# Working on Pi Pocket

Pi Pocket is a greenfield implementation with **zero backward compatibility** with v1 data directories, persisted document schemas, or dynamic extensions.

- **Do not test on live data.** Tests must use `:memory:` or temporary SQLite databases, never `data/pocket.db`.
- Ask first when changing behavior: say what you will change and why, then wait for a yes, unless the person asked for exactly that change.

## Workspace Map

Uses **pnpm workspaces** (`pnpm@10.34.5`, Node `>=22.19`, built on Node 24's `node:sqlite`) and a self-contained **Nix flake** (`flake.nix`, `.envrc`):

- `packages/shared` (`@pi-pocket/shared`): Zod 4 schemas, `AppError` / HTTP status map, WS event & client message envelopes, and canonical `KNOWN_FENCED_TAGS` / `defang` / `wrapFencedBlock`.
- `apps/server` (`@pi-pocket/server`): Hono 5 + `@hono/node-server` + `@hono/zod-validator` + `ws` + `node:sqlite` (WAL). Exports `type ApiRoutes` for end-to-end RPC typing, plus the CLI launcher in `apps/server/src/cli.ts`.
- `apps/web` (`@pi-pocket/web`): Vite 8 + SolidJS 1.9 + Tailwind CSS v4 + Kobalte 0.13 + TanStack Solid Query 5 + Hono RPC (`hc<ApiRoutes>("/api")`).
- `e2e/`: Playwright smoke suite (`e2e/smoke.spec.ts`).
- `tickets/`: Completed implementation backlog (`01`–`15`). See [`tickets/README.md`](./tickets/README.md).

### Pinned Dependency Notes

- Keep `solid-js` on `^1.9.x` and `@kobalte/core` on `^0.13.x` (`vite-plugin-solid` and `@tanstack/solid-query` require Solid 1.x).
- Attach `ws` directly to `@hono/node-server`'s HTTP `Server` (do not add `@hono/node-ws`, which targets Hono 4).
- Core install must stay pure JS/TS; optional native ML runtimes are downloaded on demand via `RuntimeManager` (Ticket 14).
- Provider credentials, model catalogs, sessions, messages, and usage live in `pocket.db`; never read from or write to external agent data directories (for example `~/.pi`). Keep the model runtime and agent loop self-hosted in `apps/server`.

## Commands

Run from the repository root (enter `nix develop` first, or use `direnv allow` with `.envrc`, to get `node` 24, `pnpm` 10, `sqlite`, and `nixfmt` on `PATH`):

```bash
nix develop          # or direnv allow
pnpm install
pnpm dev:server      # node --watch src/index.ts (http://127.0.0.1:3100)
pnpm dev:web         # vite dev server (http://127.0.0.1:5173, proxies /api and /ws)
pnpm format          # prettier --write . (4 spaces, 100 columns)
pnpm build           # build shared, server, and web dist outputs
pnpm check           # strict tsc --noEmit across all workspaces
pnpm lint            # eslint . (enforces layer boundaries)
pnpm test            # vitest run
pnpm e2e             # playwright test (set CHROMIUM_PATH if Chromium is not on PATH)
nix build path:.     # reproducible sandboxed build (runs check, lint, test)
nix fmt              # format Nix files with nixfmt
```

Run `pnpm format`, `pnpm build`, `pnpm check`, `pnpm lint`, and `pnpm test` after changes. Build `shared` and `server` before checking `web` whenever `@pi-pocket/shared` or `ApiRoutes` changes. Run `pnpm e2e` after user-facing or launcher changes.

## Architectural Invariants

1. **Single source of truth in `@pi-pocket/shared`**: Define shared Zod schemas, DTOs, error codes, WS event shapes, and fence tags in `packages/shared` first. Never duplicate protocol types or tag lists across packages.
2. **Strict layer boundaries** (enforced by `eslint.config.js`):
    - `packages/shared` must not import from `apps/*`.
    - `apps/web` must not import `node:*` or server runtime code — only `import type { ApiRoutes }` from `@pi-pocket/server`.
3. **One SQLite database (`pocket.db`)**: Persist all server state via numbered, transactional SQL migrations in `apps/server/src/db/migrations.ts` (`PRAGMA journal_mode = WAL`, `foreign_keys = ON`, `busy_timeout = 5000`). Do not add standalone JSON state files.
4. **Zero module-level mutable singletons on the server**: Construct and own all runtime state inside `createPocketServer()` service instances so dual-instance in-process tests stay completely isolated.
5. **One error model**: Throw `AppError(code, message)` from `@pi-pocket/shared` and let `apps/server/src/http/errors.ts` (`onError`) map errors to `{ error: { code, message } }`. Do not introduce `HttpError`, `BrowserError`, or ad-hoc error shapes.
6. **Static built-in features**: Register optional features in `apps/server/src/features/registry.ts` and gate them with SQLite settings flags. Do not re-introduce dynamic `extension-host` / `jiti` hot-reload.
7. **Fence all untrusted external input**: Any external or cross-agent payload must pass through `wrapFencedBlock` / `defang` using `KNOWN_FENCED_TAGS` (never hand-coded tag strings).
8. **Chained Hono routes**: Keep route handlers chained in `apps/server/src/http/routes.ts` (or composed sub-routers) so `ReturnType<typeof createApiRoutes>` preserves full Hono RPC inference.

## SolidJS & UI Conventions

- **Strict TSX + Tailwind v4**: Never use `htm` templates or add monolithic global CSS files. Define theme colors purely via CSS custom properties for `[data-theme="pocket"]` and `[data-theme="lantern"]` in `apps/web/src/styles/app.css`.
- **Two-tier responsive layout**: Use only the `md` (`768px`) breakpoint split (mobile drawer `< md`, desktop split pane `>= md`). Do not scatter custom pixel breakpoints.
- **Accessible primitives**: Use `@kobalte/core` for dialogs, popovers, dropdown menus, and tabs. Do not use `window.confirm()`, hand-rolled focus traps, or per-component `Escape` listeners.
- **SolidJS reactivity**: Never destructure component `props`. Use `createSignal` / `createMemo`, `<For>` / `<Show>`, and `@tanstack/solid-query` for server state (no hand-rolled `useEffect` + `let live = true` fetchers).

## Ticket & VCS Discipline

- Keep **one commit per ticket** (`jj --no-pager describe -m "..." && jj --no-pager new`), updating ticket status in both the ticket file and `tickets/README.md`.
- Avoid speculative abstractions with zero callers. Prefer small, proven libraries and direct implementations that delete duplication immediately.
- Code style is Prettier (`.prettierrc.json`: 4 spaces, 100 columns) plus `curly: ["error", "all"]` in `eslint.config.js`.
