# Ticket 06: SolidJS Core Chat Workbench UI

- **ID**: `06`
- **Stage**: Stage 2 · Core Agent
- **Status**: `todo`
- **Depends on**: `02`, `04`, `05`
- **Estimated scope**: `apps/web`

## Goal

Replace the scaffold placeholder with a fast, responsive, mobile-first SolidJS coding-agent workbench: session sidebar with grouping/search/archive, virtualized streaming transcript, rich Markdown/code/tool-call rendering, and a full-featured Composer.

## Scope & Concrete Deliverables

1. **Dependencies (`v2/apps/web/package.json`)**:
    - `@tanstack/solid-virtual` (virtualized transcript), `marked`, `dompurify`, `highlight.js` (or Shiki), `lucide-solid`.
2. **Layout & Styling (`apps/web/src/styles/app.css`)**:
    - Strict 2-tier responsive breakpoints only: mobile (`< md` / `768px`) drawer navigation and desktop (`>= md`) split rail + main pane. Zero conflicting pixel breakpoints.
    - Complete Pocket (light) and Lantern (dark) token palettes.
3. **Components (`v2/apps/web/src/components/`)**:
    - `sessions/SessionSidebar.tsx`: search filter, active/archived tabs, unread indicators, running spinner badge, rename/archive/delete via Kobalte `DropdownMenu` + `ConfirmDialog`.
    - `transcript/Transcript.tsx`: virtualized message list with auto-scroll-to-bottom lock (unlocks on manual scroll up, "Jump to latest" pill), pagination for older history.
    - `transcript/MessageBlock.tsx`: sanitized Markdown, syntax-highlighted code blocks with copy button, collapsible thinking block, tool-call/result cards showing args, status, duration, and clipped output.
    - `composer/Composer.tsx`: auto-growing textarea, drag/paste image & file attachment chips, model & thinking-level selector, queue drawer (edit/withdraw/reorder), Stop/Interrupt controls, and slash-command menu (`/compact`, `/new`, `/model`, `/stop`).
    - Keyboard shortcuts: `Cmd/Ctrl+K` quick session switcher (Kobalte Dialog), `Escape` handled solely by Kobalte / one shared stack hook.

## V1 Reference / Salvageable Core

- Reference UX only: `../web/app/composer.js`, `../web/app/transcript.js`, `../web/sessions/sessions.js`.
- Leave behind: `htm`, `web/style.css` (27.7k lines), 42 manual `Escape` listeners, 60 raw `matchMedia` calls, `store.set({})` forced redraws.

## Non-Goals / Guardrails

- Workspace file panel, browser panel, and Running Board arrive in Tickets 09, 10, 13 (leave clean right-panel tab slot).

## Acceptance Criteria & Verification

- Streaming token deltas update only the active message signal without re-rendering prior message rows or the sidebar.
- Markdown output is sanitized with `DOMPurify` (XSS test case in vitest or component test).
- Both Pocket and Lantern themes pass contrast and layout sanity checks at 390px (mobile) and 1280px (desktop).
- Verify: `cd v2 && npm run check && npm run lint && npm run build && npm test`.
