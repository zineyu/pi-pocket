import type { DatabaseSync } from "node:sqlite";
import {
    createProvider,
    defaultProviderAuthContext,
    type Api,
    type AuthCheck,
    type AuthInteraction,
    type AuthOperationOptions,
    type AuthType,
    type Context,
    type Credential,
    type CredentialInfo,
    type CredentialStore,
    type LoginOptions,
    type Model,
    type Models,
    type ModelsRefreshOptions,
    type ModelsRefreshResult,
    type ModelsSimpleStreamOptions,
    type ModelsStore,
    type ModelsStoreEntry,
    type MutableModels,
    type Provider,
} from "@earendil-works/pi-ai";
import * as openaiCompletionsApi from "@earendil-works/pi-ai/api/openai-completions";
import * as openaiResponsesApi from "@earendil-works/pi-ai/api/openai-responses";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export function parseModelSpec(spec: string | null): { provider: string; modelId: string } | null {
    if (spec === null) {
        return null;
    }

    const slash = spec.indexOf("/");

    if (slash <= 0 || slash >= spec.length - 1) {
        return null;
    }

    return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

interface CredentialRow {
    provider_id: string;
    credential_json: string;
}

interface ModelCatalogRow {
    provider_id: string;
    models_json: string;
    last_modified: number | null;
    checked_at: number | null;
    etag: string | null;
}

function parseCredential(raw: string): Credential {
    const parsed: unknown = JSON.parse(raw);

    if (
        typeof parsed !== "object" ||
        parsed === null ||
        ((parsed as { type?: unknown }).type !== "api_key" &&
            (parsed as { type?: unknown }).type !== "oauth")
    ) {
        throw new Error("Stored provider credential is invalid");
    }

    return parsed as Credential;
}

/** Provider credentials live in the same SQLite database as all other Pocket state. */
export class SqliteCredentialStore implements CredentialStore {
    readonly #db: DatabaseSync;
    readonly #now: () => number;
    readonly #chains = new Map<string, Promise<unknown>>();

    constructor(db: DatabaseSync, now: () => number = Date.now) {
        this.#db = db;
        this.#now = now;
    }

    async #enqueue<T>(providerId: string, task: () => Promise<T> | T): Promise<T> {
        const previous = this.#chains.get(providerId) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(task);

        this.#chains.set(providerId, next);

        try {
            return await next;
        } finally {
            if (this.#chains.get(providerId) === next) {
                this.#chains.delete(providerId);
            }
        }
    }

    async read(
        providerId: string,
        options?: AuthOperationOptions,
    ): Promise<Credential | undefined> {
        options?.signal?.throwIfAborted();
        const row = this.#db
            .prepare(
                "SELECT provider_id, credential_json FROM provider_credentials WHERE provider_id = ?",
            )
            .get(providerId) as CredentialRow | undefined;

        return row === undefined ? undefined : parseCredential(row.credential_json);
    }

    async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
        options?.signal?.throwIfAborted();
        const rows = this.#db
            .prepare(
                "SELECT provider_id, credential_json FROM provider_credentials ORDER BY provider_id",
            )
            .all() as unknown as CredentialRow[];
        const entries: CredentialInfo[] = [];

        for (const row of rows) {
            let type: CredentialInfo["type"];

            try {
                type = parseCredential(row.credential_json).type;
            } catch {
                continue;
            }

            entries.push({ providerId: row.provider_id, type });
        }

        return entries;
    }

    async modify(
        providerId: string,
        fn: (current: Credential | undefined) => Promise<Credential | undefined>,
        options?: AuthOperationOptions,
    ): Promise<Credential | undefined> {
        options?.signal?.throwIfAborted();

        return this.#enqueue(providerId, async () => {
            options?.signal?.throwIfAborted();
            const current = await this.read(providerId, options);
            const next = await fn(current);

            if (next === undefined) {
                return current;
            }

            this.#db
                .prepare(
                    `INSERT INTO provider_credentials (provider_id, credential_json, updated_at)
                     VALUES (?, ?, ?)
                     ON CONFLICT(provider_id) DO UPDATE SET
                         credential_json = excluded.credential_json,
                         updated_at = excluded.updated_at`,
                )
                .run(providerId, JSON.stringify(next), this.#now());

            return next;
        });
    }

    async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
        options?.signal?.throwIfAborted();

        await this.#enqueue(providerId, () => {
            options?.signal?.throwIfAborted();
            this.#db
                .prepare("DELETE FROM provider_credentials WHERE provider_id = ?")
                .run(providerId);
        });
    }
}

/** Dynamic provider model catalogs are stored in SQLite rather than sidecar JSON files. */
export class SqliteModelsStore implements ModelsStore {
    readonly #db: DatabaseSync;
    readonly #now: () => number;

    constructor(db: DatabaseSync, now: () => number = Date.now) {
        this.#db = db;
        this.#now = now;
    }

