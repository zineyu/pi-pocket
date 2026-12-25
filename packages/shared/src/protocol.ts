import { z } from "zod";
import { KNOWN_FENCED_TAGS } from "./fence.js";

export const ThemeIdSchema = z.enum(["pocket", "lantern"]);
export type ThemeId = z.infer<typeof ThemeIdSchema>;
export const DEFAULT_THEME: ThemeId = "pocket";

export const ModelSpecSchema = z.object({
    provider: z.string().trim().min(1),
    modelId: z.string().trim().min(1),
    thinkingLevel: z.string().trim().min(1).optional(),
});
export type ModelSpec = z.infer<typeof ModelSpecSchema>;

export const AutoCompactDefaultsSchema = z.object({
    enabled: z.boolean(),
    thresholdTokens: z.number().int().positive(),
});
export type AutoCompactDefaults = z.infer<typeof AutoCompactDefaultsSchema>;

export const DEFAULT_AUTO_COMPACT_DEFAULTS: AutoCompactDefaults = {
    enabled: true,
    thresholdTokens: 80_000,
};
export const DEFAULT_LIMIT_WAIT_HOURS = 6;

export const SettingsSchema = z.object({
    theme: ThemeIdSchema,
    defaultModel: ModelSpecSchema.nullable(),
    limitWaitHours: z.number().int().min(0).max(168),
    autoCompactDefaults: AutoCompactDefaultsSchema,
    subagentModels: z.array(z.string().trim().min(1).max(200)).max(200),
});
export type Settings = z.infer<typeof SettingsSchema>;

export const PatchSettingsSchema = z.object({
    theme: ThemeIdSchema.optional(),
    defaultModel: ModelSpecSchema.nullable().optional(),
    limitWaitHours: z.number().int().min(0).max(168).optional(),
    autoCompactDefaults: AutoCompactDefaultsSchema.partial().optional(),
    subagentModels: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
});
export type PatchSettings = z.infer<typeof PatchSettingsSchema>;

export const ThinkingLevelSchema = z.enum([
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

export const SessionRoleKindSchema = z.enum(["primary", "subagent", "team_member"]);
export type SessionRoleKind = z.infer<typeof SessionRoleKindSchema>;

export const SessionReportPolicySchema = z.enum(["always", "on_failure", "never"]);
export type SessionReportPolicy = z.infer<typeof SessionReportPolicySchema>;

export const SessionSchema = z.object({
    id: z.string(),
    title: z.string(),
    cwd: z.string(),
    archived: z.boolean(),
    modelSpec: z.string().nullable(),
    thinkingLevel: z.string().nullable(),
    systemInstructions: z.string().nullable(),
    forkedFromSessionId: z.string().nullable(),
    parentSessionId: z.string().nullable(),
    roleKind: SessionRoleKindSchema,
    teamId: z.string().nullable(),
    reportPolicy: SessionReportPolicySchema,
    pipUserId: z.string().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
});
export type Session = z.infer<typeof SessionSchema>;

export const CreateSessionSchema = z.object({
    title: z.string().trim().min(1).max(200),
    cwd: z.string().trim().min(1).max(1024).default("."),
    modelSpec: z.string().trim().min(1).max(200).nullable().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    systemInstructions: z.string().max(100_000).nullable().optional(),
    parentSessionId: z.string().trim().min(1).nullable().optional(),
    roleKind: SessionRoleKindSchema.optional(),
    teamId: z.string().trim().min(1).nullable().optional(),
    reportPolicy: SessionReportPolicySchema.optional(),
});
export type CreateSession = z.infer<typeof CreateSessionSchema>;

export const PatchSessionSchema = z.object({
    title: z.string().trim().min(1).max(200).optional(),
    cwd: z.string().trim().min(1).max(1024).optional(),
    archived: z.boolean().optional(),
    modelSpec: z.string().trim().min(1).max(200).nullable().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    systemInstructions: z.string().max(100_000).nullable().optional(),
    reportPolicy: SessionReportPolicySchema.optional(),
    teamId: z.string().trim().min(1).nullable().optional(),
});
export type PatchSession = z.infer<typeof PatchSessionSchema>;

export const UsageSchema = z.object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    cacheWrite1h: z.number().optional(),
    reasoning: z.number().optional(),
    imageOutput: z.number().optional(),
    totalTokens: z.number(),
    cost: z.object({
        input: z.number(),
        output: z.number(),
        cacheRead: z.number(),
        cacheWrite: z.number(),
        total: z.number(),
        totalFromProvider: z.boolean().optional(),
    }),
});
export type Usage = z.infer<typeof UsageSchema>;

