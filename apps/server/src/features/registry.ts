import type { FeatureDescriptor } from "@pi-pocket/shared";

export interface FeatureDefinition {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly defaultEnabled: boolean;
}

/** Static built-in feature catalog — replaces v1's dynamic extension-host loader. */
export const FEATURES: readonly FeatureDefinition[] = [
    {
        id: "memory",
        title: "Memory",
        description: "Persistent project and global lessons recalled into conversations.",
        defaultEnabled: true,
    },
    {
        id: "subagents",
        title: "Subagents & Teams",
        description: "Delegated child runs and multi-agent coordination on the Running Board.",
        defaultEnabled: true,
    },
    {
        id: "browser",
        title: "Browser",
        description: "Headless Chromium panel driven over CDP with live binary frame streaming.",
        defaultEnabled: true,
    },
    {
        id: "surfaces",
        title: "Surfaces",
        description: "Interactive A2UI cards embedded directly in conversation transcripts.",
        defaultEnabled: true,
    },
    {
        id: "artifacts",
        title: "Artifacts",
        description: "Versioned HTML/chart/document outputs stored in SQLite.",
        defaultEnabled: true,
    },
    {
        id: "triggers",
        title: "Triggers",
        description: "Schedules, webhooks, and unified GitHub PR/repository watches.",
        defaultEnabled: true,
    },
    {
        id: "voice",
        title: "Voice",
        description: "Optional on-demand local STT/TTS runtimes managed via RuntimeManager.",
        defaultEnabled: false,
    },
    {
        id: "pip",
        title: "PiP Assistant",
        description:
            "Dedicated per-user assistant drawer orchestrating sessions, watches and schedules.",
        defaultEnabled: false,
    },
];

export function resolveFeatures(overrides: Readonly<Record<string, boolean>>): FeatureDescriptor[] {
    return FEATURES.map((feature) => ({
        id: feature.id,
        title: feature.title,
        description: feature.description,
        enabled: overrides[feature.id] ?? feature.defaultEnabled,
    }));
}
