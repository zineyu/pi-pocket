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
6. **Native capabilities only (no plugin/extension system)**: Implement all capabilities directly as native server modules and web views. Do not introduce dynamic `extension-host` / `jiti` loaders, plugin registries, or feature-flag registries; encapsulate `pi-durable`'s internal `defineExtension` call inside `apps/server/src/agent/pi-runtime.ts`.
7. **Fence all untrusted external input**: Any external or cross-agent payload must pass through `wrapFencedBlock` / `defang` using `KNOWN_FENCED_TAGS` (never hand-coded tag strings).
8. **Chained Hono routes**: Keep route handlers chained in `apps/server/src/http/routes.ts` (or composed sub-routers) so `ReturnType<typeof createApiRoutes>` preserves full Hono RPC inference.

## SolidJS & UI Conventions

- **Strict TSX + Tailwind v4**: Never use `htm` templates or add monolithic global CSS files. Define theme colors, type scale, radii, elevation, and motion tokens purely via CSS custom properties for `[data-theme="pocket"]` and `[data-theme="lantern"]` in `apps/web/src/styles/app.css`.
- **Chinese UI & icon-first communication**: Keep user-facing UI labels in concise Chinese (`lang="zh-CN"`). Prefer semantic `lucide-solid` icons, subtle status dots/animations (`.pp-live-dot`, `.pp-typing-dot`, `.pp-breathe` paired with `motion-reduce:animate-none`), and `title` + `aria-label` tooltips over redundant text labels.
- **Two-tier fluid responsive layout**: Use only the `md` (`768px`) breakpoint split (mobile drawer `< md`, desktop split pane `>= md`) with zero `@media` queries in `app.css`. Use fluid `clamp(...)` / `min(..., calc(100vw - ...))` / `minmax(0, ...)` Flex & Grid layouts with `min-w-0` and `overflow-hidden` so no page or popover exceeds the viewport.
- **Button sizing**: For square icon buttons, use `<Button size="icon">` or `<Button size="icon-sm">` (`apps/web/src/components/ui/Button.tsx`). Never pass `p-0`/`px-0`/`py-0` on `<Button>` (Tailwind v4 directional padding beats shorthand).
- **Unified input focus**: Rely on global input focus tokens (`--input-focus-border`, `--input-focus-ring`) in `apps/web/src/styles/app.css`. For borderless inputs inside composite cards, mark the input with `data-bare-input="true"` and apply `.pp-focus-shell` on the outer card. Never scatter `focus:border-accent` or `focus-visible:outline-*` on form controls.
- **WebSocket push over polling**: Never add static `refetchInterval` literals to queries or `setInterval` calls inside UI components. Broadcast WS events from `packages/shared/src/protocol.ts` and handle them in `apps/web/src/lib/sync.ts` / `App.tsx`; reuse `sharedClock` from `apps/web/src/lib/clock.ts` for elapsed timers.
- **Accessible primitives**: Use `@kobalte/core` for dialogs, popovers, dropdown menus, and tabs. Do not use `window.confirm()`, hand-rolled focus traps, or per-component `Escape` listeners.
- **SolidJS reactivity**: Never destructure component `props`. Use `createSignal` / `createMemo`, `<For>` / `<Show>`, and `@tanstack/solid-query` for server state (no hand-rolled `useEffect` + `let live = true` fetchers).

## Ticket & VCS Discipline

- Keep **one atomic commit per ticket or mistake class** using Jujutsu (`jj --no-pager describe -m "<type>(<scope>): <summary>" && jj --no-pager new`), keeping `jj log` clean and linear. When closing a ticket, update status in both the ticket file and `tickets/README.md`.
- Avoid speculative abstractions with zero callers. Prefer small, proven libraries and direct implementations that delete duplication immediately.
- Code style is Prettier (`.prettierrc.json`: 4 spaces, 100 columns) plus `curly: ["error", "all"]` in `eslint.config.js`.

## Enforcement Table

`nix/package.nix` (`checkPhase`) runs `pnpm check`, `pnpm lint`, and `pnpm test` in sandboxed builds — run the same commands locally.

| Rule                                                                           | Enforced By                                                                        |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `packages/shared` must not import from `apps/*`                                | `eslint.config.js` (`no-restricted-imports`)                                       |
| `apps/web` must not import `node:*` or `apps/server` runtime code              | `eslint.config.js` (`no-restricted-imports`)                                       |
| Do not re-introduce `@mariozechner/pi-coding-agent` / `@hono/node-ws` / `jiti` | `eslint.config.js` (`no-restricted-imports` `BANNED_PACKAGES`)                     |
| Do not re-introduce `extension-host` / `features/registry`                     | `eslint.config.js` (`no-restricted-imports` `BANNED_IMPORT_PATTERNS`)              |
| Do not call `defineExtension` outside `pi-runtime.ts`                          | `eslint.config.js` (`no-restricted-imports` on `apps/server/src/**/*.ts`)          |
| One error model (no `HttpError` / `BrowserError` classes)                      | `eslint.config.js` (`no-restricted-syntax` on `apps/server/src/**/*.ts`)           |
| Tests must not touch live `data/pocket.db`                                     | `eslint.config.js` (`no-restricted-syntax` on `**/test/**/*.ts`, `e2e/**/*.ts`)    |
| No `window.confirm` / `alert` / `prompt` in web UI                             | `eslint.config.js` (`no-restricted-globals`, `no-restricted-properties`)           |
| No static `refetchInterval` polling or component `setInterval`                 | `eslint.config.js` (`no-restricted-syntax` on `apps/web/src/**`)                   |
| No ad-hoc input focus overrides (`focus:border-accent` / outlines)             | `eslint.config.js` (`no-restricted-syntax` on `apps/web/src/**`)                   |
| No `p-0`/`px-0`/`py-0` padding overrides on `<Button>`                         | `eslint.config.js` (`no-restricted-syntax` on `apps/web/src/**`)                   |
| Curly braces on all control blocks                                             | `eslint.config.js` (`curly: ["error", "all"]`)                                     |
| Formatting (4 spaces, 100 columns)                                             | `pnpm format` (`.prettierrc.json`)                                                 |
| Strict TypeScript across workspaces & Hono RPC inference                       | `pnpm check` (`tsc --noEmit`)                                                      |
| Dual theme WCAG AA contrast (`pocket` & `lantern`)                             | `apps/web/test/theme.test.ts`                                                      |
| `md`-only breakpoint & zero `@media` queries in `app.css`                      | `apps/web/test/theme.test.ts`                                                      |
| Fluid `clamp()` layout tokens & no uncapped `w-80`/`w-96`/rem/px               | `apps/web/test/theme.test.ts`                                                      |
| Zero horizontal overflow on mobile (390px) & desktop (1280px)                  | `e2e/smoke.spec.ts` (`expectNoHorizontalOverflow`)                                 |
| Markdown XSS sanitization & syntax highlighting                                | `apps/web/test/markdown.test.ts`                                                   |
| Ask before changing behavior; concise Chinese UI & icon-first craft            | Judgment only (code review)                                                        |
| Zero module-level mutable server singletons; fence untrusted input             | Judgment only (code review + dual-instance / fencing tests in `apps/server/test/`) |
| One atomic `jj` commit per ticket/class                                        | Judgment only (`jj log` review)                                                    |
