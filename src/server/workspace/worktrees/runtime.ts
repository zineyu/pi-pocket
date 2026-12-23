/**
 * Explicit runtime dependencies for worktree maintenance: git runner, cleanup options, and read-only probes.
 */
import type { WorktreeAutoCleanupOptions } from "./auto-cleanup.ts";
import type { WorktreeGit } from "./index.ts";
import type { WorktreeProbes } from "./probes.ts";

export type WorktreeInjection = {
    readonly git?: WorktreeGit;
    readonly cleanup?: WorktreeAutoCleanupOptions;
    readonly probes?: Partial<WorktreeProbes>;
};

export type WorktreeRuntime = {
    readonly git: WorktreeGit;
    readonly cleanup?: WorktreeAutoCleanupOptions;
    readonly probes?: Partial<WorktreeProbes>;
};
