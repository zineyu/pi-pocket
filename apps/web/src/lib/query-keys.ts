export const queryKeys = {
    bootstrap: () => ["bootstrap"] as const,
    approvals: () => ["approvals"] as const,
    running: () => ["running"] as const,
    subagents: () => ["subagents"] as const,
    messages: (sessionId: string) => ["messages", sessionId] as const,
    surfaces: (sessionId: string) => ["surfaces", sessionId] as const,
    browser: (sessionId: string) => ["browser", sessionId] as const,
    background: (sessionId: string) => ["background", sessionId] as const,
    backgroundOutput: (sessionId: string, jobId: string) =>
        ["background-output", sessionId, jobId] as const,
    workspaceFiles: (sessionId: string, cwd?: string) =>
        cwd === undefined
            ? (["workspace-files", sessionId] as const)
            : (["workspace-files", sessionId, cwd] as const),
    workspaceChanges: (sessionId: string, cwd?: string) =>
        cwd === undefined
            ? (["workspace-changes", sessionId] as const)
            : (["workspace-changes", sessionId, cwd] as const),
    workspaceFile: (sessionId: string, path: string | null) =>
        ["workspace-file", sessionId, path] as const,
    workspaceDiff: (sessionId: string, path: string | null) =>
        ["workspace-diff", sessionId, path] as const,
    branches: (sessionId: string, cwd?: string) =>
        cwd === undefined
            ? (["branches", sessionId] as const)
            : (["branches", sessionId, cwd] as const),
    worktrees: (sessionId: string) => ["worktrees", sessionId] as const,
    runtimes: () => ["runtimes"] as const,
    memory: () => ["memory"] as const,
    pip: (userId = "local") => ["pip", userId] as const,
    providers: () => ["providers"] as const,
    customProviders: () => ["custom-providers"] as const,
    usage: () => ["usage"] as const,
    schedules: (sessionId: string) => ["schedules", sessionId] as const,
    webhooks: (sessionId: string) => ["webhooks", sessionId] as const,
    watches: (sessionId: string) => ["watches", sessionId] as const,
    artifacts: (sessionId?: string) => ["artifacts", sessionId ?? "all"] as const,
    artifactVersions: (id: string) => ["artifact-versions", id] as const,
    artifactState: (id: string, userId = "local") => ["artifact-state", id, userId] as const,
} as const;

export const LIVE_QUERY_KEYS: readonly (readonly string[])[] = [
    ["approvals"],
    ["background"],
    ["running"],
    ["subagents"],
    ["surfaces"],
    ["browser"],
    ["workspace-files"],
    ["workspace-changes"],
    ["branches"],
    ["worktrees"],
    ["runtimes"],
    ["memory"],
    ["schedules"],
    ["webhooks"],
    ["watches"],
    ["artifacts"],
    ["pip"],
    ["providers"],
    ["usage"],
];
