# Working on Pi Pocket

In an npm install (inside `node_modules`), read only: to change Pi Pocket, clone the repository.

Pi Pocket is often edited from inside itself, while it runs. [docs/index.md](docs/index.md) is the documentation index. Keep editing safe:

- Ask first. Say what you will change and why, then wait for a yes, unless the person asked for exactly that change.
- Do not test on live data. Check a change on a copy with its own data folder (`node test/serve.ts`), not on the server that people use.

- `web/**` changes reload every open browser right away. Keep the app loadable after each save: a syntax error blanks the screen for everyone, including you. Check with `node --check web/<file>.js` after editing.
- `src/server/extensions/*.ts` changes are reinstalled into the running server. A file that fails to load keeps its previous version and reports the error. Each module default-exports `(host, web) => Extension | Extension[] | void`, possibly async (`web` adds routes and a browser module to the app). Start each module with a `/** … */` comment: its first sentence is the description in the app's Extensions sheet, where the owner can turn modules off (a module that is off is not loaded, even when edited).
- Other `src/server/**` changes need a restart (menu → Restart server). Running work resumes after it, but a tool call cut off mid-run that is not replay-safe comes back as interrupted. Do not restart while your own tool call is running; finish the edit, run `npm run check` and `npm test`, then ask the user to restart.
- The owner's drop-in extensions in `~/.pi-pocket/extensions/` load the same way, after the built-in ones, and stay off until the owner turns them on. They import Pi Pocket's packages by name with no link (the resolve hook in `src/server/extension-host/document-imports.ts`); a `node_modules` link and a `tsconfig.json` there serve editors.
- Document kinds in `src/server/docs.ts` are stored data. Do not rename them, or change their scope, history, or fork settings: Pi Durable checks those against what is stored.
- Prefer proven frameworks and third-party libraries over hand-rolled implementations when they reduce code volume and maintenance burden. Build and compilation tooling (`npm run build`) is supported alongside direct TypeScript execution.
- Code style is Prettier (`.prettierrc.json`: 4 spaces, 100 columns) plus ESLint's layout rules (`eslint.config.js`): braces on every `if` and loop, and a blank line after declarations, around blocks, and before `return` and `throw`. Run `npm run format` after editing. Prettier leaves the markup in `html` templates alone, so lay it out by hand the same way: 4 spaces per level, and a tag that runs past 100 columns gets one attribute per line and its children on their own lines. In htm a line break is not a space: break only where there is no space, or between tags, never inside running text.
- Run `npm run build`, `npm run check`, `npm run lint`, and `npm test` after server or web changes.