export const TextBlockSchema = z.object({
    type: z.literal("text"),
    text: z.string(),
    textSignature: z.string().optional(),
});
export const ThinkingBlockSchema = z.object({
    type: z.literal("thinking"),
    thinking: z.string(),
    thinkingSignature: z.string().optional(),
    redacted: z.boolean().optional(),
});
export const ImageBlockSchema = z.object({
    type: z.literal("image"),
    mimeType: z.string(),
    data: z.string(),
});
export const ToolCallBlockSchema = z.object({
    type: z.literal("toolCall"),
    id: z.string(),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
    thoughtSignature: z.string().optional(),
    argumentsError: z.string().optional(),
});
export const ToolResultBlockSchema = z.object({
    type: z.literal("toolResult"),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.array(z.union([TextBlockSchema, ImageBlockSchema])),
    isError: z.boolean(),
});
export const MessageBlockSchema = z.discriminatedUnion("type", [
    TextBlockSchema,
    ThinkingBlockSchema,
    ImageBlockSchema,
    ToolCallBlockSchema,
    ToolResultBlockSchema,
]);
export type MessageBlock = z.infer<typeof MessageBlockSchema>;

export const MessageRoleSchema = z.enum(["user", "assistant", "tool", "system"]);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const MessageSchema = z.object({
    id: z.number().int().positive(),
    sessionId: z.string(),
    role: MessageRoleSchema,
    content: z.array(MessageBlockSchema),
    parentId: z.number().int().positive().nullable(),
    usage: UsageSchema.nullable(),
    createdAt: z.number(),
});
export type Message = z.infer<typeof MessageSchema>;

export const QueueModeSchema = z.enum(["steer", "followUp", "interrupt"]);
export type QueueMode = z.infer<typeof QueueModeSchema>;

export const QueueItemSchema = z.object({
    id: z.number().int().positive(),
    sessionId: z.string(),
    requestId: z.string(),
    text: z.string(),
    mode: QueueModeSchema,
    attachments: z.array(z.string()),
    createdAt: z.number(),
});
export type QueueItem = z.infer<typeof QueueItemSchema>;

export const SubmitPromptSchema = z.object({
    requestId: z.string().trim().min(1).max(200),
    text: z.string().trim().min(1).max(200_000),
    mode: z.enum(["steer", "followUp"]).default("followUp"),
    attachments: z.array(z.string()).max(20).default([]),
});
export type SubmitPrompt = z.infer<typeof SubmitPromptSchema>;

export const InterruptPromptSchema = z.object({
    requestId: z.string().trim().min(1).max(200),
    text: z.string().trim().min(1).max(200_000),
    attachments: z.array(z.string()).max(20).default([]),
});
export type InterruptPrompt = z.infer<typeof InterruptPromptSchema>;

export const SubmitPromptResultSchema = z.object({
    requestId: z.string(),
    queued: z.boolean(),
    queueId: z.number().int().positive().nullable(),
});
export type SubmitPromptResult = z.infer<typeof SubmitPromptResultSchema>;

export const StopResultSchema = z.object({ stopped: z.boolean() });
export type StopResult = z.infer<typeof StopResultSchema>;

export const UpdateQueueItemSchema = z.object({
    text: z.string().trim().min(1).max(200_000),
});
export type UpdateQueueItem = z.infer<typeof UpdateQueueItemSchema>;

export const ReorderQueueSchema = z.object({
    ids: z.array(z.number().int().positive()).min(1).max(500),
});
export type ReorderQueue = z.infer<typeof ReorderQueueSchema>;

export const ForkSessionSchema = z.object({
    throughMessageId: z.number().int().positive().optional(),
    title: z.string().trim().min(1).max(200).optional(),
});
export type ForkSession = z.infer<typeof ForkSessionSchema>;

export const AttachmentSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    name: z.string(),
    mime: z.string(),
    size: z.number().int().nonnegative(),
    sha256: z.string(),
    createdAt: z.number(),
});
export type Attachment = z.infer<typeof AttachmentSchema>;

export const RunDeltaSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({ type: z.literal("thinking"), thinking: z.string() }),
    z.object({
        type: z.literal("toolCall"),
        contentIndex: z.number().int().nonnegative(),
        delta: z.string(),
    }),
]);
export type RunDelta = z.infer<typeof RunDeltaSchema>;

