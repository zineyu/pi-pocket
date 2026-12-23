import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import WebSocket from "ws";
import { defang, wrapFencedBlock, type ServerEvent } from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";

const servers: PocketServer[] = [];

function startServer() {
    const server = createPocketServer({ dbPath: ":memory:" });

    servers.push(server);

    return server;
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
});

describe("pi-pocket v2 server scaffold", () => {
    test("health, bootstrap, and settings patch persist in SQLite", async () => {
        const server = startServer();
        const health = await server.app.request("/api/health");

        assert.equal(health.status, 200);
        assert.deepEqual(await health.json(), { ok: true, version: "0.1.0" });

        const patch = await server.app.request("/api/settings", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ theme: "lantern", features: { voice: true } }),
        });

        assert.equal(patch.status, 200);
        const patched = (await patch.json()) as {
            theme: string;
            features: Record<string, boolean>;
        };

        assert.equal(patched.theme, "lantern");
        assert.equal(patched.features.voice, true);

        const bootstrap = await server.app.request("/api/bootstrap");
        const body = (await bootstrap.json()) as {
            settings: { theme: string; features: Record<string, boolean> };
            latestSeq: number;
        };

        assert.equal(body.settings.theme, "lantern");
        assert.equal(body.latestSeq, 1);
    });

    test("sessions CRUD and unified AppError JSON responses", async () => {
        const server = startServer();
        const bad = await server.app.request("/api/sessions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "" }),
        });

        assert.equal(bad.status, 400);
        assert.equal(((await bad.json()) as { error: { code: string } }).error.code, "invalid");

        const createdRes = await server.app.request("/api/sessions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "First session", cwd: "/tmp" }),
        });

        assert.equal(createdRes.status, 201);
        const created = (await createdRes.json()) as { id: string; title: string };

        const updatedRes = await server.app.request(`/api/sessions/${created.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: "Renamed", archived: true }),
        });

        assert.equal(updatedRes.status, 200);
        assert.equal(((await updatedRes.json()) as { title: string }).title, "Renamed");

        const missing = await server.app.request("/api/sessions/does-not-exist", {
            method: "DELETE",
        });

        assert.equal(missing.status, 404);
        assert.equal(
            ((await missing.json()) as { error: { code: string } }).error.code,
            "not_found",
        );
    });

    test("WebSocket broadcasts monotonic seq and replays missed events on reconnect", async () => {
        const server = startServer();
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
        const a = startServer();
        const b = startServer();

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
