import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import { AppError, KNOWN_FENCED_TAGS } from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import { RuntimeManager, swapDirectory } from "../src/runtime/index.ts";
import { normalizeSpeechText } from "../src/runtime/voice.ts";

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

function tempDir(prefix = "pi-pocket-runtime-memory-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));

    tempDirs.push(dir);

    return dir;
}

function sha256(data: Buffer | string): string {
    return createHash("sha256").update(data).digest("hex");
}

function contextPrompt(context: { messages: Array<{ role: string; content: unknown }> }): string {
    return context.messages
        .flatMap((message) => {
            if (typeof message.content === "string") {
                return [message.content];
            }

            if (!Array.isArray(message.content)) {
                return [];
            }

            return message.content
                .filter(
                    (block): block is { type: "text"; text: string } =>
                        typeof block === "object" &&
                        block !== null &&
                        "type" in block &&
                        block.type === "text" &&
                        "text" in block &&
                        typeof block.text === "string",
                )
                .map((block) => block.text);
        })
        .join("\n");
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

async function startAgentServer(): Promise<{
    server: PocketServer;
    faux: FauxProviderHandle;
    root: string;
}> {
    const root = tempDir("pi-pocket-pip-");
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    const server = await createPocketServer({
        dbPath: ":memory:",
        nativeProviders: [faux.provider],
    });

    servers.push(server);
    server.settings.patch({ defaultModel: { provider: "faux", modelId: "faux-1" } });

    return { server, faux: faux as FauxProviderHandle, root };
}

function manifestFor(files: Record<string, Buffer>): {
    raw: Buffer;
    sha256: string;
    files: Record<string, { bytes: number; sha256: string }>;
} {
    const entries = Object.fromEntries(
        Object.entries(files).map(([name, data]) => [
            name,
            { bytes: data.byteLength, sha256: sha256(data) },
        ]),
    );
    const raw = Buffer.from(
        JSON.stringify({
            schemaVersion: 1,
            version: "1.0.0",
            files: entries,
        }),
    );

    return { raw, sha256: sha256(raw), files: entries };
}

function fakeFetch(entries: Record<string, Buffer | { status: number; location: string }>) {
    const requests: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
        const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

        requests.push(url);
        const entry = entries[url];

        if (entry === undefined) {
            return new Response("missing", { status: 404 });
        }

        if (!Buffer.isBuffer(entry)) {
            return new Response(null, {
                status: entry.status,
                headers: { location: entry.location },
            });
        }

        return new Response(entry, {
            status: 200,
            headers: { "content-length": String(entry.byteLength) },
        });
    }) as typeof fetch;

    return { fetchImpl, requests };
}

describe("normalizeSpeechText", () => {
    test("normalizes speech replies across times, decades, years, dates, money, units, paths and cap", () => {
        const cases: Array<[string, string]> = [
            ["Checking the release branch now.", "Checking the release branch now."],
            [
                "PR #463 merged at 10:30, and tests pass: 2,645 of 2,648.",
                "PR number four hundred sixty-three merged at ten thirty, and tests pass: two thousand six hundred forty-five of two thousand six hundred forty-eight.",
            ],
            [
                "The 1990s called; they want their build system back.",
                "The nineteen nineties called; they want their build system back.",
            ],
            [
                "Standup starts at 9:05 AM and wraps at 10:00 AM.",
                "Standup starts at nine oh five AM and wraps at ten AM.",
            ],
            [
                "Deploy window runs from 14:00 to 16:45.",
                "Deploy window runs from fourteen hundred to sixteen forty-five.",
            ],
            [
                "Back in 1900 and 1905 nobody worried about 2005 web sockets.",
                "Back in nineteen hundred and nineteen oh five nobody worried about two thousand five web sockets.",
            ],
            [
                "The 1980s, 2000s, and 2020s each reshaped developer tools.",
                "The nineteen eighties, two thousands, and twenty twenties each reshaped developer tools.",
            ],
            [
                "Compare v0.32.0 against 1.31.1 on 60 secs timeout.",
                "Compare version zero point thirty-two point zero against one point thirty-one point one on sixty seconds timeout.",
            ],
            [
                "The cut-off date is 2026-05-01, and the follow-up is 2026-12-03.",
                "The cut-off date is May first, twenty twenty-six, and the follow-up is December third, twenty twenty-six.",
            ],
            [
                "Guard check: a => b && x !== y, with limit >= 10 and depth <= 4.",
                "Guard check: a to b && x not equal to y, with limit greater than or equal to ten and depth less than or equal to four.",
            ],
            [
                "CPU is at 42% and memory is 36.32 MiB.",
                "CPU is at forty-two percent and memory is thirty-six point three two megabytes.",
            ],
            [
                "Release v0.1.0 is 1,424 bytes ($12.50).",
                "Release version zero point one point zero is one thousand four hundred twenty-four bytes (twelve dollars and fifty cents).",
            ],
            [
                "Today's spend is $1.00, down from $2.01 yesterday.",
                "Today's spend is one dollar, down from two dollars and one cent yesterday.",
            ],
            [
                "Check src/server/extensions/hush.ts, max_frames, and modelDir.",
                "Check src server extensions hush dot ts, max frames, and model dir.",
            ],
            [
                "See https://github.com/TannerMidd/pippen-voice for details.",
                "See github dot com for details.",
            ],
            [
                "I checked the 1st, 2nd, 3rd, and 21st items at -5°C (23°F).",
                "I checked the first, second, third, and twenty-first items at minus five degrees Celsius (twenty-three degrees Fahrenheit).",
            ],
        ];

        for (const [input, expected] of cases) {
            assert.equal(normalizeSpeechText(input), expected, input);
        }

        assert.ok(normalizeSpeechText("word ".repeat(600), 2000).length <= 2000);
    });
});

