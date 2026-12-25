import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, describe, test } from "vitest";
import WebSocket from "ws";
import { decodeBinaryFrame, type ServerEvent, type Surface } from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import type { BrowserCdp } from "../src/browser/service.ts";

const WRITE_HEADERS = { "content-type": "application/json", "x-pocket": "1" };
const servers: PocketServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
    for (const socket of sockets.splice(0)) {
        socket.terminate();
    }

    for (const server of servers.splice(0).reverse()) {
        await server.close();
    }
});

async function createTestServer(
    options: Parameters<typeof createPocketServer>[0] extends infer T
        ? Partial<Omit<T, "dbPath">>
        : never = {},
) {
    const server = await createPocketServer({
        dbPath: ":memory:",
        ...options,
    });

    servers.push(server);

    return server;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for condition");
        }

        await delay(10);
    }
}

describe("artifacts", () => {
    test("round-trips versions and per-user state with sandboxed no-store download headers", async () => {
        const server = await createTestServer({
            artifacts: { stateRateLimit: 3, stateWindowMs: 60_000 },
        });
        const session = server.sessions.create({ title: "Artifacts", cwd: "." });
        const createResponse = await server.app.request(`/api/sessions/${session.id}/artifacts`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ name: "report.html", content: "<h1>one</h1>" }),
        });

        assert.equal(createResponse.status, 201);
        const created = (await createResponse.json()) as {
            id: string;
            currentVersion: number;
            mime: string;
        };

        assert.equal(created.currentVersion, 1);
        assert.match(created.mime, /text\/html/);

        const versionResponse = await server.app.request(`/api/artifacts/${created.id}/versions`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ content: "<h1>two</h1>" }),
        });

        assert.equal(versionResponse.status, 201);
        assert.equal(
            ((await versionResponse.json()) as { currentVersion: number }).currentVersion,
            2,
        );

        const versions = (await (
            await server.app.request(`/api/artifacts/${created.id}/versions`)
        ).json()) as Array<{ version: number; sha256: string; size: number }>;

        assert.deepEqual(
            versions.map((version) => version.version),
            [1, 2],
        );
        assert.equal(
            versions[0]!.sha256,
            createHash("sha256").update("<h1>one</h1>").digest("hex"),
        );
        assert.equal(versions[1]!.size, 12);

        const download = await server.app.request(`/api/artifacts/${created.id}/download`);

        assert.equal(download.status, 200);
        assert.equal(download.headers.get("cache-control"), "no-store");
        assert.equal(download.headers.get("x-content-type-options"), "nosniff");
        assert.match(download.headers.get("content-security-policy") ?? "", /sandbox/);
        assert.equal(await download.text(), "<h1>two</h1>");

        const oldDownload = await server.app.request(
            `/api/artifacts/${created.id}/download?version=1`,
        );

        assert.equal(await oldDownload.text(), "<h1>one</h1>");

        const putState = await server.app.request(`/api/artifacts/${created.id}/state`, {
            method: "PUT",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                userId: "alice",
                schemaKey: "form-v1",
                value: { checked: true, note: "ok" },
            }),
        });

        assert.equal(putState.status, 200);
        const state = (await putState.json()) as {
            userId: string;
            schemaKey: string;
            value: { checked: boolean; note: string };
        };

        assert.equal(state.userId, "alice");
        assert.equal(state.schemaKey, "form-v1");
        assert.deepEqual(state.value, { checked: true, note: "ok" });

        const readState = await server.app.request(
            `/api/artifacts/${created.id}/state?userId=alice`,
        );

        assert.deepEqual(((await readState.json()) as { value: unknown }).value, {
            checked: true,
            note: "ok",
        });

        const otherUser = (await (
            await server.app.request(`/api/artifacts/${created.id}/state?userId=bob`)
        ).json()) as { value: unknown };

        assert.equal(otherUser.value, null);

        const second = await server.app.request(`/api/artifacts/${created.id}/state`, {
            method: "PUT",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ userId: "alice", value: { n: 2 } }),
        });

        assert.equal(second.status, 200);

        const third = await server.app.request(`/api/artifacts/${created.id}/state`, {
            method: "PUT",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ userId: "alice", value: { n: 3 } }),
        });

        assert.equal(third.status, 200);

        const fourth = await server.app.request(`/api/artifacts/${created.id}/state`, {
            method: "PUT",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ userId: "alice", value: { n: 4 } }),
        });

        assert.equal(fourth.status, 429);

        server.artifacts.remove(created.id);
        const stateCount = server.db.sqlite
            .prepare("SELECT COUNT(*) AS count FROM artifact_state WHERE artifact_id = ?")
            .get(created.id) as { count: number };

        assert.equal(stateCount.count, 0);
    });
});

