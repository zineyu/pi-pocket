import type { QueueMode } from "@pi-pocket/shared";

export const POCKET_INPUT_ENTRY_KIND = "pocket.input";

export interface PocketInputEntryData {
    readonly requestId: string;
    readonly mode: QueueMode;
    readonly attachments: readonly string[];
    readonly createdAt: number;
}

export function parsePocketInputData(value: unknown): PocketInputEntryData | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
    }

    const data = value as Record<string, unknown>;

    if (
        typeof data.requestId !== "string" ||
        typeof data.mode !== "string" ||
        !Array.isArray(data.attachments) ||
        typeof data.createdAt !== "number"
    ) {
        return undefined;
    }

    return {
        requestId: data.requestId,
        mode: data.mode as QueueMode,
        attachments: data.attachments.filter((item): item is string => typeof item === "string"),
        createdAt: data.createdAt,
    };
}
