# Ticket 09: Subagents, Teams & Declarative Running Board

- **ID**: `09`
- **Stage**: Stage 3 · Safety & Orchestration
- **Status**: `todo`
- **Depends on**: `03`, `04`, `07`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Unify subagents, linked sessions, and agent teams onto a single parent-child session model with one stall-supervision engine, and replace v1's hardcoded 13-branch Running Board switch with the Durable Runner's declarative `describe()` registry.

## Scope & Concrete Deliverables

1. **SQLite migration**:
    - Add `parent_session_id`, `role_kind` (`"primary" | "subagent" | "team_member"`), `team_id`, and `report_policy` columns on `sessions`.
    - `teams(id TEXT PRIMARY KEY, lead_session_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL)`.
2. **Server (`v2/apps/server/src/orchestration/`)**:
    - `subagents.ts`: spawn/list/stop/dismiss child sessions using `InboxService` (`trust: "internal"`, fenced with `<subagent-report>` / `<linked-session-message>`) for run-end reporting. Enforce allowed `subagentModels` setting.
    - `stall-watch.ts`: single generic supervision task built on the Durable Runner + `stall-watch-core` logic, covering both subagents and team members with zero duplicate wrappers.
    - `running-board.ts`: reads active/sleeping tasks from `DurableRunner.listActive()` and calls each registered task's `describe(task)` callback — **zero `switch (task.kind)` statements**!
3. **Routes**: `GET /api/running`, `GET /api/subagents`, `POST /api/sessions/:id/subagents`, `POST /api/sessions/:id/subagents/:childId/stop`.
4. **Web (`v2/apps/web/src/components/board/`)**:
    - `RunningBoard.tsx` drawer/panel showing live tasks grouped by session with elapsed time (single shared 1s SolidJS clock signal).
    - `TeamBar.tsx` showing parent/child team progress inline in the active session header.

## V1 Reference / Salvageable Core

- Salvage logic: `../src/server/orchestration/stall-watch-core.ts`, `../src/server/orchestration/stall-facts.ts`, `../src/server/orchestration/stall-classifier.ts`.
- Leave behind: `execution/running.ts`'s 13-branch `switch`, `LinkedSessionCallsDoc` prefix-sharing receipt hacks, separate duplicate `stall-watch.ts` + `agent-teams.ts` Durable task skeletons.

## Non-Goals / Guardrails

- Adding a new Durable task kind later must not require editing `running-board.ts`.

## Acceptance Criteria & Verification

- Child session run-end delivers exactly one report to its parent via `InboxService` (even across crash/restart).
- Stall supervision detects stalled workers and alerts the parent without duplicate notifications.
- `running-board.ts` contains zero task-kind conditionals.
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
