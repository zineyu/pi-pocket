/** Shared Pi Durable document checkpoint policies (never changes stored document semantics). */
import type { CheckpointInfo } from "@earendil-works/pi-durable";

/**
 * Rebase every 64 deltas so cold reads of busy `history: "latest"` documents stay fast.
 * Not part of stored document semantics.
 */
export const REBASED = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/**
 * Like {@link REBASED}, and also writes a new base whenever a whole top-level item is deleted
 * so deleted content is dropped from the stored delta log.
 */
export const REBASED_ON_DELETE = {
    checkpointWhen: (_value: unknown, ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64 ||
        (ops as readonly (readonly [string, (readonly unknown[])?])[]).some(
            (op) => op[0] === "d" && (op[1]?.length ?? 0) <= 2,
        ),
};