export const RunStatusSchema = z.enum(["completed", "stopped", "failed"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const ProviderModelSchema = z.object({
    id: z.string(),
    name: z.string(),
    reasoning: z.boolean(),
});
export type ProviderModel = z.infer<typeof ProviderModelSchema>;

export const ProviderInfoSchema = z.object({
    id: z.string(),
    name: z.string(),
    configured: z.boolean(),
    source: z.string().nullable(),
    label: z.string().nullable(),
    apiKey: z.boolean(),
    oauth: z.string().nullable(),
    custom: z.boolean(),
    models: z.array(ProviderModelSchema),
});
export type ProviderInfo = z.infer<typeof ProviderInfoSchema>;

export const AuthPromptOptionSchema = z.object({
    id: z.string(),
    label: z.string(),
    description: z.string().optional(),
});
export const AuthPromptSchema = z.object({
    id: z.string(),
    type: z.enum(["text", "secret", "select", "manual_code"]),
    message: z.string(),
    placeholder: z.string().optional(),
    options: z.array(AuthPromptOptionSchema).optional(),
});
export type AuthPrompt = z.infer<typeof AuthPromptSchema>;

export const AuthFlowStateSchema = z.object({
    flowId: z.string(),
    providerId: z.string(),
    type: z.enum(["api_key", "oauth"]),
    status: z.enum(["pending", "completed", "failed", "cancelled"]),
    prompt: AuthPromptSchema.nullable(),
    notice: z.string().nullable(),
    error: z.string().nullable(),
});
export type AuthFlowState = z.infer<typeof AuthFlowStateSchema>;

export const StartLoginSchema = z.object({ type: z.enum(["api_key", "oauth"]) });
export const AuthFlowActionBodySchema = z.object({
    promptId: z.string().optional(),
    value: z.string().optional(),
});

export const CustomProviderApiSchema = z.enum(["openai-completions", "openai-responses"]);
export type CustomProviderApi = z.infer<typeof CustomProviderApiSchema>;
export const CreateCustomProviderSchema = z.object({
    id: z
        .string()
        .trim()
        .regex(/^[a-z0-9][a-z0-9_-]{0,40}$/i)
        .optional(),
    name: z.string().trim().min(1).max(80),
    baseUrl: z.string().trim().url().max(2000),
    api: CustomProviderApiSchema.optional(),
    apiKey: z.string().max(4000).optional(),
    models: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
});
export type CreateCustomProvider = z.infer<typeof CreateCustomProviderSchema>;
export const UpdateCustomProviderSchema = z.object({
    name: z.string().trim().min(1).max(80).optional(),
    baseUrl: z.string().trim().url().max(2000).optional(),
    api: CustomProviderApiSchema.optional(),
    apiKey: z.string().max(4000).optional(),
    models: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
});
export type UpdateCustomProvider = z.infer<typeof UpdateCustomProviderSchema>;
export const CustomProviderSchema = z.object({
    id: z.string(),
    name: z.string(),
    baseUrl: z.string(),
    api: CustomProviderApiSchema,
    hasApiKey: z.boolean(),
    models: z.array(z.string()),
});
export type CustomProvider = z.infer<typeof CustomProviderSchema>;

export const UsageWindowSchema = z.object({
    id: z.string(),
    tag: z.string().optional(),
    label: z.string(),
    usedPercent: z.number().min(0).max(100),
    state: z.enum(["ok", "low", "limited"]),
    detail: z.string().optional(),
    resetAt: z.number().optional(),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;
export const ProviderUsageSchema = z.object({
    provider: z.string(),
    name: z.string(),
    kind: z.enum(["subscription", "key"]),
    status: z.enum(["reported", "no-data"]),
    asOf: z.number().nullable(),
    windows: z.array(UsageWindowSchema),
    refreshable: z.boolean(),
});
export type ProviderUsage = z.infer<typeof ProviderUsageSchema>;
export const UsageSnapshotSchema = z.object({
    at: z.number(),
    providers: z.array(ProviderUsageSchema),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshotSchema>;
export const UsageRefreshResultSchema = UsageSnapshotSchema.extend({
    refreshed: z.array(z.string()),
    failed: z.array(z.string()),
    cooldownMs: z.number(),
});
export type UsageRefreshResult = z.infer<typeof UsageRefreshResultSchema>;
export const RefreshUsageSchema = z.object({
    providers: z.array(z.string()).optional(),
});
export type RefreshUsage = z.infer<typeof RefreshUsageSchema>;

export const InboxTrustSchema = z.enum(["internal", "external"]);
export type InboxTrust = z.infer<typeof InboxTrustSchema>;

export const InboxEnvelopeSchema = z
    .object({
        trust: InboxTrustSchema,
        idempotencyKey: z.string().trim().min(1).max(512),
        content: z.string().min(1).max(200_000),
        tag: z.enum(KNOWN_FENCED_TAGS).optional(),
        attrs: z.record(z.string(), z.string()).optional(),
        source: z.string().trim().min(1).max(200).optional(),
        mode: z.enum(["steer", "followUp"]).optional(),
        waitForIdle: z.boolean().optional(),
    })
    .superRefine((value, context) => {
        if (value.trust === "external" && value.tag === undefined) {
            context.addIssue({
                code: "custom",
                path: ["tag"],
                message: "External inbox deliveries require a known fenced tag",
            });
        }

        if (value.attrs) {
            const attributes = Object.entries(value.attrs);

            if (attributes.length > 8) {
                context.addIssue({
                    code: "custom",
                    path: ["attrs"],
                    message: "At most 8 fence attributes are allowed",
                });
            }

            for (const [name] of attributes) {
                if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) {
                    context.addIssue({
                        code: "custom",
                        path: ["attrs", name],
                        message: "Fence attribute names must be lowercase words",
                    });
                }
            }
        }
    });
export type InboxEnvelope = z.infer<typeof InboxEnvelopeSchema>;

export const InboxDeliveryStatusSchema = z.enum(["delivered", "duplicate", "rate_limited", "held"]);
export type InboxDeliveryStatus = z.infer<typeof InboxDeliveryStatusSchema>;

export const InboxDeliveryResultSchema = z.object({
    status: InboxDeliveryStatusSchema,
    submissionId: z.string().optional(),
});
export type InboxDeliveryResult = z.infer<typeof InboxDeliveryResultSchema>;

export const CompactionModeSchema = z.enum([
    "manual",
    "auto",
    "pre_schedule",
    "strict_external_stripped",
]);
export type CompactionMode = z.infer<typeof CompactionModeSchema>;

export const CompactionRunOptionsSchema = z.object({
    mode: CompactionModeSchema,
    instructions: z.string().trim().max(20_000).optional(),
});
export type CompactionRunOptions = z.infer<typeof CompactionRunOptionsSchema>;

export const CompactionResultSchema = z.object({
    id: z.number().int().positive(),
    sessionId: z.string(),
    throughMessageId: z.number().int().positive(),
    summaryText: z.string(),
    usage: UsageSchema.nullable(),
    mode: CompactionModeSchema,
    createdAt: z.number(),
});
export type CompactionResult = z.infer<typeof CompactionResultSchema>;

export const RecallSearchInputSchema = z.object({
    query: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(20).optional(),
});
export type RecallSearchInput = z.infer<typeof RecallSearchInputSchema>;

export const RecallReadInputSchema = z.object({
    fromMessageId: z.number().int().positive(),
    toMessageId: z.number().int().positive().optional(),
});
export type RecallReadInput = z.infer<typeof RecallReadInputSchema>;

export const TeamSchema = z.object({
    id: z.string(),
    leadSessionId: z.string(),
    name: z.string(),
    status: z.string(),
    createdAt: z.number(),
});
export type Team = z.infer<typeof TeamSchema>;

export const SpawnSubagentSchema = z.object({
    prompt: z.string().trim().min(1).max(200_000),
    title: z.string().trim().min(1).max(200).optional(),
    model: z.string().trim().min(1).max(200).optional(),
    cwd: z.string().trim().min(1).max(1024).optional(),
    roleKind: z.enum(["subagent", "team_member"]).optional(),
    teamId: z.string().trim().min(1).max(200).optional(),
    teamName: z.string().trim().min(1).max(200).optional(),
    reportPolicy: SessionReportPolicySchema.optional(),
});
export type SpawnSubagent = z.infer<typeof SpawnSubagentSchema>;

export const SubagentInfoSchema = SessionSchema.extend({
    running: z.boolean(),
});
export type SubagentInfo = z.infer<typeof SubagentInfoSchema>;

export const FsDirectorySchema = z.object({
    name: z.string(),
    path: z.string(),
});
export type FsDirectory = z.infer<typeof FsDirectorySchema>;

export const FolderFavoriteSchema = z.object({
    userId: z.string(),
    path: z.string(),
    label: z.string().nullable(),
    createdAt: z.number(),
});
export type FolderFavorite = z.infer<typeof FolderFavoriteSchema>;

export const FsBrowseSchema = z.object({
    path: z.string(),
    parent: z.string().nullable(),
    home: z.string(),
    dirs: z.array(FsDirectorySchema),
    favorites: z.array(FolderFavoriteSchema),
});
export type FsBrowse = z.infer<typeof FsBrowseSchema>;

export const FsPostSchema = z.object({
    path: z.string().trim().min(1).max(4096),
    label: z.string().trim().max(200).optional(),
    favorite: z.boolean().optional(),
    starred: z.boolean().optional(),
    create: z.boolean().optional(),
});
export type FsPost = z.infer<typeof FsPostSchema>;

export const FsPostResultSchema = z.object({
    path: z.string().optional(),
    favorites: z.array(FolderFavoriteSchema).optional(),
});
export type FsPostResult = z.infer<typeof FsPostResultSchema>;

export const WorkspaceEntrySchema = z.object({
    path: z.string(),
    name: z.string(),
    kind: z.enum(["file", "directory"]),
    size: z.number().int().nonnegative().nullable(),
});
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;

export const WorkspaceFilesSchema = z.object({
    root: z.string(),
    entries: z.array(WorkspaceEntrySchema),
    files: z.array(WorkspaceEntrySchema),
    truncated: z.boolean(),
    version: z.string(),
});
export type WorkspaceFiles = z.infer<typeof WorkspaceFilesSchema>;

export const WorkspaceFilePreviewSchema = z.object({
    path: z.string(),
    name: z.string(),
    size: z.number().int().nonnegative(),
    kind: z.enum(["text", "image", "binary"]),
    mime: z.string(),
    text: z.string().optional(),
    truncated: z.boolean().optional(),
    modifiedAt: z.number(),
});
export type WorkspaceFilePreview = z.infer<typeof WorkspaceFilePreviewSchema>;

export const GitChangeStatusSchema = z.enum([
    "modified",
    "added",
    "deleted",
    "renamed",
    "copied",
    "untracked",
    "conflicted",
    "typechange",
]);
export type GitChangeStatus = z.infer<typeof GitChangeStatusSchema>;

export const GitChangeSchema = z.object({
    path: z.string(),
    status: GitChangeStatusSchema,
    staged: z.boolean(),
    oldPath: z.string().optional(),
});
export type GitChange = z.infer<typeof GitChangeSchema>;

export const WorkspaceChangesSchema = z.object({
    repo: z
        .object({
            root: z.string(),
            branch: z.string().nullable(),
        })
        .nullable(),
    files: z.array(GitChangeSchema),
    more: z.boolean(),
});
export type WorkspaceChanges = z.infer<typeof WorkspaceChangesSchema>;

export const WorkspaceDiffSchema = z.object({
    path: z.string(),
    diff: z.string(),
    truncated: z.boolean(),
});
export type WorkspaceDiff = z.infer<typeof WorkspaceDiffSchema>;

export const RevertChangeSchema = z.object({
    path: z.string().trim().min(1).max(4096),
});
export type RevertChange = z.infer<typeof RevertChangeSchema>;

export const WorkspaceBranchesSchema = z.object({
    root: z.string(),
    current: z.string().nullable(),
    detached: z.boolean(),
    local: z.array(z.string()),
    remote: z.array(z.string()),
    more: z.boolean(),
});
export type WorkspaceBranches = z.infer<typeof WorkspaceBranchesSchema>;

export const SwitchBranchSchema = z.object({
    name: z.string().trim().min(1).max(200),
    create: z.boolean().optional(),
    track: z.string().trim().min(1).max(200).optional(),
});
export type SwitchBranch = z.infer<typeof SwitchBranchSchema>;

export const WorktreeSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    repoRoot: z.string(),
    worktreePath: z.string(),
    branch: z.string(),
    createdAt: z.number(),
    removedAt: z.number().nullable(),
});
export type Worktree = z.infer<typeof WorktreeSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "denied", "aborted"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    tool: z.string(),
    summary: z.string(),
    payload: z.unknown(),
    status: ApprovalStatusSchema,
    decidedBy: z.string().nullable(),
    decidedAt: z.number().nullable(),
    createdAt: z.number(),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const ApprovalDecisionSchema = z.enum(["approve", "deny"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const DecideApprovalSchema = z.object({
    decision: ApprovalDecisionSchema,
    decidedBy: z.string().trim().min(1).max(200).optional(),
});
export type DecideApproval = z.infer<typeof DecideApprovalSchema>;

export const BackgroundJobStatusSchema = z.enum([
    "running",
    "completed",
    "failed",
    "stopped",
    "timed_out",
]);
export type BackgroundJobStatus = z.infer<typeof BackgroundJobStatusSchema>;

export const BackgroundJobSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    taskId: z.string().nullable(),
    command: z.string(),
    cwd: z.string(),
    status: BackgroundJobStatusSchema,
    exitCode: z.number().int().nullable(),
    logPath: z.string(),
    startedAt: z.number(),
    endedAt: z.number().nullable(),
});
export type BackgroundJob = z.infer<typeof BackgroundJobSchema>;

export const StartBackgroundJobSchema = z.object({
    command: z.string().trim().min(1).max(20_000),
    cwd: z.string().trim().min(1).max(1_024).optional(),
});
export type StartBackgroundJob = z.infer<typeof StartBackgroundJobSchema>;

export const BackgroundOutputSchema = z.object({
    job: BackgroundJobSchema,
    output: z.string(),
    clipped: z.boolean(),
});
export type BackgroundOutput = z.infer<typeof BackgroundOutputSchema>;

export const ScheduleSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    userId: z.string(),
    cronOrAt: z.string(),
    prompt: z.string(),
    paused: z.boolean(),
    nextRunAt: z.number().int().nullable(),
    taskId: z.string().nullable(),
    skippedCount: z.number().int().nonnegative(),
    createdAt: z.number(),
});
export type Schedule = z.infer<typeof ScheduleSchema>;

export const CreateScheduleSchema = z.object({
    userId: z.string().trim().min(1).max(200).optional(),
    cronOrAt: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(50_000),
    paused: z.boolean().optional(),
});
export type CreateSchedule = z.infer<typeof CreateScheduleSchema>;

export const UpdateScheduleSchema = z.object({
    cronOrAt: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().trim().min(1).max(50_000).optional(),
    paused: z.boolean().optional(),
});
export type UpdateSchedule = z.infer<typeof UpdateScheduleSchema>;

export const WebhookSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    userId: z.string(),
    name: z.string(),
    instructions: z.string(),
    enabled: z.boolean(),
    createdAt: z.number(),
});
export type Webhook = z.infer<typeof WebhookSchema>;

