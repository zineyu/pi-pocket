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

export const SessionSchema = z.object({
    id: z.string(),
    title: z.string(),
    cwd: z.string(),
    archived: z.boolean(),
    createdAt: z.number(),
    updatedAt: z.number(),
});
export type Session = z.infer<typeof SessionSchema>;

export const CreateSessionSchema = z.object({
    title: z.string().trim().min(1).max(200),
    cwd: z.string().trim().min(1).max(1024).default("."),
});
export type CreateSession = z.infer<typeof CreateSessionSchema>;

export const PatchSessionSchema = z.object({
    title: z.string().trim().min(1).max(200).optional(),
    archived: z.boolean().optional(),
});
export type PatchSession = z.infer<typeof PatchSessionSchema>;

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
