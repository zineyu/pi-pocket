import { z } from "zod";

export const ThemeIdSchema = z.enum(["pocket", "lantern"]);
export type ThemeId = z.infer<typeof ThemeIdSchema>;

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
});
export type Settings = z.infer<typeof SettingsSchema>;

export const PatchSettingsSchema = z.object({
    theme: ThemeIdSchema.optional(),
    features: z.record(z.string(), z.boolean()).optional(),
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
        type: z.literal("ping"),
    }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;

export type PersistedEventType =
    "session.created" | "session.updated" | "session.deleted" | "settings.updated";

export const ClientMessageSchema = z.discriminatedUnion("type", [
    z.object({
        type: z.literal("sync"),
        sinceSeq: z.number().int().nonnegative(),
    }),
    z.object({
        type: z.literal("pong"),
    }),
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