export const WebhookWithTokenSchema = WebhookSchema.extend({ token: z.string() });
export type WebhookWithToken = z.infer<typeof WebhookWithTokenSchema>;

export const CreateWebhookSchema = z.object({
    userId: z.string().trim().min(1).max(200).optional(),
    name: z.string().trim().min(1).max(120),
    instructions: z.string().max(20_000).optional(),
    enabled: z.boolean().optional(),
});
export type CreateWebhook = z.infer<typeof CreateWebhookSchema>;

export const UpdateWebhookSchema = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    instructions: z.string().max(20_000).optional(),
    enabled: z.boolean().optional(),
});
export type UpdateWebhook = z.infer<typeof UpdateWebhookSchema>;

export const WatchKindSchema = z.enum(["pr", "repo"]);
export type WatchKind = z.infer<typeof WatchKindSchema>;

export const WatchSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    userId: z.string(),
    kind: WatchKindSchema,
    repo: z.string(),
    target: z.unknown(),
    instructions: z.string(),
    state: z.unknown(),
    taskId: z.string().nullable(),
    createdAt: z.number(),
});
export type Watch = z.infer<typeof WatchSchema>;

export const CreateWatchSchema = z.object({
    userId: z.string().trim().min(1).max(200).optional(),
    kind: WatchKindSchema,
    repo: z.string().trim().min(1).max(300),
    target: z.unknown().optional(),
    number: z.number().int().positive().optional(),
    events: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
    instructions: z.string().max(20_000).optional(),
});
export type CreateWatch = z.infer<typeof CreateWatchSchema>;