describe("surfaces", () => {
    const layout = {
        root: "col",
        components: {
            col: { type: "Column", gap: "m", children: ["title", "name", "go"] },
            title: { type: "Text", text: "Hello card", style: "title" },
            name: { type: "TextField", label: "Name", bind: "/name" },
            go: {
                type: "Button",
                label: "Send",
                action: {
                    event: {
                        name: "submit",
                        context: { who: { "@path": "/name" } },
                    },
                },
            },
        },
        data: { name: "Ada" },
    };

    test("optimistic pv actions update data/events and reject stale versions with 409", async () => {
        const server = await createTestServer({
            surfaces: { actionRateLimit: 10, actionWindowMs: 60_000 },
        });
        const session = server.sessions.create({ title: "Surfaces", cwd: "." });
        const createResponse = await server.app.request(`/api/sessions/${session.id}/surfaces`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify(layout),
        });

        assert.equal(createResponse.status, 201);
        const surface = (await createResponse.json()) as Surface;

        assert.equal(surface.pv, 1);
        assert.equal(surface.root, "col");

        const setResponse = await server.app.request(`/api/surfaces/${surface.id}/act`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ pv: surface.pv, set: { "/name": "Grace" } }),
        });

        assert.equal(setResponse.status, 200);
        const afterSet = (await setResponse.json()) as {
            ok: boolean;
            surface: Surface;
            data: Record<string, unknown>;
            pv: number;
        };

        assert.equal(afterSet.ok, true);
        assert.equal(afterSet.pv, 1);
        assert.equal(afterSet.surface.data.name, "Grace");

        const eventResponse = await server.app.request(`/api/surfaces/${surface.id}/act`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ pv: surface.pv, event: "go" }),
        });

        assert.equal(eventResponse.status, 200);
        const afterEvent = (await eventResponse.json()) as {
            event: { name: string; values: Record<string, unknown> };
        };

        assert.equal(afterEvent.event.name, "submit");
        assert.equal(afterEvent.event.values.who, "Grace");

        const stale = await server.app.request(`/api/surfaces/${surface.id}/act`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ pv: 0, set: { "/name": "Linus" } }),
        });

        assert.equal(stale.status, 409);
        assert.equal(((await stale.json()) as { error: { code: string } }).error.code, "conflict");

        const update = await server.app.request(`/api/surfaces/${surface.id}`, {
            method: "PATCH",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ data: { name: "Linus" } }),
        });

        assert.equal(update.status, 200);
        assert.equal(((await update.json()) as Surface).pv, 2);

        const staleAfterUpdate = await server.app.request(`/api/surfaces/${surface.id}/act`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ pv: 1, set: { "/name": "Ken" } }),
        });

        assert.equal(staleAfterUpdate.status, 409);
    });

    test("rate-limits surface action floods with 429", async () => {
        const server = await createTestServer({
            surfaces: { actionRateLimit: 5, actionWindowMs: 60_000 },
        });
        const session = server.sessions.create({ title: "Flood", cwd: "." });
        const surface = (await (
            await server.app.request(`/api/sessions/${session.id}/surfaces`, {
                method: "POST",
                headers: WRITE_HEADERS,
                body: JSON.stringify(layout),
            })
        ).json()) as Surface;
        const statuses: number[] = [];

        for (let index = 0; index < 6; index += 1) {
            const response = await server.app.request(`/api/surfaces/${surface.id}/act`, {
                method: "POST",
                headers: WRITE_HEADERS,
                body: JSON.stringify({
                    pv: surface.pv,
                    set: { "/name": `user-${index}` },
                }),
            });

            statuses.push(response.status);
        }

        assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
    });

    test("rejects invalid component expressions with 400", async () => {
        const server = await createTestServer();
        const session = server.sessions.create({ title: "Invalid", cwd: "." });
        const response = await server.app.request(`/api/sessions/${session.id}/surfaces`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                root: "c1",
                components: {
                    c1: { type: "Text", text: { "@call": "eval", args: { code: "1" } } },
                },
                data: {},
            }),
        });

        assert.equal(response.status, 400);
    });
});

