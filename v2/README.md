# Pi Pocket v2

Greenfield rewrite of Pi Pocket with zero legacy compatibility layers:

- **`packages/shared` (`@pi-pocket/shared`)**: Single-source Zod schemas, protocol events, `AppError` codes, and external data fence tags.
- **`apps/server` (`@pi-pocket/server`)**: Node 24 (`node:sqlite` WAL) + Hono 5 + Zod validator + `ws` real-time hub with persisted monotonic `seq` replay.
- **`apps/web` (`@pi-pocket/web`)**: Vite 8 + SolidJS 1.9 + Tailwind CSS v4 + Kobalte 0.13 + TanStack Solid Query 5 + Hono RPC client.

See [`tickets/README.md`](./tickets/README.md) for the sequential implementation backlog.

## Commands

Run from `v2/` (use `nix develop` or `direnv allow` to get `node` 24, `pnpm` 10, `sqlite`, and `nixfmt` on `PATH`):

```bash
nix develop       # optional: reproducible dev shell
pnpm install
pnpm dev:server   # http://127.0.0.1:3100 (data in ./data/pocket.db)
pnpm dev:web      # http://127.0.0.1:5173 (proxies /api and /ws)
pnpm check        # strict tsc across all workspaces
pnpm lint         # eslint + layer boundary rules
pnpm build        # build shared, server, and web dist outputs
pnpm test         # vitest suite
nix build path:.  # sandboxed Nix package build + checks
nix fmt           # format Nix files with nixfmt
```