export const UpdateWatchSchema = z.object({
    target: z.unknown().optional(),
    instructions: z.string().max(20_000).optional(),
    state: z.unknown().optional(),
});
export type UpdateWatch = z.infer<typeof UpdateWatchSchema>;

export const SurfaceSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    messageId: z.number().int().nullable(),
    root: z.string(),
    components: z.record(z.string(), z.unknown()),
    data: z.record(z.string(), z.unknown()),
    computed: z.record(z.string(), z.unknown()).optional(),
    status: z.string(),
    pv: z.number().int(),
    updatedAt: z.number().int(),
});
export type Surface = z.infer<typeof SurfaceSchema>;

export const CreateSurfaceSchema = z.object({
    sessionId: z.string().optional(),
    messageId: z.number().int().nullable().optional(),
    spec: z.unknown().optional(),
    root: z.string().optional(),
    components: z.record(z.string(), z.unknown()).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    computed: z.record(z.string(), z.unknown()).optional(),
    status: z.string().optional(),
});
export type CreateSurface = z.infer<typeof CreateSurfaceSchema>;

export const UpdateSurfaceSchema = z.object({
    spec: z.unknown().optional(),
    root: z.string().optional(),
    components: z.record(z.string(), z.unknown()).optional(),
    data: z.record(z.string(), z.unknown()).optional(),
    computed: z.record(z.string(), z.unknown()).optional(),
    status: z.string().optional(),
});
export type UpdateSurface = z.infer<typeof UpdateSurfaceSchema>;

