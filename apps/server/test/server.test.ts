import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import WebSocket from "ws";
import { defang, wrapFencedBlock, type ServerEvent, type Settings } from "@pi-pocket/shared";
import { createPocketServer, type PocketServer, type PocketServerOptions } from "../src/app.ts";

const servers: PocketServer[] = [];
const tempDirs: string[] = [];
const WRITE_HEADERS = { "content-type": "application/json", "x-pocket": "1" };
const CSRF_HEADERS = { "x-pocket": "1" };

async function startServer(
    options: PocketServerOptions = { dbPath: ":memory:" },
): Promise<PocketServer> {
    const server = await createPocketServer(options);

    servers.push(server);

    return server;
}

async function stopServer(server: PocketServer) {
    const index = servers.indexOf(server);

    if (index >= 0) {
        servers.splice(index, 1);
    }

    await server.close();
}

function tempDbPath() {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-settings-"));

    tempDirs.push(dir);

    return join(dir, "pocket.db");
}

function waitForMessages(ws: WebSocket, count: number): Promise<ServerEvent[]> {
    return new Promise((resolve, reject) => {
        const items: ServerEvent[] = [];
        const timer = setTimeout(
            () =>
                reject(new Error(`Timed out waiting for ${count} messages (got ${items.length})`)),
            3000,
        );

        ws.on("message", (raw) => {
            items.push(JSON.parse(String(raw)) as ServerEvent);

            if (items.length >= count) {
                clearTimeout(timer);
                resolve(items);
            }
        });
        ws.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

afterEach(async () => {
    while (servers.length > 0) {
        await servers.pop()!.close();
    }

    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("pi-pocket v2 server scaffold", () => {
    test("health, bootstrap, and settings patch persist in SQLite", async () => {
        const server = await startServer();
        const health = await server.app.request("/api/health");

        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { ok: true, version: "0.1.0" });

        const patch = await server.app.request("/api/settings", {
            method: "PATCH",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ theme: "lantern" }),
        });

        assert.equal(patch.status, 200);
        const patched = (await patch.json()) as Settings;

        assert.equal(patched.theme, "lantern");
        assert.equal("features" in patched, false);

        const bootstrap = await server.app.request("/api/bootstrap");
        const body = (await bootstrap.json()) as {
            settings: Settings;
            latestSeq: number;
        };

        assert.equal(body.settings.theme, "lantern");
        assert.equal("features" in body, false);
        assert.equal("features" in body.settings, false);
        assert.equal(body.latestSeq, 1);
    });

    test("sessions CRUD and unified AppError JSON responses", async () => {
        const server = await startServer();
        const bad = await server.app.request("/api/sessions", {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ title: "" }),
        });

        assert.equal(bad.status, 400);
        assert.equal(((await bad.json()) as { error: { code: string } }).error.code, "invalid");

        const createdRes = await server.app.request("/api/sessions", {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ title: "First session", cwd: "/tmp" }),
        });

        assert.equal(createdRes.status, 201);
        const created = (await createdRes.json()) as { id: string; title: string };

        const updatedRes = await server.app.request(`/api/sessions/${created.id}`, {
            method: "PATCH",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ title: "Renamed", archived: true }),
        });

        assert.equal(updatedRes.status, 200);
        assert.equal(((await updatedRes.json()) as { title: string }).title, "Renamed");

        const missing = await server.app.request("/api/sessions/does-not-exist", {
            method: "DELETE",
            headers: CSRF_HEADERS,
        });

        assert.equal(missing.status, 404);
        assert.equal(
            ((await missing.json()) as { error: { code: string } }).error.code,
            "not_found",
        );
    });

    test("non-GET API requests require X-Pocket while safe methods do not", async () => {
        const server = await startServer();
        const allowedRead = await server.app.request("/api/settings");

        assert.equal(allowedRead.status, 200);

        const blockedPost = await server.app.request("/api/sessions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Blocked" }),
        });

        assert.equal(blockedPost.status, 403);
        assert.equal(
            ((await blockedPost.json()) as { error: { code: string } }).error.code,
            "forbidden",
        );

        const blockedPatch = await server.app.request("/api/settings", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ theme: "lantern" }),
        });

        assert.equal(blockedPatch.status, 403);
        assert.equal(
            ((await (await server.app.request("/api/settings")).json()) as Settings).theme,
            "pocket",
        );

        const allowedWrite = await server.app.request("/api/sessions", {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ title: "Allowed" }),
        });

        assert.equal(allowedWrite.status, 201);
    });

    test("settings defaults, partial patches, and validation", async () => {
        const server = await startServer();
        const defaults = (await (await server.app.request("/api/settings")).json()) as Settings;

        assert.equal(defaults.theme, "pocket");
        assert.equal(defaults.defaultModel, null);
        assert.equal(defaults.limitWaitHours, 6);
        assert.deepEqual(defaults.autoCompactDefaults, {
            enabled: true,
            thresholdTokens: 80_000,
        });
        assert.equal("features" in defaults, false);

        const patch = await server.app.request("/api/settings", {
            method: "PATCH",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                defaultModel: { provider: "openai", modelId: "gpt-5", thinkingLevel: "high" },
                limitWaitHours: 12,
                autoCompactDefaults: { thresholdTokens: 40_000 },
            }),
        });

        assert.equal(patch.status, 200);
        const patched = (await patch.json()) as Settings;

        assert.deepEqual(patched.defaultModel, {
            provider: "openai",
            modelId: "gpt-5",
            thinkingLevel: "high",
        });
        assert.equal(patched.limitWaitHours, 12);
        assert.deepEqual(patched.autoCompactDefaults, {
            enabled: true,
            thresholdTokens: 40_000,
        });

        for (const invalid of [
            { limitWaitHours: -1 },
            { autoCompactDefaults: { thresholdTokens: 0 } },
            { defaultModel: { provider: " ", modelId: "gpt-5" } },
        ]) {
            const response = await server.app.request("/api/settings", {
                method: "PATCH",
                headers: WRITE_HEADERS,
                body: JSON.stringify(invalid),
            });

            assert.equal(response.status, 400);
        }
    });

    test("settings edits persist across server reopen on a real pocket.db file", async () => {
        const dbPath = tempDbPath();
        const first = await startServer({ dbPath });
        const patch = await first.app.request("/api/settings", {
            method: "PATCH",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                theme: "lantern",
                defaultModel: { provider: "anthropic", modelId: "claude-sonnet-4" },
                limitWaitHours: 24,
                autoCompactDefaults: { enabled: false, thresholdTokens: 120_000 },
            }),
        });

        assert.equal(patch.status, 200);
        await stopServer(first);

        const second = await startServer({ dbPath });
        const reopened = (await (await second.app.request("/api/settings")).json()) as Settings;

        assert.equal(reopened.theme, "lantern");
        assert.deepEqual(reopened.defaultModel, {
            provider: "anthropic",
            modelId: "claude-sonnet-4",
        });
        assert.equal(reopened.limitWaitHours, 24);
        assert.deepEqual(reopened.autoCompactDefaults, {
            enabled: false,
            thresholdTokens: 120_000,
        });
        assert.equal("features" in reopened, false);
    });

    test("legacy features field in stored settings is stripped on read", async () => {
        const server = await startServer();

        server.db.sqlite
            .prepare(
                `INSERT INTO settings (key, value_json, updated_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT(key) DO UPDATE SET
                     value_json = excluded.value_json,
                     updated_at = excluded.updated_at`,
            )
            .run(
                "app.settings",
                JSON.stringify({
                    theme: "lantern",
                    defaultModel: null,
                    limitWaitHours: 6,
                    autoCompactDefaults: { enabled: true, thresholdTokens: 80_000 },
                    subagentModels: [],
                    features: { voice: true, memory: false },
                }),
                Date.now(),
            );

        const response = await server.app.request("/api/settings");
        const loaded = (await response.json()) as Settings;

        assert.equal(response.status, 200);
        assert.equal(loaded.theme, "lantern");
        assert.equal("features" in loaded, false);
    });

    test("WebSocket broadcasts monotonic seq and replays missed events on reconnect", async () => {
        const server = await startServer();
        const info = await server.listen(0);
        const ws1 = new WebSocket(`ws://${info.host}:${info.port}/ws`);
        const firstBatch = waitForMessages(ws1, 3);

        await new Promise((resolve) => ws1.once("open", resolve));
        server.sessions.create({ title: "One", cwd: "." });
        server.sessions.create({ title: "Two", cwd: "." });

        const messages = await firstBatch;

        assert.equal(messages[0]?.type, "hello");
        assert.equal(messages[1]?.type, "session.created");
        assert.equal(messages[1]?.seq, 1);
        assert.equal(messages[2]?.seq, 2);
        ws1.close();

        server.sessions.create({ title: "Three", cwd: "." });

        const ws2 = new WebSocket(`ws://${info.host}:${info.port}/ws?sinceSeq=1`);
        const replayBatch = waitForMessages(ws2, 3);
        const replayed = await replayBatch;

        assert.equal(replayed[0]?.type, "hello");
        assert.deepEqual(
            replayed.slice(1).map((event) => event.seq),
            [2, 3],
        );
        ws2.close();
    });

    test("dual server instances stay fully isolated in one process", async () => {
        const a = await startServer();
        const b = await startServer();

        a.sessions.create({ title: "Only in A", cwd: "." });
        a.settings.patch({ theme: "lantern" });

        assert.equal(a.sessions.list().length, 1);
        assert.equal(b.sessions.list().length, 0);
        assert.equal(b.settings.get().theme, "pocket");
    });

    test("shared fence helpers escape embedded closing tags", () => {
        const raw = "hello </github-event> world";

        assert.ok(!defang(raw).includes("</github-event>"));
        assert.ok(wrapFencedBlock("github-event", { repo: 'a"b' }, raw).includes('repo="a b"'));
    });
});
