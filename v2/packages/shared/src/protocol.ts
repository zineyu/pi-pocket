import { z } from "zod";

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

export const FeatureDescriptorSchema = z.object({
    id: z.string(),
    title: z.string(),
    description: z.string(),
    enabled: z.boolean(),
});
export type FeatureDescriptor = z.infer<typeof FeatureDescriptorSchema>;

export const SettingsSchema = z.object({
    theme: ThemeIdSchema,
    features: z.record(z.string(), z.boolean()),
    defaultModel: ModelSpecSchema.nullable(),
    limitWaitHours: z.number().int().min(0).max(168),
    autoCompactDefaults: AutoCompactDefaultsSchema,
});
export type Settings = z.infer<typeof SettingsSchema>;

export const PatchSettingsSchema = z.object({
    theme: ThemeIdSchema.optional(),
    features: z.record(z.string(), z.boolean()).optional(),
    defaultModel: ModelSpecSchema.nullable().optional(),
    limitWaitHours: z.number().int().min(0).max(168).optional(),
    autoCompactDefaults: AutoCompactDefaultsSchema.partial().optional(),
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

export const SessionSchema = z.object({
    id: z.string(),
    title: z.string(),
    cwd: z.string(),
    archived: z.boolean(),
    modelSpec: z.string().nullable(),
    thinkingLevel: z.string().nullable(),
    systemInstructions: z.string().nullable(),
    forkedFromSessionId: z.string().nullable(),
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
});
export type CreateSession = z.infer<typeof CreateSessionSchema>;

export const PatchSessionSchema = z.object({
    title: z.string().trim().min(1).max(200).optional(),
    archived: z.boolean().optional(),
    modelSpec: z.string().trim().min(1).max(200).nullable().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().optional(),
    systemInstructions: z.string().max(100_000).nullable().optional(),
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

export const BootstrapSchema = z.object({
    version: z.string(),
    features: z.array(FeatureDescriptorSchema),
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

export const ServerEventSchema = z.discriminatedUnion("type", [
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
