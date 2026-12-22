# Pi Pocket

Run from this checkout:

```bash
npm install
npm start
```

- `npm run build` compiles and verifies the server and web modules.
- `npm run check` checks the types and the public types file.
- `npm run lint` checks the style.
- Tests run with Vitest (`vitest.config.ts`); `npm test` or `npm run test:ci` (also `npm run test:integration`) runs the whole test suite.
- `npm run test:unit` runs the fast unit tests alone.
- `npm run test:changed` runs the tests related to the files changed on this branch (against `origin/main`; pass `--base <ref>` for another base, or `--list` to list them without running).
- `node test/serve.ts` runs a throwaway copy with its own data folder.

The code is the reference. [docs/index.md](docs/index.md) lists where things are.
