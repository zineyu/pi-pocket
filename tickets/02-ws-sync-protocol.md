# Ticket 02: Hardened WebSocket Sync & Binary Channel

- **ID**: `02`
- **Stage**: Stage 1 · Foundation
- **Status**: `done`
- **Depends on**: `01`
- **Estimated scope**: `packages/shared`, `apps/server`, `apps/web`

## Goal

Harden the single WebSocket transport with ping/pong heartbeats, slow-client backpressure protection, periodic event log pruning, multiplexed binary frames (for future browser JPEG / audio streams), and a SolidJS reactive sync store.

## Scope & Concrete Deliverables

1. **Shared protocol (`v2/packages/shared/src/protocol.ts`)**:
    - Expand `ServerEventSchema` with `resync_required` (when client's `sinceSeq` was pruned) and `channel` envelope conventions for binary frames (`1-byte channel id + 4-byte uint32 stream id + payload`).
    - Add `ClientMessageSchema` support for `subscribe` / `unsubscribe` (scoped per session/stream) and `ping`/`pong`.
2. **Server (`v2/apps/server/src/http/ws.ts`)**:
    - Authenticate upgrade requests using `AuthService`; attach `userId` and connection id to each socket.
    - Server-initiated heartbeat (`ping` every 25s, terminate dead sockets after 2 missed pongs).
    - Backpressure guard: if `ws.bufferedAmount` exceeds threshold, drop stale ephemeral frames (streaming deltas / video frames) and send `resync_required` on next drain instead of OOMing.
    - Bounded event retention: prune `events` rows older than N days / past max row count inside a scheduled cleanup; track `minRetainedSeq` so reconnecting clients past it cleanly receive `resync_required`.
    - `broadcastBinary(channelId, streamId, payload, filter)` helper for Ticket 13 (Browser CDP) and Ticket 14 (Voice).
3. **Web (`v2/apps/web/src/lib/ws.ts`, `src/lib/sync.ts`)**:
    - Reconnect with jittered backoff, handle `hello`, `resync_required` (triggers `queryClient.invalidateQueries({ queryKey: ["bootstrap"] })`), visibility-aware reconnect (immediate retry when tab becomes visible).
    - Route binary frames to registered listeners without JSON parsing overhead.

## V1 Reference / Salvageable Core

- Reference: `../src/server/http/events.ts` (keepalive timing, slow-consumer backpressure idea, `since` catch-up semantics).
- Leave behind: parallel SSE + HTTP long-polling dual transport, `poll?close=1` keepalive hacks.

## Non-Goals / Guardrails

- No HTTP long-polling fallback.
- Do not build browser/voice payloads here (just the binary transport hook).

## Acceptance Criteria & Verification

- Reconnecting with an active `sinceSeq` replays exact missed events in order with zero duplicates.
- Reconnecting with a pruned `sinceSeq` emits `resync_required` and triggers frontend bootstrap refresh.
- Slow/stalled sockets are closed cleanly without blocking broadcasts to healthy sockets.
- Binary frame test verifies exact round-trip of channel id, stream id, and bytes.
- Verify: `cd v2 && pnpm check && pnpm lint && pnpm build && pnpm test`.

## Delivery Note

Implemented with the no-accounts override: `/ws` upgrades stay unauthenticated and each connection gets a generated id instead of a `userId`. Delivered `resync_required`, scoped `subscribe`/`unsubscribe`, client/server `ping`/`pong`, the 5-byte binary frame codec and `broadcastBinary`, heartbeat termination after 2 missed pongs, backpressure drop plus drain resync, bounded event pruning with `minRetainedSeq`, and the web `ws.ts`/`sync.ts` client with jittered backoff, visibility reconnect, bootstrap invalidation on resync, and binary listener routing.