export const SurfaceActSchema = z.object({
    pv: z.number().int(),
    set: z.record(z.string(), z.unknown()).optional(),
    event: z.string().optional(),
    userId: z.string().trim().min(1).max(200).optional(),
});
export type SurfaceAct = z.infer<typeof SurfaceActSchema>;

export const ArtifactSchema = z.object({
    id: z.string(),
    sessionId: z.string(),
    name: z.string(),
    mime: z.string(),
    currentVersion: z.number().int().positive(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
});
export type Artifact = z.infer<typeof ArtifactSchema>;

export const ArtifactVersionSchema = z.object({
    artifactId: z.string(),
    version: z.number().int().positive(),
    sha256: z.string(),
    size: z.number().int().nonnegative(),
    createdAt: z.number().int(),
});
export type ArtifactVersion = z.infer<typeof ArtifactVersionSchema>;

export const CreateArtifactSchema = z.object({
    sessionId: z.string().optional(),
    name: z.string().trim().min(1).max(200),
    mime: z.string().trim().min(1).max(120).optional(),
    content: z.union([z.string(), z.array(z.number().int().min(0).max(255))]),
});
export type CreateArtifact = z.infer<typeof CreateArtifactSchema>;

export const CreateArtifactVersionSchema = z.object({
    content: z.union([z.string(), z.array(z.number().int().min(0).max(255))]),
    mime: z.string().trim().min(1).max(120).optional(),
});
export type CreateArtifactVersion = z.infer<typeof CreateArtifactVersionSchema>;

export const ArtifactStateSchema = z.object({
    artifactId: z.string(),
    userId: z.string(),
    schemaKey: z.string().nullable(),
    value: z.unknown(),
    updatedAt: z.number().int(),
});
export type ArtifactState = z.infer<typeof ArtifactStateSchema>;

export const PutArtifactStateSchema = z.object({
    userId: z.string().trim().min(1).max(200).optional(),
    schemaKey: z.string().max(200).nullable().optional(),
    value: z.unknown(),
});
export type PutArtifactState = z.infer<typeof PutArtifactStateSchema>;

export const BrowserConsoleEntrySchema = z.object({
    level: z.string(),
    text: z.string(),
    at: z.number().int(),
});
export type BrowserConsoleEntry = z.infer<typeof BrowserConsoleEntrySchema>;
export const BrowserViewportSchema = z.object({
    width: z.number().int(),
    height: z.number().int(),
    scale: z.number(),
    mobile: z.boolean(),
});
export type BrowserViewport = z.infer<typeof BrowserViewportSchema>;
export const BrowserStateSchema = z.object({
    sessionId: z.string(),
    active: z.boolean(),
    streamId: z.number().int().nullable(),
    url: z.string(),
    title: z.string(),
    viewport: BrowserViewportSchema.nullable(),
    console: z.array(BrowserConsoleEntrySchema),
});
export type BrowserState = z.infer<typeof BrowserStateSchema>;
export const BrowserOpenSchema = z.object({
    url: z.string().optional(),
    viewport: z.unknown().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
});
export type BrowserOpen = z.infer<typeof BrowserOpenSchema>;
export const BrowserNavigateSchema = z.object({ url: z.string().trim().min(1).max(4096) });
export type BrowserNavigate = z.infer<typeof BrowserNavigateSchema>;
export const BrowserPointerSchema = z.object({
    x: z.number(),
    y: z.number(),
    action: z.enum(["click", "move", "down", "up"]).optional(),
    button: z.string().optional(),
});
export type BrowserPointer = z.infer<typeof BrowserPointerSchema>;
export const BrowserKeySchema = z.object({
    key: z.string().max(100).optional(),
    text: z.string().max(2000).optional(),
});
export type BrowserKey = z.infer<typeof BrowserKeySchema>;

export const RuntimeStateSchema = z.enum([
    "not_installed",
    "installing",
    "installed",
    "updating",
    "failed",
    "removed",
]);
export type RuntimeState = z.infer<typeof RuntimeStateSchema>;
export const RuntimeInstallSchema = z.object({
    id: z.string(),
    version: z.string().nullable(),
    state: RuntimeStateSchema,
    detail: z.string(),
    updatedAt: z.number().int(),
});
export type RuntimeInstall = z.infer<typeof RuntimeInstallSchema>;
export const RuntimeProgressSchema = z.object({
    runtimeId: z.string(),
    phase: z.string(),
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    file: z.string().optional(),
});
export type RuntimeProgress = z.infer<typeof RuntimeProgressSchema>;
export const RuntimeInstallRequestSchema = z.object({
    version: z.string().trim().min(1).max(120),
    manifestUrl: z.string().trim().url().max(2000),
    manifestSha256: z
        .string()
        .trim()
        .regex(/^[0-9a-f]{64}$/i),
    manifestBytes: z.number().int().positive().optional(),
    requiredFiles: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
    maxFileBytes: z.number().int().positive().optional(),
    filesBaseUrl: z.string().trim().url().max(2000).optional(),
});
export type RuntimeInstallRequest = z.infer<typeof RuntimeInstallRequestSchema>;

export const MemoryScopeSchema = z.enum(["project", "global", "session"]);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;
export const MemoryStatusSchema = z.enum(["approved", "pending"]);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;
export const MemorySchema = z.object({
    id: z.string(),
    scope: MemoryScopeSchema,
    scopeKey: z.string().nullable(),
    text: z.string(),
    status: MemoryStatusSchema,
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
});
export type Memory = z.infer<typeof MemorySchema>;
export const CreateMemorySchema = z.object({
    scope: MemoryScopeSchema.optional(),
    scopeKey: z.string().trim().max(500).nullable().optional(),
    text: z.string().min(1).max(2000),
    status: MemoryStatusSchema.optional(),
    pending: z.boolean().optional(),
    cwd: z.string().trim().max(4096).optional(),
});
export type CreateMemory = z.infer<typeof CreateMemorySchema>;
export const OwnerSignInSchema = z.object({
    token: z.string().trim().min(1).max(512),
});
export type OwnerSignIn = z.infer<typeof OwnerSignInSchema>;

export const PipAskSchema = z.object({
    userId: z.string().trim().min(1).max(200).optional(),
    text: z.string().trim().min(1).max(20_000),
    requestId: z.string().trim().min(1).max(200).optional(),
    idempotencyKey: z.string().trim().min(1).max(512).optional(),
});
export type PipAsk = z.infer<typeof PipAskSchema>;

export const UpdateMemorySchema = z.object({
    scope: MemoryScopeSchema.optional(),
    scopeKey: z.string().trim().max(500).nullable().optional(),
    text: z.string().min(1).max(2000).optional(),
    status: MemoryStatusSchema.optional(),
    cwd: z.string().trim().max(4096).optional(),
});
export type UpdateMemory = z.infer<typeof UpdateMemorySchema>;

export const WorktreePostSchema = z.object({
    action: z.enum(["create", "remove"]).optional(),
    remove: z.boolean().optional(),
    id: z.string().trim().min(1).max(200).optional(),
    force: z.boolean().optional(),
    branch: z.string().trim().min(1).max(200).optional(),
    path: z.string().trim().min(1).max(4096).optional(),
    baseRef: z.string().trim().min(1).max(200).optional(),
});
export type WorktreePost = z.infer<typeof WorktreePostSchema>;

export const TASK_STATUSES = [
    "queued",
    "running",
    "sleeping",
    "completed",
    "failed",
    "aborted",
] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatusValue = z.infer<typeof TaskStatusSchema>;

export const RunningTaskSchema = z.object({
    id: z.string(),
    kind: z.string(),
    status: TaskStatusSchema,
    phase: z.string().nullable(),
    label: z.string(),
    detail: z.string().optional(),
    sessionId: z.string().optional(),
    wakeAt: z.number().nullable(),
    createdAt: z.number(),
    updatedAt: z.number(),
});
export type RunningTask = z.infer<typeof RunningTaskSchema>;

export const BootstrapSchema = z.object({
    version: z.string(),
    settings: SettingsSchema,
    sessions: z.array(SessionSchema),
    latestSeq: z.number().int().nonnegative(),
});
export type Bootstrap = z.infer<typeof BootstrapSchema>;

export const PERSISTED_EVENT_TYPES = [
    "session.created",
    "session.updated",
    "session.deleted",
    "settings.updated",
    "message.appended",
] as const;
export type PersistedEventType = (typeof PERSISTED_EVENT_TYPES)[number];

export const SubscriptionTargetSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("session"), id: z.string().trim().min(1) }),
    z.object({ kind: z.literal("stream"), id: z.number().int().min(0).max(0xffffffff) }),
]);
export type SubscriptionTarget = z.infer<typeof SubscriptionTargetSchema>;

