/**
 * Read-only environment probes injected into worktree inventory and cleanup. The worktree layer describes what it
 * needs; the app/composition layer supplies background task state and pending-creation records without the worktree
 * code importing those domains or reading their folders directly.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Worktree } from "./index.ts";

export type WorktreeBackgroundState = "none" | "live" | "uncertain" | "interrupted";

export type PendingWorktreeRecord = {
    fileName: string;
    name: string;
    worktree?: Partial<Worktree>;
};

export interface WorktreeProbes {
    backgroundState(
        id: ConversationId,
        options?: { interrupted?: () => boolean },
    ): Promise<WorktreeBackgroundState>;
    hasPendingWorktree(name: string): boolean;
    readPendingWorktrees(maxRecords?: number): Promise<PendingWorktreeRecord[]>;
}