    async read(providerId: string): Promise<ModelsStoreEntry | undefined> {
        const row = this.#db
            .prepare(
                `SELECT provider_id, models_json, last_modified, checked_at, etag
                 FROM provider_model_catalogs
                 WHERE provider_id = ?`,
            )
            .get(providerId) as ModelCatalogRow | undefined;

        if (row === undefined) {
            return undefined;
        }

        const models: unknown = JSON.parse(row.models_json);

        if (!Array.isArray(models)) {
            throw new Error("Stored provider model catalog is invalid");
        }

        return {
            models: models as ModelsStoreEntry["models"],
            ...(row.last_modified === null ? {} : { lastModified: row.last_modified }),
            ...(row.checked_at === null ? {} : { checkedAt: row.checked_at }),
            ...(row.etag === null ? {} : { etag: row.etag }),
        };
    }

    async write(providerId: string, entry: ModelsStoreEntry): Promise<void> {
        this.#db
            .prepare(
                `INSERT INTO provider_model_catalogs
                    (provider_id, models_json, last_modified, checked_at, etag, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(provider_id) DO UPDATE SET
                     models_json = excluded.models_json,
                     last_modified = excluded.last_modified,
                     checked_at = excluded.checked_at,
                     etag = excluded.etag,
                     updated_at = excluded.updated_at`,
            )
            .run(
                providerId,
                JSON.stringify(entry.models),
                entry.lastModified ?? null,
                entry.checkedAt ?? null,
                entry.etag ?? null,
                this.#now(),
            );
    }

    async delete(providerId: string): Promise<void> {
        this.#db
            .prepare("DELETE FROM provider_model_catalogs WHERE provider_id = ?")
            .run(providerId);
    }
}

export interface PocketModelRuntimeOptions {
    readonly db: DatabaseSync;
    readonly now?: () => number;
    readonly providers?: readonly Provider[];
}

/** Self-contained model runtime: pi-ai transport plus Pocket-owned SQLite storage. */
export class PocketModelRuntime {
    readonly #credentials: SqliteCredentialStore;
    readonly #models: MutableModels;

    constructor(options: PocketModelRuntimeOptions) {
        const now = options.now ?? Date.now;

        this.#credentials = new SqliteCredentialStore(options.db, now);
        this.#models = builtinModels({
            credentials: this.#credentials,
            modelsStore: new SqliteModelsStore(options.db, now),
            authContext: defaultProviderAuthContext(),
        });

        for (const provider of options.providers ?? []) {
            this.#models.setProvider(provider);
        }
    }

    get models(): Models {
        return this.#models;
    }

    getProviders(): readonly Provider[] {
        return this.#models.getProviders();
    }

    getProvider(id: string): Provider | undefined {
        return this.#models.getProvider(id);
    }

    getModels(provider?: string): readonly Model<Api>[] {
        return this.#models.getModels(provider);
    }

    getModel(provider: string, id: string): Model<Api> | undefined {
        return this.#models.getModel(provider, id);
    }

    registerProviderConfig(config: {
        readonly id: string;
        readonly name: string;
        readonly baseUrl: string;
        readonly apiKey?: string;
        readonly api: "openai-completions" | "openai-responses";
        readonly models: readonly string[];
    }): void {
        const provider = createProvider({
            id: config.id,
            name: config.name,
            baseUrl: config.baseUrl,
            auth: {
                apiKey: {
                    name: "API key",
                    resolve: async () => ({
                        auth: { apiKey: config.apiKey ?? "none" },
                        source: "stored custom provider",
                    }),
                },
            },
            models: config.models.map((id) => ({
                id,
                name: id,
                api: config.api,
                provider: config.id,
                baseUrl: config.baseUrl,
                input: ["text"] as const,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 16_384,
                reasoning: false,
            })),
            api: {
                "openai-completions": openaiCompletionsApi,
                "openai-responses": openaiResponsesApi,
            },
        });

        this.#models.setProvider(provider);
    }

    unregisterProvider(id: string): void {
        this.#models.deleteProvider(id);
    }

    async authStatus(providerId: string): Promise<AuthCheck | undefined> {
        return this.#models.checkAuth(providerId);
    }

    async isUsingSubscription(providerId: string): Promise<boolean> {
        const provider = this.#models.getProvider(providerId);

        if (provider?.auth.oauth?.isSubscription !== true) {
            return false;
        }

        const credential = await this.#credentials.read(providerId);

        return credential?.type === "oauth";
    }

    login(
        providerId: string,
        type: AuthType,
        interaction: AuthInteraction,
        options?: LoginOptions,
    ): Promise<Credential> {
        return this.#models.login(providerId, type, interaction, options);
    }

    logout(providerId: string): Promise<void> {
        return this.#models.logout(providerId);
    }

    refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult> {
        return this.#models.refresh(options);
    }

    streamSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions) {
        return this.#models.streamSimple(model, context, options);
    }
}
