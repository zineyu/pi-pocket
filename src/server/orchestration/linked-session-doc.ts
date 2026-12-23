import { type CheckpointInfo, defineDoc } from "@earendil-works/pi-durable";

const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/**
 * What each call to start or message a linked session did, by its key hashed with the session: the session it made or
 * messaged, whom Pi worked for, and when. A call run again finds it, so it acts once. `linked-sessions.ts` keeps them
 * 30 days, and the newest 1000, as `shell.ts` keeps its requests. (Not a document family: those cannot be pruned.)
 */
export const LinkedSessionCallsDoc = defineDoc<{
    items: Record<
        string,
        {
            conversationId?: number;
            by?: string;
            at: number;
            /**
             * For an interrupting send, the run key snapshotted before aborting (`null` when idle), so a replay after
             * a crash never cancels newer work or the replacement order itself.
             */
            interruptRun?: string | null;
            /**
             * What a stop, an archive, a reports switch, or an extension's compaction (`extension-compaction.ts`)
             * returned, so a repeat gives that and changes nothing again. `stopping`: the stop has not finished. A
             * reports switch names its own session in `conversationId`.
             */
            result?:
                | {
                      busy: boolean;
                      stopping?: boolean;
                      withdrawn?: number;
                      jobs?: { id: string; command: string }[];
                  }
                | { archived: boolean; repeating: number }
                | { take: boolean }
                | { sent: { busy: boolean; queued: number } }
                | { compaction: { status: "started" | "running"; taskId: number } };
        }
    >;
}>({
    kind: "pocket.linked-session-calls",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});
