import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AuthEvent, AuthInteraction, AuthPrompt, Provider } from "@earendil-works/pi-ai";
import {
    AppError,
    CustomProviderSchema,
    UsageWindowSchema,
    type AuthFlowState,
    type CustomProvider,
    type CustomProviderApi,
    type ProviderInfo,
    type ProviderUsage,
    type UsageRefreshResult,
    type UsageSnapshot,
    type UsageWindow,
} from "@pi-pocket/shared";
import type { UpdateCustomProvider, CreateCustomProvider } from "@pi-pocket/shared";
import type { LimitGate } from "./limit-gate.ts";
import { PocketModelRuntime } from "./runtime.ts";

const BUILTIN_PROVIDERS = new Set(["openai", "anthropic"]);

type FlowStatus = AuthFlowState["status"];

interface AuthFlow {
    flowId: string;
    providerId: string;
    type: "api_key" | "oauth";
    status: FlowStatus;
    prompt: AuthFlowState["prompt"];
    notice: string | null;
    error: string | null;
    controller: AbortController;
    resolvePrompt?: (value: string) => void;
    rejectPrompt?: (error: unknown) => void;
}

interface StoredProvider {
    id: string;
    name: string;
    baseUrl: string;
    api: CustomProviderApi;
    apiKey?: string;
    models: string[];
}

interface StoredUsageRow {
    provider: string;
    windows_json: string;
    updated_at: number;
}

export interface ProvidersOptions {
    db: DatabaseSync;
    nativeProviders?: readonly Provider[];
    now?: () => number;
    limits?: LimitGate;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function normalizePrompt(prompt: AuthPrompt): NonNullable<AuthFlowState["prompt"]> {
    const id = randomUUID();
    const base = { id, type: prompt.type, message: prompt.message };

    if (prompt.type === "select") {
        return {
            ...base,
            options: prompt.options.map((option) => ({
                id: option.id,
                label: option.label,
                ...(option.description === undefined ? {} : { description: option.description }),
            })),
        };
    }

    return {
        ...base,
        ...(prompt.placeholder === undefined ? {} : { placeholder: prompt.placeholder }),
    };
}

function describeEvent(event: AuthEvent): string {
    switch (event.type) {
        case "info":
            return event.links?.length
                ? `${event.message} (${event.links.map((link) => link.url).join(", ")})`
                : event.message;
        case "auth_url":
            return event.instructions ? `${event.instructions} ${event.url}` : event.url;
        case "device_code":
            return `Enter code ${event.userCode} at ${event.verificationUri}`;
        case "progress":
            return event.message;
    }
}

export class ProvidersService {
    #db: DatabaseSync;
    #nativeProviders: readonly Provider[];
    #runtimePromise: Promise<PocketModelRuntime> | undefined;
    #now: () => number;
    #limits: LimitGate | undefined;
    #flows = new Map<string, AuthFlow>();

    constructor(options: ProvidersOptions) {
        this.#db = options.db;
        this.#nativeProviders = options.nativeProviders ?? [];
        this.#now = options.now ?? (() => Date.now());
        this.#limits = options.limits;
    }

    /** The shared runtime, with stored custom providers registered and all state in SQLite. */
    runtime(): Promise<PocketModelRuntime> {
        this.#runtimePromise ??= (async () => {
            const runtime = new PocketModelRuntime({
                db: this.#db,
                now: this.#now,
                providers: this.#nativeProviders,
            });

            for (const row of this.#customRows()) {
                try {
                    this.#registerCustom(runtime, this.#parseConfig(row));
                } catch {
                    // A broken stored provider must not keep the runtime from starting.
                }
            }

            try {
                await runtime.refresh({ allowNetwork: false });
            } catch {
                // Stored credential status must not keep the runtime from starting.
            }

            return runtime;
        })();

