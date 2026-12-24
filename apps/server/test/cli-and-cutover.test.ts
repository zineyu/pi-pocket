import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "vitest";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import { parseCliArgs } from "../src/cli.ts";
import { openDatabase } from "../src/db/index.ts";

const servers: PocketServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
    for (const server of servers.splice(0).reverse()) {
        await server.close();
    }

    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-cutover-"));

    tempDirs.push(dir);

    return dir;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() > deadline) {
            throw new Error("Timed out waiting for condition");
        }

        await delay(10);
    }
}

describe("CLI arguments", () => {
    test("parses port, host, data dir, open and equals forms", () => {
        const options = parseCliArgs(
            ["--port", "4123", "--host=127.0.0.1", "--data-dir", "state", "--open"],
            {},
            "/tmp/work",
        );

        assert.equal(options.port, 4123);
        assert.equal(options.host, "127.0.0.1");
        assert.equal(options.dataDir, "/tmp/work/state");
        assert.equal(options.open, true);
        assert.equal(options.help, false);

        const defaults = parseCliArgs([], { PORT: "4000", HOST: "0.0.0.0" }, "/srv");

        assert.equal(defaults.port, 4000);
        assert.equal(defaults.host, "0.0.0.0");
        assert.equal(defaults.dataDir, "/srv/data");
        assert.equal(defaults.open, false);
    });

    test("runs when invoked through a symlink", () => {
        const dir = tempDir();
        const link = join(dir, "pi-pocket");
        const source = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

        symlinkSync(source, link);
        const result = spawnSync(process.execPath, [link, "--help"], { encoding: "utf8" });

        assert.equal(result.status, 0);
        assert.match(result.stdout, /Usage: pi-pocket/);
    });
});

describe("Owner sign-in link and system restart", () => {
    test("first boot emits a one-time token exchanged via login route or API, persisted in SQLite", async () => {
        const root = tempDir();
        const dbPath = join(root, "pocket.db");
        const first = await createPocketServer({ dbPath });

        servers.push(first);
        const token = first.owner.takeInitialToken();

        assert.ok(token !== undefined && token.length > 20);
        assert.equal(first.owner.takeInitialToken(), undefined);

        const login = await first.app.request(`/login?token=${encodeURIComponent(token)}`);

        assert.equal(login.status, 302);
        assert.equal(login.headers.get("location"), "/");
        assert.ok(login.headers.get("set-cookie")?.includes("pocket_owner=1"));

        const reused = await first.app.request(`/login?token=${encodeURIComponent(token)}`);

        assert.equal(reused.status, 401);
        await first.close();
        servers.splice(servers.indexOf(first), 1);

        const second = await createPocketServer({ dbPath });

        servers.push(second);
        assert.equal(second.owner.takeInitialToken(), undefined);

        const exchangeAgain = await second.app.request("/api/auth/owner", {
            method: "POST",
            headers: { "content-type": "application/json", "x-pocket": "1" },
            body: JSON.stringify({ token }),
        });

        assert.equal(exchangeAgain.status, 401);
    });

    test("POST /api/system/restart validates CSRF and calls the launcher callback", async () => {
        const root = tempDir();
        let restarts = 0;
        const server = await createPocketServer({
            dbPath: join(root, "pocket.db"),
            onRestart: () => {
                restarts += 1;
            },
        });

        servers.push(server);

        const blocked = await server.app.request("/api/system/restart", { method: "POST" });

        assert.equal(blocked.status, 403);

        const accepted = await server.app.request("/api/system/restart", {
            method: "POST",
            headers: { "x-pocket": "1" },
        });

        assert.equal(accepted.status, 200);
        assert.deepEqual(await accepted.json(), { ok: true, restarting: true });
        await waitFor(() => restarts === 1);
    });
});

describe("Production static serving and WAL shutdown", () => {
    test("serves index no-store, hashed assets immutable, SPA fallback and MIME types", async () => {
        const root = tempDir();
        const staticDir = join(root, "dist");

        mkdirSync(join(staticDir, "assets"), { recursive: true });
        writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Pi Pocket</title>");
        writeFileSync(join(staticDir, "assets", "index-abc123.js"), "console.log('pocket');");
        writeFileSync(join(staticDir, "assets", "style-abc123.css"), "body{color:red}");
        writeFileSync(join(staticDir, "favicon.svg"), "<svg></svg>");

        const server = await createPocketServer({ dbPath: join(root, "pocket.db"), staticDir });

        servers.push(server);

        const index = await server.app.request("/");

        assert.equal(index.status, 200);
        assert.equal(index.headers.get("content-type"), "text/html; charset=utf-8");
        assert.equal(index.headers.get("cache-control"), "no-store");
        assert.equal(index.headers.get("x-content-type-options"), "nosniff");
        assert.ok((await index.text()).includes("Pi Pocket"));

        const js = await server.app.request("/assets/index-abc123.js");

        assert.equal(js.status, 200);
        assert.equal(js.headers.get("content-type"), "text/javascript; charset=utf-8");
        assert.equal(js.headers.get("cache-control"), "public, max-age=31536000, immutable");

        const css = await server.app.request("/assets/style-abc123.css");

        assert.equal(css.headers.get("content-type"), "text/css; charset=utf-8");
        assert.equal(css.headers.get("cache-control"), "public, max-age=31536000, immutable");

        const svg = await server.app.request("/favicon.svg");

        assert.equal(svg.headers.get("content-type"), "image/svg+xml");
        assert.equal(svg.headers.get("cache-control"), "no-cache");

        const spa = await server.app.request("/sessions/some-client-route");

        assert.equal(spa.status, 200);
        assert.equal(spa.headers.get("cache-control"), "no-store");
        assert.ok((await spa.text()).includes("Pi Pocket"));
    });

    test("closing a file database checkpoints WAL so no sidecar remains", async () => {
        const root = tempDir();
        const dbPath = join(root, "pocket.db");
        const server = await createPocketServer({ dbPath });

        servers.push(server);
        server.sessions.create({ title: "Persisted", cwd: "." });
        await server.close();
        servers.splice(servers.indexOf(server), 1);
        assert.equal(existsSync(dbPath), true);
        assert.equal(existsSync(`${dbPath}-wal`), false);
        assert.equal(existsSync(`${dbPath}-shm`), false);

        const reopened = openDatabase(dbPath);

        try {
            const count = reopened.sqlite
                .prepare("SELECT COUNT(*) AS count FROM sessions")
                .get() as {
                count: number;
            };

            assert.equal(count.count, 1);
        } finally {
            reopened.close();
        }
    });
});
