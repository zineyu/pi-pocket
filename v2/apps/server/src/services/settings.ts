import type { DatabaseSync } from "node:sqlite";
import { type PatchSettings, type Settings, SettingsSchema } from "@pi-pocket/shared";
import { FEATURES } from "../features/registry.ts";

const SETTINGS_KEY = "app.settings";

function defaultSettings(): Settings {
    return {
        theme: "pocket",
        features: Object.fromEntries(
            FEATURES.map((feature) => [feature.id, feature.defaultEnabled]),
        ),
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
        const row = this.#db
            .prepare("SELECT value_json FROM settings WHERE key = ?")
            .get(SETTINGS_KEY) as { value_json: string } | undefined;

        if (!row) {
            return defaultSettings();
        }

        const parsed = SettingsSchema.safeParse(JSON.parse(row.value_json));

        if (!parsed.success) {
            return defaultSettings();
        }

        return {
            theme: parsed.data.theme,
            features: { ...defaultSettings().features, ...parsed.data.features },
        };
    }

    patch(input: PatchSettings): Settings {
        const current = this.get();
        const next: Settings = SettingsSchema.parse({
            theme: input.theme ?? current.theme,
            features: input.features
                ? { ...current.features, ...input.features }
                : current.features,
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