        return this.#runtimePromise;
    }

    async #visibleProviders(runtime: PocketModelRuntime): Promise<Provider[]> {
        const custom = new Set(this.#customRows().map((row) => row.id));
        const providers = runtime.getProviders();
        const checks = await Promise.all(
            providers.map(async (provider) => {
                if (BUILTIN_PROVIDERS.has(provider.id) || custom.has(provider.id)) {
                    return provider;
                }

                return (await runtime.authStatus(provider.id)) === undefined ? undefined : provider;
            }),
        );

        return checks.filter((provider): provider is Provider => provider !== undefined);
    }

    #isVisible(runtime: PocketModelRuntime, providerId: string): boolean {
        return runtime.getProvider(providerId) !== undefined;
    }

    async list(): Promise<ProviderInfo[]> {
        const runtime = await this.runtime();
        const custom = new Set(this.#customRows().map((row) => row.id));
        const providers = await this.#visibleProviders(runtime);
        const rows = await Promise.all(
            providers.map(async (provider) => {
                const auth = await runtime.authStatus(provider.id);
                const isCustom = custom.has(provider.id);
                const configured = isCustom || auth !== undefined;
                const models = configured ? runtime.getModels(provider.id) : [];

                return {
                    configured,
                    name: provider.name,
                    info: {
                        id: provider.id,
                        name: provider.name,
                        configured: auth !== undefined,
                        source: isCustom ? null : (auth?.source ?? null),
                        label: null,
                        apiKey:
                            !isCustom &&
                            provider.auth.apiKey !== undefined &&
                            provider.auth.apiKey.login !== undefined,
                        oauth: provider.auth.oauth?.name ?? null,
                        custom: isCustom,
                        models: models.map((model) => ({
                            id: model.id,
                            name: model.name,
                            reasoning: model.reasoning,
                        })),
                    },
                };
            }),
        );

        rows.sort(
            (left, right) =>
                Number(right.configured) - Number(left.configured) ||
                left.name.localeCompare(right.name),
        );

        return rows.map((row) => row.info);
    }

    async startLogin(providerId: string, type: "api_key" | "oauth"): Promise<AuthFlowState> {
        const runtime = await this.runtime();
        const provider = runtime.getProvider(providerId);

        if (provider === undefined || !this.#isVisible(runtime, providerId)) {
            throw new AppError("not_found", `Unknown provider: ${providerId}`);
        }

        if (type === "api_key" && provider.auth.apiKey === undefined) {
            throw new AppError("invalid", `${provider.name} has no API key login`);
        }

        if (type === "oauth" && provider.auth.oauth === undefined) {
            throw new AppError("invalid", `${provider.name} has no OAuth login`);
        }

        const flow: AuthFlow = {
            flowId: randomUUID(),
            providerId,
            type,
            status: "pending",
            prompt: null,
            notice: null,
            error: null,
            controller: new AbortController(),
        };
        this.#flows.set(flow.flowId, flow);

        const interaction: AuthInteraction = {
            signal: flow.controller.signal,
            prompt: (prompt) => {
                return new Promise<string>((resolve, reject) => {
                    if (flow.status !== "pending" || flow.controller.signal.aborted) {
                        reject(new Error("Login cancelled"));
                        return;
                    }

                    const normalized = normalizePrompt(prompt);

                    flow.prompt = normalized;
                    flow.resolvePrompt = resolve;
                    flow.rejectPrompt = reject;

                    prompt.signal?.addEventListener(
                        "abort",
                        () => {
                            if (flow.prompt?.id !== normalized.id) {
                                return;
                            }

                            flow.prompt = null;
                            flow.resolvePrompt = undefined;
                            flow.rejectPrompt = undefined;
                            reject(prompt.signal?.reason ?? new Error("Prompt cancelled"));
                        },
                        { once: true },
                    );
                });
            },
            notify: (event) => {
                flow.notice = describeEvent(event);
            },
        };

        void runtime.login(providerId, type, interaction, { getDeviceId: () => "pi-pocket" }).then(
            () => {
                if (flow.status === "pending") {
                    flow.status = "completed";
                    flow.prompt = null;
                    flow.resolvePrompt = undefined;
                    flow.rejectPrompt = undefined;
                    this.#limits?.reset(providerId);
                }
            },
            (error: unknown) => {
                if (flow.status === "pending") {
                    flow.status = "failed";
                    flow.error = errorMessage(error);
                    flow.prompt = null;
                    flow.resolvePrompt = undefined;
                    flow.rejectPrompt = undefined;
                }
            },
        );

        await Promise.resolve();

        return this.#snapshot(flow);
    }

    #flow(flowId: string): AuthFlow {
        const flow = this.#flows.get(flowId);

        if (flow === undefined) {
            throw new AppError("not_found", "Login flow not found");
        }

        return flow;
    }

    pollLogin(flowId: string): AuthFlowState {
        return this.#snapshot(this.#flow(flowId));
    }

    respondLogin(flowId: string, body: { promptId?: string; value?: string }): AuthFlowState {
        const flow = this.#flow(flowId);

        if (flow.status !== "pending") {
            throw new AppError("conflict", "Login flow is no longer waiting for input");
        }

        if (flow.prompt === null || flow.resolvePrompt === undefined) {
            throw new AppError("conflict", "No prompt is waiting for input");
        }

        if (body.promptId !== undefined && body.promptId !== flow.prompt.id) {
            throw new AppError("conflict", "Prompt has changed");
        }

        const resolve = flow.resolvePrompt;

        flow.prompt = null;
        flow.resolvePrompt = undefined;
        flow.rejectPrompt = undefined;
        resolve(body.value ?? "");

        return this.#snapshot(flow);
    }

    cancelLogin(flowId: string): AuthFlowState {
        const flow = this.#flow(flowId);

        if (flow.status === "pending") {
            flow.status = "cancelled";
            flow.prompt = null;
            flow.controller.abort();
            flow.rejectPrompt?.(new Error("Login cancelled"));
            flow.resolvePrompt = undefined;
            flow.rejectPrompt = undefined;
        }

        return this.#snapshot(flow);
    }

    async logout(providerId: string): Promise<void> {
        const runtime = await this.runtime();

        if (
            runtime.getProvider(providerId) === undefined ||
            !this.#isVisible(runtime, providerId) ||
            this.#getCustomRow(providerId) !== undefined
        ) {
            throw new AppError("not_found", `Unknown provider: ${providerId}`);
        }

        await runtime.logout(providerId);
        this.#limits?.reset(providerId);
        this.#db.prepare("DELETE FROM provider_usage WHERE provider = ?").run(providerId);
    }

    #snapshot(flow: AuthFlow): AuthFlowState {
        return {
            flowId: flow.flowId,
            providerId: flow.providerId,
            type: flow.type,
            status: flow.status,
            prompt: flow.prompt,
            notice: flow.notice,
            error: flow.error,
        };
    }

    listCustom(): CustomProvider[] {
        return this.#customRows().map((row) => this.#publicConfig(this.#parseConfig(row)));
    }

    async createCustom(input: CreateCustomProvider): Promise<CustomProvider> {
        const runtime = await this.runtime();
        let id = input.id;

        if (id === undefined || id === "") {
            const base =
                input.name
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, "-")
                    .replace(/^-+|-+$/g, "")
                    .slice(0, 40) || "provider";
            id = base;

            for (
                let suffix = 2;
                this.#getCustomRow(id) !== undefined || runtime.getProvider(id) !== undefined;
                suffix += 1
            ) {
                id = `${base}-${suffix}`;
            }
        }

        if (this.#getCustomRow(id) !== undefined || runtime.getProvider(id) !== undefined) {
            throw new AppError("conflict", `Provider already exists: ${id}`);
        }

        const config: StoredProvider = {
            id,
            name: input.name,
            baseUrl: input.baseUrl,
            api: input.api ?? "openai-completions",
            ...(input.apiKey === undefined || input.apiKey === "" ? {} : { apiKey: input.apiKey }),
            models: input.models,
        };

        this.#saveConfig(config);
        this.#registerCustom(runtime, config);

        return this.#publicConfig(config);
    }

    async updateCustom(id: string, input: UpdateCustomProvider): Promise<CustomProvider> {
        const row = this.#getCustomRow(id);

        if (row === undefined) {
            throw new AppError("not_found", `Unknown custom provider: ${id}`);
        }

        const existing = this.#parseConfig(row);
        const config: StoredProvider = {
            id,
            name: input.name ?? existing.name,
            baseUrl: input.baseUrl ?? existing.baseUrl,
            api: input.api ?? existing.api,
            models: input.models ?? existing.models,
        };
        const apiKey = input.apiKey === undefined ? existing.apiKey : input.apiKey;

        if (apiKey !== undefined && apiKey !== "") {
            config.apiKey = apiKey;
        }

        this.#saveConfig(config);
        this.#registerCustom(await this.runtime(), config);

        return this.#publicConfig(config);
    }

    async deleteCustom(id: string): Promise<void> {
        if (this.#getCustomRow(id) === undefined) {
            throw new AppError("not_found", `Unknown custom provider: ${id}`);
        }

        this.#db.prepare("DELETE FROM custom_providers WHERE id = ?").run(id);
        (await this.runtime()).unregisterProvider(id);
    }

    #customRows(): { id: string; config_json: string }[] {
        return this.#db
            .prepare("SELECT id, config_json FROM custom_providers ORDER BY id")
            .all() as unknown as { id: string; config_json: string }[];
    }

    #getCustomRow(id: string): { id: string; config_json: string } | undefined {
        return this.#db
            .prepare("SELECT id, config_json FROM custom_providers WHERE id = ?")
            .get(id) as { id: string; config_json: string } | undefined;
    }

    #parseConfig(row: { id: string; config_json: string }): StoredProvider {
        const parsed: unknown = JSON.parse(row.config_json);

        if (typeof parsed !== "object" || parsed === null) {
            throw new AppError("internal", "Invalid custom provider config");
        }

        const config = parsed as Partial<StoredProvider>;

        return {
            id: row.id,
            name: typeof config.name === "string" ? config.name : row.id,
            baseUrl: typeof config.baseUrl === "string" ? config.baseUrl : "",
            api: config.api === "openai-responses" ? "openai-responses" : "openai-completions",
            ...(typeof config.apiKey === "string" && config.apiKey !== ""
                ? { apiKey: config.apiKey }
                : {}),
            models: Array.isArray(config.models)
                ? config.models.filter((model): model is string => typeof model === "string")
                : [],
        };
    }

    #saveConfig(config: StoredProvider): void {
        const now = this.#now();

        this.#db
            .prepare(
                `INSERT INTO custom_providers (id, config_json, updated_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                     config_json = excluded.config_json,
                     updated_at = excluded.updated_at`,
            )
            .run(config.id, JSON.stringify(config), now);
    }

    #registerCustom(runtime: PocketModelRuntime, config: StoredProvider): void {
        try {
            runtime.registerProviderConfig(config);
        } catch (error) {
            throw new AppError("invalid", `Could not register provider: ${errorMessage(error)}`);
        }
    }

    #publicConfig(config: StoredProvider): CustomProvider {
        return CustomProviderSchema.parse({
            id: config.id,
            name: config.name,
            baseUrl: config.baseUrl,
            api: config.api,
            hasApiKey: config.apiKey !== undefined && config.apiKey !== "",
            models: config.models,
        });
    }

    recordUsage(provider: string, windows: UsageWindow[], at = this.#now()): void {
        if (windows.length === 0) {
            return;
        }

        const row = this.#db
            .prepare(
                "SELECT provider, windows_json, updated_at FROM provider_usage WHERE provider = ?",
            )
            .get(provider) as StoredUsageRow | undefined;
        const merged = new Map<string, UsageWindow>();

        if (row !== undefined) {
            try {
                const parsed = UsageWindowSchema.array().safeParse(JSON.parse(row.windows_json));

                if (parsed.success) {
                    for (const window of parsed.data) {
                        merged.set(window.id, window);
                    }
                }
            } catch {
                // Replace malformed cached usage with the new windows.
            }
        }

        for (const window of windows) {
            merged.set(window.id, window);
        }

        this.#db
            .prepare(
                `INSERT INTO provider_usage (provider, windows_json, updated_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT(provider) DO UPDATE SET
                     windows_json = excluded.windows_json,
                     updated_at = excluded.updated_at`,
            )
            .run(provider, JSON.stringify([...merged.values()]), at);
    }

    async usage(): Promise<UsageSnapshot> {
        const runtime = await this.runtime();
        const at = this.#now();
        const rows = this.#db
            .prepare("SELECT provider, windows_json, updated_at FROM provider_usage")
            .all() as unknown as StoredUsageRow[];
        const stored = new Map(rows.map((row) => [row.provider, row]));
        const visible = await this.#visibleProviders(runtime);
        const providers: ProviderUsage[] = await Promise.all(
            visible.map(async (provider) => {
                const row = stored.get(provider.id);
                let windows: UsageWindow[] = [];

                if (row !== undefined) {
                    try {
                        const parsed = UsageWindowSchema.array().safeParse(
                            JSON.parse(row.windows_json),
                        );

                        if (parsed.success) {
                            windows = parsed.data;
                        }
                    } catch {
                        // Ignore malformed cached usage.
                    }
                }

                return {
                    provider: provider.id,
                    name: provider.name,
                    kind: (await runtime.isUsingSubscription(provider.id)) ? "subscription" : "key",
                    status: row === undefined ? "no-data" : "reported",
                    asOf: row?.updated_at ?? null,
                    windows,
                    refreshable: false,
                };
            }),
        );

        return { at, providers };
    }

    /** Usage comes from pi-ai model responses and recorded headers; no outbound request is made here. */
    async refreshUsage(): Promise<UsageRefreshResult> {
        const snapshot = await this.usage();

        return { ...snapshot, refreshed: [], failed: [], cooldownMs: 0 };
    }
}
