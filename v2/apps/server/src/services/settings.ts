import type { DatabaseSync } from "node:sqlite";
import {
    DEFAULT_AUTO_COMPACT_DEFAULTS,
    DEFAULT_LIMIT_WAIT_HOURS,
    DEFAULT_THEME,
    type PatchSettings,
    type Settings,
    SettingsSchema,
} from "@pi-pocket/shared";
import { FEATURES } from "../features/registry.ts";

const SETTINGS_KEY = "app.settings";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultSettings(): Settings {
    return {
        theme: DEFAULT_THEME,
        features: Object.fromEntries(
            FEATURES.map((feature) => [feature.id, feature.defaultEnabled]),
        ),
        defaultModel: null,
        limitWaitHours: DEFAULT_LIMIT_WAIT_HOURS,
        autoCompactDefaults: { ...DEFAULT_AUTO_COMPACT_DEFAULTS },
        subagentModels: [],
    };
}

export class SettingsService {
    readonly #db: DatabaseSync;
    readonly #onUpdate: (settings: Settings) => void;

    constructor(db: DatabaseSync, onUpdate: (settings: Settings) => void) {
        this.#db = db;
        this.#onUpdate = onUpdate;
    }

    get(): Settings {
        const defaults = defaultSettings();
        const row = this.#db
            .prepare("SELECT value_json FROM settings WHERE key = ?")
            .get(SETTINGS_KEY) as { value_json: string } | undefined;

        if (!row) {
            return defaults;
        }

        let raw: unknown;

        try {
            raw = JSON.parse(row.value_json);
        } catch {
            return defaults;
        }

        const stored = isRecord(raw) ? raw : {};
        const storedCompact = isRecord(stored.autoCompactDefaults)
            ? stored.autoCompactDefaults
            : {};
        const parsed = SettingsSchema.safeParse({
            ...defaults,
            ...stored,
            autoCompactDefaults: { ...defaults.autoCompactDefaults, ...storedCompact },
        });

        if (!parsed.success) {
            return defaults;
        }

        return {
            ...parsed.data,
            features: { ...defaults.features, ...parsed.data.features },
        };
    }

    patch(input: PatchSettings): Settings {
        const current = this.get();
        const next: Settings = SettingsSchema.parse({
            theme: input.theme ?? current.theme,
            features: input.features
                ? { ...current.features, ...input.features }
                : current.features,
            defaultModel:
                input.defaultModel !== undefined ? input.defaultModel : current.defaultModel,
            limitWaitHours: input.limitWaitHours ?? current.limitWaitHours,
            autoCompactDefaults: input.autoCompactDefaults
                ? { ...current.autoCompactDefaults, ...input.autoCompactDefaults }
                : current.autoCompactDefaults,
            subagentModels:
                input.subagentModels !== undefined ? input.subagentModels : current.subagentModels,
        });

        this.#db
            .prepare(
                `INSERT INTO settings (key, value_json, updated_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET
                     value_json = excluded.value_json,
                     updated_at = excluded.updated_at`,
            )
            .run(SETTINGS_KEY, JSON.stringify(next), Date.now());

        this.#onUpdate(next);

        return next;
    }
}