export function subscriptionKey(target: SubscriptionTarget): string {
    return `${target.kind}:${target.id}`;
}

export const SystemRestartSchema = z.object({
    ok: z.literal(true),
    restarting: z.literal(true),
});
export type SystemRestart = z.infer<typeof SystemRestartSchema>;

export const ServerEventSchema = z.discriminatedUnion("type", [
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("runtime.updated"),
        runtime: RuntimeInstallSchema,
        progress: RuntimeProgressSchema.optional(),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("approval.created"),
        approval: ApprovalSchema,
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("approval.resolved"),
        approval: ApprovalSchema,
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("background.updated"),
        job: BackgroundJobSchema,
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("background.output"),
        sessionId: z.string(),
        jobId: z.string(),
        chunk: z.string(),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("running.updated"),
        tasks: z.array(RunningTaskSchema),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("surface.updated"),
        surface: SurfaceSchema,
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("surface.removed"),
        sessionId: z.string(),
        id: z.string(),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("browser.updated"),
        state: BrowserStateSchema,
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("hello"),
        latestSeq: z.number().int().nonnegative(),
    }),
    z.object({
        seq: z.number().int().positive(),
        type: z.literal("session.created"),
        session: SessionSchema,
    }),
    z.object({
        seq: z.number().int().positive(),
        type: z.literal("session.updated"),
        session: SessionSchema,
    }),
    z.object({
        seq: z.number().int().positive(),
        type: z.literal("session.deleted"),
        id: z.string(),
    }),
    z.object({
        seq: z.number().int().positive(),
        type: z.literal("settings.updated"),
        settings: SettingsSchema,
    }),
    z.object({
        seq: z.number().int().positive(),
        type: z.literal("message.appended"),
        message: MessageSchema,
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("run.started"),
        sessionId: z.string(),
        runId: z.string(),
        requestId: z.string(),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("run.delta"),
        sessionId: z.string(),
        runId: z.string(),
        delta: RunDeltaSchema,
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("run.finished"),
        sessionId: z.string(),
        runId: z.string(),
        status: RunStatusSchema,
        messageId: z.number().int().positive().optional(),
        error: z.string().optional(),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("queue.updated"),
        sessionId: z.string(),
        queue: z.array(QueueItemSchema),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("resync_required"),
        minRetainedSeq: z.number().int().nonnegative(),
        latestSeq: z.number().int().nonnegative(),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("ping"),
    }),
    z.object({
        seq: z.number().int().nonnegative(),
        type: z.literal("pong"),
    }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type EphemeralEventType = Exclude<
    ServerEvent["type"],
    PersistedEventType | "hello" | "resync_required" | "ping" | "pong"
>;

export type EphemeralEventPayload = DistributiveOmit<
    Extract<ServerEvent, { type: EphemeralEventType }>,
    "seq"
>;

export const PipOverviewSchema = z.object({
    userId: z.string(),
    session: SessionSchema,
    sessions: z.array(SessionSchema),
    schedules: z.array(ScheduleSchema),
    watches: z.array(WatchSchema),
});
export type PipOverview = z.infer<typeof PipOverviewSchema>;

export const ClientMessageSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("sync"),
        sinceSeq: z.number().int().nonnegative(),
    }),
    z.object({
        type: z.literal("subscribe"),
        target: SubscriptionTargetSchema,
    }),
    z.object({
        type: z.literal("unsubscribe"),
        target: SubscriptionTargetSchema,
    }),
    z.object({
        type: z.literal("ping"),
    }),
    z.object({
        type: z.literal("pong"),
    }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
