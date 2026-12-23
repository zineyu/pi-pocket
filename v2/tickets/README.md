# Pi Pocket v2 Implementation Tickets

Execute these tickets **in numerical order** from the `v2/` workspace. Each ticket is self-contained, assumes **zero backward compatibility** with v1 data or dynamic extensions, and ends with a green `npm run check && npm run lint && npm run build && npm test`.

## Execution Board

| #   | Stage                            | Ticket                                                                             | Status | Depends on     |
| --- | -------------------------------- | ---------------------------------------------------------------------------------- | ------ | -------------- |
| 01  | Stage 1 · Foundation             | [Auth, CSRF & Settings](./01-auth-and-settings.md)                                 | `todo` | scaffold       |
| 02  | Stage 1 · Foundation             | [Hardened WebSocket Sync & Binary Channel](./02-ws-sync-protocol.md)               | `todo` | 01             |
| 03  | Stage 1 · Foundation             | [SQLite Durable Task Runner & Idempotency](./03-durable-runner-and-idempotency.md) | `todo` | 01             |
| 04  | Stage 2 · Core Agent             | [Sessions, Pi Agent Loop & Turn Queue](./04-sessions-and-agent-loop.md)            | `todo` | 02, 03         |
| 05  | Stage 2 · Core Agent             | [Providers, Auth Flows & Rate-Limit Gate](./05-providers-and-rate-limits.md)       | `todo` | 04             |
| 06  | Stage 2 · Core Agent             | [SolidJS Core Chat Workbench UI](./06-core-chat-ui.md)                             | `todo` | 02, 04, 05     |
| 07  | Stage 3 · Safety & Orchestration | [Unified Inbox, Fencing & Rate Limits](./07-inbound-fence-and-inbox.md)            | `todo` | 03, 04         |
| 08  | Stage 3 · Safety & Orchestration | [Unified Compaction & Total Recall](./08-compaction-and-recall.md)                 | `todo` | 04, 07         |
| 09  | Stage 3 · Safety & Orchestration | [Subagents, Teams & Declarative Running Board](./09-subagents-teams-and-board.md)  | `todo` | 03, 04, 07     |
| 10  | Stage 4 · Workspace & Tools      | [Workspace Files, Git Diff & Worktrees](./10-workspace-files-and-git.md)           | `todo` | 04, 06         |
| 11  | Stage 4 · Workspace & Tools      | [Background Shell, PTY & Approvals](./11-background-shell-and-approvals.md)        | `todo` | 03, 06, 07     |
| 12  | Stage 4 · Workspace & Tools      | [Schedules, Webhooks & Unified Watches](./12-automation-triggers.md)               | `todo` | 03, 07         |
| 13  | Stage 4 · Workspace & Tools      | [Browser CDP, Surfaces & Artifacts](./13-browser-surfaces-artifacts.md)            | `todo` | 02, 06, 11     |
| 14  | Stage 5 · Optional & Cutover     | [RuntimeManager, Memory & PiP Mode](./14-runtime-manager-and-optional-features.md) | `todo` | 05, 07, 08, 11 |
| 15  | Stage 5 · Optional & Cutover     | [CLI Launcher, E2E Suite & V1 Cutover](./15-cli-launcher-and-cutover.md)           | `todo` | 01–14          |

## Shared Rules for Every Ticket

1. **Single source of truth**: add shared DTOs, Zod schemas, error codes, and fence tags in `packages/shared` first.
2. **One database**: persist all server state in `pocket.db` (`node:sqlite` WAL) via explicit migrations in `apps/server/src/db/migrations.ts`. Never add standalone JSON state files.
3. **Zero module-level mutable singletons**: all state belongs inside `createPocketServer()` service instances so dual-instance tests stay isolated.
4. **No legacy baggage**: never re-introduce `htm`, `extension-host`, `jiti` dynamic loading, `HttpError`/`BrowserError`, or multi-file `style.css` cascades.
5. **Small, reviewable commits**: keep each ticket in its own commit with updated status in this table (`todo` -> `done`).