describe("browser CDP panel", () => {
    class FakeCdp implements BrowserCdp {
        title = "Fake page";
        readonly calls: string[] = [];
        consoleListener?: (entry: { level: string; text: string }) => void;
        closed = false;
        viewport?: { width: number; height: number; scale: number; mobile: boolean };

        async navigate(url: string): Promise<void> {
            this.calls.push(`navigate:${url}`);
        }

        async setViewport(viewport: {
            width: number;
            height: number;
            scale: number;
            mobile: boolean;
        }): Promise<void> {
            this.viewport = viewport;
            this.calls.push(`viewport:${viewport.width}x${viewport.height}`);
        }

        async click(x: number, y: number, button?: string): Promise<void> {
            this.calls.push(`click:${x},${y},${button ?? "left"}`);
        }

        async key(input: { key?: string; text?: string }): Promise<void> {
            this.calls.push(`key:${input.key ?? ""}:${input.text ?? ""}`);
        }

        onConsole(listener: (entry: { level: string; text: string }) => void): void {
            this.consoleListener = listener;
        }

        async captureScreenshot(): Promise<Uint8Array> {
            return Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
        }

        async close(): Promise<void> {
            this.closed = true;
        }

        emitConsole(level: string, text: string): void {
            this.consoleListener?.({ level, text });
        }
    }

    test("streams JPEG frames over the binary WS channel and forwards input/navigation", async () => {
        const fake = new FakeCdp();
        const server = await createTestServer({
            browser: { cdp: fake, frameIntervalMs: 0 },
        });
        const session = server.sessions.create({ title: "Browser", cwd: "." });
        const info = await server.listen(0);
        const socket = new WebSocket(`ws://${info.host}:${info.port}/ws`);
        const frames: Array<{ channelId: number; streamId: number; payload: Uint8Array }> = [];
        const events: ServerEvent[] = [];

        sockets.push(socket);
        socket.on("message", (raw, isBinary) => {
            if (!isBinary) {
                events.push(JSON.parse(String(raw)) as ServerEvent);

                return;
            }

            const data = Array.isArray(raw)
                ? Buffer.concat(raw)
                : Buffer.isBuffer(raw)
                  ? raw
                  : Buffer.from(raw as ArrayBuffer);
            const frame = decodeBinaryFrame(new Uint8Array(data));

            if (frame !== null) {
                frames.push(frame);
            }
        });
        await new Promise<void>((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        });

        const openResponse = await server.app.request(`/api/sessions/${session.id}/browser/open`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                url: "http://localhost:3000/demo",
                viewport: "mobile",
            }),
        });

        assert.equal(openResponse.status, 200);
        const opened = (await openResponse.json()) as {
            active: boolean;
            streamId: number;
            url: string;
            viewport: { width: number; height: number; mobile: boolean };
        };

        assert.equal(opened.active, true);
        assert.equal(opened.url, "http://localhost:3000/demo");
        assert.equal(opened.viewport.width, 390);
        assert.equal(opened.viewport.mobile, true);

        await waitFor(() =>
            events.some(
                (event) =>
                    event.type === "browser.updated" &&
                    event.state.sessionId === session.id &&
                    event.state.active &&
                    event.state.url === "http://localhost:3000/demo",
            ),
        );

        const clickResponse = await server.app.request(
            `/api/sessions/${session.id}/browser/click`,
            {
                method: "POST",
                headers: WRITE_HEADERS,
                body: JSON.stringify({ x: 12, y: 34 }),
            },
        );

        assert.equal(clickResponse.status, 200);

        const keyResponse = await server.app.request(`/api/sessions/${session.id}/browser/key`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ text: "hi", key: "Enter" }),
        });

        assert.equal(keyResponse.status, 200);
        fake.emitConsole("info", "hello console");
        const consoleResponse = await server.app.request(
            `/api/sessions/${session.id}/browser/console`,
        );
        const entries = (await consoleResponse.json()) as Array<{ level: string; text: string }>;

        assert.equal(
            entries.some((entry) => entry.text === "hello console"),
            true,
        );
        await waitFor(() =>
            events.some(
                (event) =>
                    event.type === "browser.updated" &&
                    event.state.console.some((entry) => entry.text === "hello console"),
            ),
        );
        await server.browser.captureFrame(session.id);
        await waitFor(() => frames.length === 1);
        assert.equal(frames[0]!.channelId, 1);
        assert.equal(frames[0]!.streamId, opened.streamId);
        assert.deepEqual(Array.from(frames[0]!.payload), [0xff, 0xd8, 0xff, 0xd9]);
        assert.equal(fake.calls.includes("click:12,34,left"), true);
        assert.equal(fake.calls.includes("key:Enter:hi"), true);

        const invalid = await server.app.request(`/api/sessions/${session.id}/browser/navigate`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ url: "javascript:alert(1)" }),
        });

        assert.equal(invalid.status, 400);

        const closeResponse = await server.app.request(
            `/api/sessions/${session.id}/browser/close`,
            { method: "POST", headers: { "x-pocket": "1" } },
        );

        assert.equal(closeResponse.status, 200);
        assert.equal(((await closeResponse.json()) as { active: boolean }).active, false);
        await waitFor(() =>
            events.some(
                (event) =>
                    event.type === "browser.updated" &&
                    event.state.sessionId === session.id &&
                    !event.state.active,
            ),
        );
        assert.equal(fake.closed, true);
    });

    test("returns unified AppError unavailable when no Chromium is installed", async () => {
        const server = await createTestServer({
            browser: { findExecutable: () => undefined, frameIntervalMs: 0 },
        });
        const session = server.sessions.create({ title: "No browser", cwd: "." });
        const response = await server.app.request(`/api/sessions/${session.id}/browser/open`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ url: "about:blank" }),
        });

        assert.equal(response.status, 503);
        const body = (await response.json()) as { error: { code: string } };

        assert.equal(body.error.code, "unavailable");
    });
});