describe("RuntimeManager", () => {
    test("pins manifest, verifies file hashes, installs atomically, and exposes built-in runtimes", async () => {
        const root = tempDir();
        const file = Buffer.from("model bytes");
        const manifest = manifestFor({ "model.bin": file });
        const manifestUrl = "https://models.test/bundle/manifest.json";
        const fileUrl = "https://models.test/bundle/model.bin";
        const { fetchImpl } = fakeFetch({ [manifestUrl]: manifest.raw, [fileUrl]: file });
        const manager = new RuntimeManager({
            installDir: join(root, "runtimes"),
            fetchImpl,
        });

        assert.deepEqual(
            manager.builtins().map((entry) => entry.id),
            ["voice", "local-classifier", "guard", "sandbox"],
        );
        assert.equal(manager.get("voice").state, "not_installed");

        await assert.rejects(
            manager.install("custom-plugin", {
                version: "1.0.0",
                manifestUrl,
                manifestSha256: manifest.sha256,
            }),
            (error: unknown) => error instanceof AppError && error.code === "not_found",
        );
        await assert.rejects(
            manager.acquire("custom-plugin"),
            (error: unknown) => error instanceof AppError && error.code === "not_found",
        );

        const record = await manager.install("voice", {
            version: "1.0.0",
            manifestUrl,
            manifestSha256: manifest.sha256,
            manifestBytes: manifest.raw.byteLength,
            requiredFiles: ["model.bin"],
        });

        assert.equal(record.state, "installed");
        assert.equal(record.version, "1.0.0");
        assert.deepEqual(readFileSync(join(manager.targetDir("voice"), "model.bin")), file);
        assert.equal(manager.list().find((entry) => entry.id === "voice")?.state, "installed");
    });

    test("rejects pinned manifest mismatch, HTTPS downgrade, symlink target and rolls back failed swaps", async () => {
        const root = tempDir();
        const installDir = join(root, "runtimes");
        const file = Buffer.from("model bytes");
        const manifest = manifestFor({ "model.bin": file });
        const manifestUrl = "https://models.test/bundle/manifest.json";
        const fileUrl = "https://models.test/bundle/model.bin";

        {
            const { fetchImpl } = fakeFetch({ [manifestUrl]: manifest.raw, [fileUrl]: file });
            const manager = new RuntimeManager({ installDir, fetchImpl });

            await assert.rejects(
                manager.install("voice", {
                    version: "1.0.0",
                    manifestUrl,
                    manifestSha256: "0".repeat(64),
                }),
                (error: unknown) => error instanceof AppError && error.code === "invalid",
            );
            assert.equal(manager.get("voice").state, "failed");
        }

        {
            const { fetchImpl } = fakeFetch({
                [manifestUrl]: { status: 302, location: "http://insecure.test/manifest.json" },
            });
            const manager = new RuntimeManager({ installDir, fetchImpl });

            await assert.rejects(
                manager.install("voice", {
                    version: "1.0.0",
                    manifestUrl,
                    manifestSha256: manifest.sha256,
                }),
                (error: unknown) => error instanceof AppError && error.code === "invalid",
            );
        }

        {
            const { fetchImpl } = fakeFetch({ [manifestUrl]: manifest.raw, [fileUrl]: file });
            const manager = new RuntimeManager({ installDir, fetchImpl });
            const target = manager.targetDir("voice");

            mkdirSync(installDir, { recursive: true });
            symlinkSync(join(root, "elsewhere"), target);
            await assert.rejects(
                manager.install("voice", {
                    version: "1.0.0",
                    manifestUrl,
                    manifestSha256: manifest.sha256,
                }),
            );
            rmSync(target, { force: true });
        }

        {
            const { fetchImpl } = fakeFetch({ [manifestUrl]: manifest.raw, [fileUrl]: file });
            const target = join(installDir, "voice");

            mkdirSync(target, { recursive: true });
            writeFileSync(join(target, "old.txt"), "old install");
            const manager = new RuntimeManager({
                installDir,
                fetchImpl,
                afterSwap: () => {
                    throw new Error("post-swap verification failed");
                },
            });

            await assert.rejects(
                manager.install("voice", {
                    version: "1.0.0",
                    manifestUrl,
                    manifestSha256: manifest.sha256,
                }),
                /post-swap verification failed/,
            );
            assert.equal(readFileSync(join(target, "old.txt"), "utf8"), "old install");
            assert.equal(manager.get("voice").state, "failed");
        }
    });

    test("serializes swap rollback with concurrent successful installs", async () => {
        const root = tempDir();
        const installDir = join(root, "runtimes");
        const file = Buffer.from("model bytes");
        const manifest = manifestFor({ "model.bin": file });
        const manifestUrl = "https://models.test/bundle/manifest.json";
        const fileUrl = "https://models.test/bundle/model.bin";
        const { fetchImpl } = fakeFetch({ [manifestUrl]: manifest.raw, [fileUrl]: file });
        const target = join(installDir, "voice");

        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "old.txt"), "old install");
        let swaps = 0;
        const manager = new RuntimeManager({
            installDir,
            fetchImpl,
            afterSwap: () => {
                swaps += 1;

                if (swaps === 1) {
                    throw new Error("first swap rollback");
                }
            },
        });
        const spec = {
            version: "1.0.0",
            manifestUrl,
            manifestSha256: manifest.sha256,
        };
        const results = await Promise.allSettled([
            manager.install("voice", spec),
            manager.install("voice", spec),
        ]);

        assert.equal(
            results.some((result) => result.status === "rejected"),
            true,
        );
        assert.equal(
            results.some((result) => result.status === "fulfilled"),
            true,
        );
        assert.deepEqual(readFileSync(join(target, "model.bin")), file);
        assert.equal(existsSync(join(target, "old.txt")), false);
        assert.equal(manager.get("voice").state, "installed");
    });

    test("rejects symlinks in populated staging trees, direct swap or verify hook", async () => {
        const root = tempDir();
        const target = join(root, "direct");

        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "old.txt"), "old");
        await assert.rejects(
            swapDirectory(target, (staging) => {
                symlinkSync("/tmp", join(staging, "link"));
            }),
            /symbolic link/i,
        );
        assert.equal(readFileSync(join(target, "old.txt"), "utf8"), "old");

        const file = Buffer.from("model bytes");
        const manifest = manifestFor({ "model.bin": file });
        const manifestUrl = "https://models.test/bundle/manifest.json";
        const fileUrl = "https://models.test/bundle/model.bin";
        const { fetchImpl } = fakeFetch({ [manifestUrl]: manifest.raw, [fileUrl]: file });
        const manager = new RuntimeManager({
            installDir: join(root, "runtimes"),
            fetchImpl,
            verifyStaging: (staging) => {
                symlinkSync("/tmp", join(staging, "sneaky"));
            },
        });

        await assert.rejects(
            manager.install("voice", {
                version: "1.0.0",
                manifestUrl,
                manifestSha256: manifest.sha256,
            }),
            /symbolic link/i,
        );
        assert.equal(manager.get("voice").state, "failed");
        assert.equal(existsSync(manager.targetDir("voice")), false);
    });

    test("unloads idle built-in runtimes on timeout and keeps active ones", async () => {
        const root = tempDir();
        let loaded = 0;
        let unloaded = 0;
        const manager = new RuntimeManager({
            installDir: join(root, "runtimes"),
            idleTimeoutMs: 25,
            runtimeHooks: {
                voice: {
                    load: () => {
                        loaded += 1;

                        return { token: "live" };
                    },
                    unload: () => {
                        unloaded += 1;
                    },
                },
            },
        });

        const value = await manager.use("voice", (runtime) => runtime);

        assert.deepEqual(value, { token: "live" });
        assert.equal(loaded, 1);
        assert.equal(manager.isLoaded("voice"), true);
        await delay(15);
        manager.touch("voice");
        await delay(15);
        assert.equal(manager.isLoaded("voice"), true);
        await waitFor(() => !manager.isLoaded("voice"));
        assert.equal(unloaded, 1);
    });
});

