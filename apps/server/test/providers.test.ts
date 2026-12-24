import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    AuthFlowStateSchema,
    CustomProviderSchema,
    ProviderInfoSchema,
    UsageRefreshResultSchema,
    UsageSnapshotSchema,
    type AuthFlowState,
} from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";

const servers: PocketServer[] = [];
const dirs: string[] = [];
const WRITE_HEADERS = { "content-type": "application/json", "x-pocket": "1" };

afterEach(async () => {
    for (const server of servers.splice(0)) {
        await server.close();
    }

    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    what: string,
): Promise<T> {
    const deadline = Date.now() + 4000;

    for (;;) {
        const value = await read();

        if (done(value)) {
            return value;
        }

        if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for ${what}`);
        }

        await delay(10);
    }
}

async function makeRuntime(authPath?: string): Promise<ModelRuntime> {
    let path = authPath;

    if (path === undefined) {
        const dir = mkdtempSync(join(tmpdir(), "pi-pocket-runtime-"));

        dirs.push(dir);
        path = join(dir, "auth.json");
    }

    return ModelRuntime.create({
        refreshOnCreate: false,
        modelsPath: null,
        authPath: path,
    });
}

async function startServer(
    options: { now?: () => number; runtime?: ModelRuntime } = {},
): Promise<PocketServer> {
    const runtime = options.runtime ?? (await makeRuntime());
    const server = createPocketServer({
        dbPath: ":memory:",
        modelRuntime: runtime,
        now: options.now,
    });

    servers.push(server);

    return server;
}

async function jsonRequest(
    server: PocketServer,
    method: string,
    path: string,
    body?: unknown,
): Promise<Response> {
    return server.app.request(`http://localhost${path}`, {
        method,
        headers: method === "GET" ? undefined : WRITE_HEADERS,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
}

describe("Providers and usage API", () => {
    test("lists providers with models only for configured or custom ones and manages CRUD", async () => {
        const server = await startServer();
        const providersResponse = await server.app.request("http://localhost/api/providers");

        assert.equal(providersResponse.status, 200);

        const providers = ProviderInfoSchema.array().parse(await providersResponse.json());

        assert.ok(providers.some((provider) => provider.id === "anthropic"));
        assert.ok(providers.some((provider) => provider.id === "openai"));
        assert.ok(providers.every((provider) => Array.isArray(provider.models)));
        assert.ok(providers.every((provider) => provider.custom === false));
        assert.ok(providers.every((provider) => provider.configured === false));
        assert.ok(providers.every((provider) => provider.models.length === 0));

        const createdResponse = await jsonRequest(server, "POST", "/api/custom-providers", {
            id: "local-faux",
            name: "Local Faux",
            baseUrl: "http://127.0.0.1:9999/v1",
            api: "openai-responses",
            apiKey: "test-key",
            models: ["faux-a", "faux-b"],
        });

        assert.equal(createdResponse.status, 201);
        const created = CustomProviderSchema.parse(await createdResponse.json());

        assert.equal(created.id, "local-faux");
        assert.equal(created.api, "openai-responses");
        assert.equal(created.hasApiKey, true);
        assert.deepEqual(created.models, ["faux-a", "faux-b"]);

        const listResponse = await server.app.request("http://localhost/api/providers");
        const listed = ProviderInfoSchema.array().parse(await listResponse.json());
        const custom = listed.find((provider) => provider.id === "local-faux");

        assert.ok(custom);
        assert.equal(custom.custom, true);
        assert.equal(custom.apiKey, false);
        assert.equal(custom.oauth, null);
        assert.equal("baseUrl" in custom, false);
        assert.deepEqual(
            custom.models.map((model) => model.id),
            ["faux-a", "faux-b"],
        );

        const updatedResponse = await jsonRequest(
            server,
            "PUT",
            "/api/custom-providers/local-faux",
            { name: "Renamed Faux", api: "openai-completions", models: ["faux-c"] },
        );

        assert.equal(updatedResponse.status, 200);
        const updated = CustomProviderSchema.parse(await updatedResponse.json());

        assert.equal(updated.name, "Renamed Faux");
        assert.equal(updated.api, "openai-completions");
        assert.equal(updated.hasApiKey, true);
        assert.deepEqual(updated.models, ["faux-c"]);

        const duplicateResponse = await jsonRequest(server, "POST", "/api/custom-providers", {
            id: "local-faux",
            name: "Duplicate",
            baseUrl: "http://127.0.0.1:9999/v1",
        });

        assert.equal(duplicateResponse.status, 409);

        const deletedResponse = await jsonRequest(
            server,
            "DELETE",
            "/api/custom-providers/local-faux",
        );

        assert.equal(deletedResponse.status, 200);
        assert.deepEqual(await deletedResponse.json(), { ok: true });

        const missingResponse = await jsonRequest(
            server,
            "PUT",
            "/api/custom-providers/local-faux",
            { name: "Gone" },
        );

        assert.equal(missingResponse.status, 404);
    });

    test("runs an API key login flow with poll, respond, and cancel", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pi-pocket-auth-"));

        dirs.push(dir);
        const runtime = await makeRuntime(join(dir, "auth.json"));
        const server = await startServer({ runtime });
        const startResponse = await jsonRequest(server, "POST", "/api/providers/anthropic/login", {
            type: "api_key",
        });

        assert.equal(startResponse.status, 200);
        let flow = AuthFlowStateSchema.parse(await startResponse.json());

        assert.equal(flow.providerId, "anthropic");
        assert.equal(flow.type, "api_key");

        flow = await waitFor(
            async () => {
                const response = await jsonRequest(
                    server,
                    "POST",
                    `/api/auth/flows/${flow.flowId}/poll`,
                    {},
                );

                return AuthFlowStateSchema.parse(await response.json());
            },
            (value) => value.prompt !== null || value.status !== "pending",
            "api key prompt",
        );

        assert.equal(flow.status, "pending");
        assert.ok(flow.prompt);
        assert.equal(flow.prompt.type, "secret");

        const respondResponse = await jsonRequest(
            server,
            "POST",
            `/api/auth/flows/${flow.flowId}/respond`,
            { promptId: flow.prompt.id, value: "sk-ant-test-key" },
        );

        assert.equal(respondResponse.status, 200);
        assert.equal(AuthFlowStateSchema.parse(await respondResponse.json()).prompt, null);

        flow = await waitFor(
            async () => {
                const response = await jsonRequest(
                    server,
                    "POST",
                    `/api/auth/flows/${flow.flowId}/poll`,
                    {},
                );

                return AuthFlowStateSchema.parse(await response.json());
            },
            (value) => value.status !== "pending",
            "login completion",
        );

        assert.equal(flow.status, "completed");
        assert.equal(flow.error, null);

        const listResponse = await server.app.request("http://localhost/api/providers");
        const listed = ProviderInfoSchema.array().parse(await listResponse.json());
        const anthropic = listed.find((provider) => provider.id === "anthropic")!;

        assert.equal(anthropic.configured, true);
        assert.ok(anthropic.models.length > 0);

        const hiddenLogin = await jsonRequest(
            server,
            "POST",
            "/api/providers/does-not-exist/login",
            {
                type: "api_key",
            },
        );

        assert.equal(hiddenLogin.status, 404);

        const cancelStart = await jsonRequest(server, "POST", "/api/providers/anthropic/login", {
            type: "api_key",
        });
        const cancelFlow = AuthFlowStateSchema.parse(await cancelStart.json());
        const cancelled = await waitFor(
            () => server.providers.pollLogin(cancelFlow.flowId),
            (value) => value.prompt !== null,
            "second api key prompt",
        );
        const cancelResponse = await jsonRequest(
            server,
            "POST",
            `/api/auth/flows/${cancelled.flowId}/cancel`,
            {},
        );

        assert.equal(AuthFlowStateSchema.parse(await cancelResponse.json()).status, "cancelled");

        const unknownAction = await jsonRequest(
            server,
            "POST",
            `/api/auth/flows/${cancelled.flowId}/bogus`,
            {},
        );

        assert.equal(unknownAction.status, 404);

        const logoutResponse = await jsonRequest(server, "POST", "/api/providers/anthropic/logout");

        assert.equal(logoutResponse.status, 200);
        assert.deepEqual(await logoutResponse.json(), { ok: true });

        const afterLogoutResponse = await server.app.request("http://localhost/api/providers");
        const afterLogout = ProviderInfoSchema.array().parse(await afterLogoutResponse.json());
        const loggedOutAnthropic = afterLogout.find((provider) => provider.id === "anthropic")!;

        assert.equal(loggedOutAnthropic.configured, false);
        assert.deepEqual(loggedOutAnthropic.models, []);
    });

    test("usage refresh returns the stored snapshot without outbound requests", async () => {
        const server = await startServer({ now: () => 2_000_000 });
        const createResponse = await jsonRequest(server, "POST", "/api/custom-providers", {
            id: "local-usage",
            name: "Local Usage",
            baseUrl: "http://127.0.0.1:9999/v1",
            apiKey: "secret",
            models: ["faux-a"],
        });

        assert.equal(createResponse.status, 201);
        server.providers.recordUsage(
            "anthropic",
            [
                {
                    id: "5h",
                    tag: "5h",
                    label: "5-hour window",
                    usedPercent: 42,
                    state: "ok",
                    resetAt: 2_100_000,
                },
            ],
            1_900_000,
        );

        const refreshResponse = await jsonRequest(server, "POST", "/api/usage/refresh", {
            providers: ["anthropic", "local-usage"],
        });

        assert.equal(refreshResponse.status, 200);
        const refreshed = UsageRefreshResultSchema.parse(await refreshResponse.json());

        assert.deepEqual(refreshed.refreshed, []);
        assert.deepEqual(refreshed.failed, []);
        assert.equal(refreshed.cooldownMs, 0);
        assert.equal(refreshed.at, 2_000_000);

        const usage = refreshed.providers.find((provider) => provider.provider === "anthropic")!;

        assert.equal(usage.status, "reported");
        assert.equal(usage.windows.length, 1);
        assert.equal(usage.windows[0]!.usedPercent, 42);
        assert.equal(usage.asOf, 1_900_000);

        const custom = refreshed.providers.find((provider) => provider.provider === "local-usage")!;

        assert.equal(custom.refreshable, false);
        assert.equal(custom.status, "no-data");
    });

    test("usage snapshot reports no-data and recorded windows", async () => {
        const server = await startServer();
        const beforeResponse = await server.app.request("http://localhost/api/usage");
        const before = UsageSnapshotSchema.parse(await beforeResponse.json());

        assert.deepEqual(before.providers.map((provider) => provider.provider).sort(), [
            "anthropic",
            "openai",
        ]);

        const anthropic = before.providers.find((provider) => provider.provider === "anthropic")!;
        const openai = before.providers.find((provider) => provider.provider === "openai")!;

        assert.equal(anthropic.status, "no-data");
        assert.equal(anthropic.asOf, null);
        assert.deepEqual(anthropic.windows, []);
        assert.equal(anthropic.refreshable, false);
        assert.equal(openai.refreshable, false);

        server.providers.recordUsage(
            "anthropic",
            [
                {
                    id: "5h",
                    tag: "5h",
                    label: "5-hour window",
                    usedPercent: 30,
                    state: "ok",
                    resetAt: 123456,
                },
            ],
            777,
        );
        const afterResponse = await server.app.request("http://localhost/api/usage");
        const after = UsageSnapshotSchema.parse(await afterResponse.json());
        const recorded = after.providers.find((provider) => provider.provider === "anthropic")!;

        assert.equal(recorded.status, "reported");
        assert.equal(recorded.asOf, 777);
        assert.equal(recorded.windows[0]!.usedPercent, 30);
    });
});