describe("Memory lessons and PiP mode", () => {
    test("strips invisible chars, rejects empty, scopes lessons and queues approvals", async () => {
        const root = tempDir();
        const repo = join(root, "repo");
        const other = join(root, "other");
        const worktree = join(root, "worktree");
        const nestedRepo = join(root, "worktrees", "repo");
        const nestedWorktree = join(root, "nested-wt");
        const linkedRepo = join(root, "linked-repo");
        const linkedGitDir = join(root, "custom-gitdir", "side");
        const linkedWorktree = join(root, "linked-wt");

        mkdirSync(join(repo, ".git"), { recursive: true });
        mkdirSync(join(repo, ".git", "worktrees", "side"), { recursive: true });
        mkdirSync(worktree, { recursive: true });
        writeFileSync(
            join(worktree, ".git"),
            `gitdir: ${join(repo, ".git", "worktrees", "side")}\n`,
        );
        mkdirSync(join(nestedRepo, ".git", "worktrees", "side"), { recursive: true });
        mkdirSync(nestedWorktree, { recursive: true });
        writeFileSync(
            join(nestedWorktree, ".git"),
            `gitdir: ${join(nestedRepo, ".git", "worktrees", "side")}\n`,
        );
        mkdirSync(join(linkedRepo, ".git"), { recursive: true });
        mkdirSync(linkedGitDir, { recursive: true });
        mkdirSync(linkedWorktree, { recursive: true });
        writeFileSync(join(linkedGitDir, "commondir"), "../../linked-repo/.git\n");
        writeFileSync(join(linkedWorktree, ".git"), `gitdir: ${linkedGitDir}\n`);
        mkdirSync(other, { recursive: true });

        const { server } = await startAgentServer();
        const session = server.sessions.create({ title: "Project A", cwd: repo });
        const otherSession = server.sessions.create({ title: "Other", cwd: other });

        assert.equal(server.memory.projectKey(repo), server.memory.projectKey(worktree));
        assert.equal(
            server.memory.projectKey(nestedRepo),
            server.memory.projectKey(nestedWorktree),
        );
        assert.equal(
            server.memory.projectKey(linkedRepo),
            server.memory.projectKey(linkedWorktree),
        );

        const dirty = server.memory.create({
            scope: "project",
            cwd: worktree,
            text: "Run\u200B tests\u{E0061}\u202E ok",
        });

        assert.equal(dirty.text, "Run tests ok");
        await assert.rejects(
            async () =>
                server.memory.create({
                    scope: "global",
                    text: "\u200B\u{E0041}\u202E \u2066",
                }),
            (error: unknown) => error instanceof AppError && error.code === "invalid",
        );

        const globalLesson = server.memory.create({
            scope: "global",
            text: "Prefer small patches.",
        });
        const otherLesson = server.memory.create({
            scope: "project",
            cwd: other,
            text: "Other project secret.",
        });
        const sessionLesson = server.memory.create({
            scope: "session",
            scopeKey: session.id,
            text: "Current session fact.",
        });
        const pending = server.memory.create({
            scope: "project",
            cwd: repo,
            text: "Pending approval lesson.",
            pending: true,
        });

        assert.deepEqual(
            server.memory.contextFor(session.id).map((lesson) => lesson.text),
            ["Run tests ok", "Prefer small patches.", "Current session fact."],
        );
        assert.deepEqual(
            server.memory.contextFor(otherSession.id).map((lesson) => lesson.text),
            ["Prefer small patches.", "Other project secret."],
        );
        assert.deepEqual(
            server.memory.pending().map((lesson) => lesson.id),
            [pending.id],
        );
        assert.ok(server.memory.promptContext(session.id).includes("Run tests ok"));
        assert.equal(
            server.memory.promptContext(session.id).includes("Other project secret."),
            false,
        );

        const approved = server.memory.approve(pending.id);

        assert.equal(approved.status, "approved");
        assert.ok(server.memory.contextFor(session.id).some((lesson) => lesson.id === pending.id));
        assert.equal(
            server.memory.update(globalLesson.id, { text: "Prefer small patches." }).id,
            globalLesson.id,
        );
        server.memory.remove(otherLesson.id);
        assert.equal(server.memory.list({ scope: "project", cwd: other }).length, 0);
        assert.ok(sessionLesson.id.length > 0);
    });

    test("dedicated PiP session persists per user, sends through inbox, and compacts strictly", async () => {
        const { server, faux } = await startAgentServer();
        const alice = server.pip.sessionFor("alice");
        const bob = server.pip.sessionFor("bob");

        assert.notEqual(alice.id, bob.id);
        assert.equal(alice.pipUserId, "alice");
        assert.equal(bob.pipUserId, "bob");
        assert.equal(server.pip.sessionFor("alice").id, alice.id);
        assert.equal(server.pip.sessionFor("bob").id, bob.id);

        server.sessions.update(alice.id, { title: "Renamed PiP" });
        assert.equal(server.pip.sessionFor("alice").id, alice.id);

        faux.setResponses([fauxAssistantMessage([fauxText("PiP acknowledged")])]);
        const delivery = await server.pip.ask("alice", "Check my sessions");

        assert.equal(delivery.status, "delivered");
        await waitFor(() =>
            server.messages
                .list(alice.id)
                .some((message) =>
                    message.content.some(
                        (block) => block.type === "text" && block.text === "PiP acknowledged",
                    ),
                ),
        );

        for (const tag of KNOWN_FENCED_TAGS) {
            await server.agent.appendMessage(alice.id, "user", [
                {
                    type: "text",
                    text: `before <${tag} source="outside">SECRET-${tag}\n</${tag}> after`,
                },
            ]);
        }

        await server.agent.appendMessage(alice.id, "user", [
            { type: "text", text: "normal keep text" },
        ]);
        let prompt = "";

        faux.setResponses([
            (context) => {
                prompt = contextPrompt(context);

                return fauxAssistantMessage([fauxText("## Goal\nStrict pip summary")]);
            },
        ]);

        const compacted = await server.pip.compact("alice");

        assert.equal(compacted.summaryText, "## Goal\nStrict pip summary");
        assert.ok(prompt.includes("normal keep text"));
        for (const tag of KNOWN_FENCED_TAGS) {
            assert.equal(prompt.includes(`SECRET-${tag}`), false);
        }
    });

    test("runtime install HTTP route reports status and rejects bad request", async () => {
        const root = tempDir();
        const file = Buffer.from("model bytes");
        const manifest = manifestFor({ "model.bin": file });
        const manifestUrl = "https://models.test/bundle/manifest.json";
        const fileUrl = "https://models.test/bundle/model.bin";
        const { fetchImpl } = fakeFetch({ [manifestUrl]: manifest.raw, [fileUrl]: file });
        const server = await createPocketServer({
            dbPath: ":memory:",
            runtime: { installDir: join(root, "runtimes"), fetchImpl },
        });

        servers.push(server);

        const installed = await server.app.request("/api/runtimes/voice/install", {
            method: "POST",
            headers: { "content-type": "application/json", "x-pocket": "1" },
            body: JSON.stringify({
                version: "1.0.0",
                manifestUrl,
                manifestSha256: manifest.sha256,
            }),
        });

        assert.equal(installed.status, 200);
        assert.equal(((await installed.json()) as { state: string }).state, "installed");
        assert.ok(existsSync(join(server.runtime.targetDir("voice"), "model.bin")));

        const bad = await server.app.request("/api/runtimes/voice/install", {
            method: "POST",
            headers: { "content-type": "application/json", "x-pocket": "1" },
            body: JSON.stringify({ version: "1.0.0", manifestUrl }),
        });

        assert.equal(bad.status, 400);
    });
});
