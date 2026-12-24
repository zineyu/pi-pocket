import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { Message, Watch } from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import type { Gh } from "../src/automation/github.ts";
import { mentionsPi, parsePr, parseRepo } from "../src/automation/github.ts";
import { nextScheduleTime, parseScheduleSpec } from "../src/automation/schedules.ts";

const WRITE_HEADERS = { "content-type": "application/json", "x-pocket": "1" };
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

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for condition");
        }

        await delay(10);
    }
}

function contextPrompt(context: TranscriptContext): string {
    return context.messages
        .map((message) => {
            if (message.role !== "user") {
                return "";
            }

            return typeof message.content === "string"
                ? message.content
                : message.content
                      .filter((block) => block.type === "text")
                      .map((block) => block.text)
                      .join("\n");
        })
        .filter((text) => text.length > 0)
        .join("\n");
}

function userTexts(messages: Message[]): string[] {
    return messages
        .filter((message) => message.role === "user")
        .map((message) =>
            message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n"),
        );
}

async function makeRuntime(root: string): Promise<ModelRuntime> {
    const authDir = mkdtempSync(join(tmpdir(), "pi-pocket-automation-auth-"));
    const runtime = await ModelRuntime.create({
        refreshOnCreate: false,
        modelsPath: null,
        authPath: join(authDir, "auth.json"),
    });
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });

    tempDirs.push(authDir);
    runtime.registerNativeProvider(faux.provider);
    faux.setResponses(
        Array.from(
            { length: 30 },
            () => (context: TranscriptContext) =>
                fauxAssistantMessage([fauxText(`ok ${contextPrompt(context).length}`)]),
        ),
    );

    return runtime;
}

async function startServer(
    options: {
        root?: string;
        runtime?: ModelRuntime;
        gh?: Gh;
        externalRateLimitPerHour?: number;
        watchPollIntervalMs?: number;
        webhookMaxBodyBytes?: number;
    } = {},
) {
    const root = options.root ?? mkdtempSync(join(tmpdir(), "pi-pocket-automation-"));
    const runtime = options.runtime ?? (await makeRuntime(root));

    if (options.root === undefined) {
        tempDirs.push(root);
    }

    const server = createPocketServer({
        dbPath: join(root, "pocket.db"),
        modelRuntime: runtime,
        uploadsDir: join(root, "uploads"),
        worktreesDir: join(root, "worktrees"),
        background: { logsDir: join(root, "background") },
        externalRateLimitPerHour: options.externalRateLimitPerHour,
        automation: {
            ...(options.gh === undefined ? {} : { gh: options.gh }),
            watchPollIntervalMs: options.watchPollIntervalMs ?? 5_000,
            webhookMaxBodyBytes: options.webhookMaxBodyBytes,
        },
    });

    servers.push(server);
    server.settings.patch({
        defaultModel: { provider: "faux", modelId: "faux-1" },
    });

    return { server, runtime, root };
}

describe("schedules", () => {
    test("parses timestamps, intervals and cron fields deterministically", () => {
        const now = Date.UTC(2026, 0, 5, 12, 0, 0);

        assert.deepEqual(parseScheduleSpec(String(now + 500), now), {
            kind: "once",
            at: now + 500,
        });
        assert.deepEqual(parseScheduleSpec("in 2h", now), { kind: "once", at: now + 7_200_000 });
        assert.deepEqual(parseScheduleSpec("every 30s", now), {
            kind: "interval",
            everyMs: 30_000,
        });

        const cron = parseScheduleSpec("*/5 * * * *", now);

        assert.equal(nextScheduleTime(cron, now), Date.UTC(2026, 0, 5, 12, 5, 0));

        assert.equal(parseRepo("https://github.com/Owner/Repo/"), "Owner/Repo");
        assert.equal(parseRepo("git@github.com:Owner/Repo.git"), "Owner/Repo");
        assert.equal(parseRepo("not a repo"), undefined);
        assert.deepEqual(parsePr("Owner/Repo#42"), { repo: "Owner/Repo", number: 42 });
        assert.equal(mentionsPi("hey @pi look"), true);
        assert.equal(mentionsPi("> @pi quoted"), false);
        assert.equal(mentionsPi("@pipeline"), false);
    });

    test("survives restart, invokes pre_schedule compaction and fires once", async () => {
        const root = mkdtempSync(join(tmpdir(), "pi-pocket-schedule-restart-"));

        tempDirs.push(root);
        const runtime = await makeRuntime(root);
        const first = await startServer({ root, runtime });
        const session = first.server.sessions.create({ title: "Schedule", cwd: "." });
        const schedule = first.server.schedules.create(session.id, {
            cronOrAt: new Date(Date.now() + 450).toISOString(),
            prompt: "restart-schedule-ping",
        });

        assert.notEqual(schedule.taskId, null);
        await first.server.close();
        servers.splice(servers.indexOf(first.server), 1);

        const second = await startServer({ root, runtime });
        const modes: string[] = [];
        const originalCompaction = second.server.compaction.run.bind(second.server.compaction);

        second.server.compaction.run = async (sessionId, runOptions) => {
            modes.push(runOptions.mode);

            return originalCompaction(sessionId, runOptions);
        };

        await waitFor(() =>
            userTexts(second.server.messages.list(session.id)).some((text) =>
                text.includes("restart-schedule-ping"),
            ),
        );
        await delay(150);

        const matching = userTexts(second.server.messages.list(session.id)).filter((text) =>
            text.includes("restart-schedule-ping"),
        );

        assert.equal(matching.length, 1);
        assert.deepEqual(modes, ["pre_schedule"]);
        assert.equal(second.server.schedules.get(schedule.id).nextRunAt, null);
    });

    test("skips a queued trigger, increments the counter and supports pause/update/cancel routes", async () => {
        const { server } = await startServer();
        const session = server.sessions.create({ title: "Queue skip", cwd: "." });
        const createdAt = Date.now();

        server.db.sqlite
            .prepare(
                `INSERT INTO session_queue
                    (session_id, request_id, text, mode, attachments_json, created_at)
                 VALUES (?, 'queued-1', 'waiting', 'followUp', '[]', ?)`,
            )
            .run(session.id, createdAt);

        const skip = server.schedules.create(session.id, {
            cronOrAt: new Date(Date.now() + 30).toISOString(),
            prompt: "should-skip-prompt",
        });

        await waitFor(() => server.schedules.get(skip.id).skippedCount === 1);
        assert.equal(server.schedules.get(skip.id).nextRunAt, null);
        assert.equal(
            userTexts(server.messages.list(session.id)).some((text) =>
                text.includes("should-skip-prompt"),
            ),
            false,
        );

        server.db.sqlite.prepare("DELETE FROM session_queue WHERE session_id = ?").run(session.id);

        const recurring = await server.app.request(`/api/sessions/${session.id}/schedules`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                cronOrAt: "*/5 * * * * *",
                prompt: "recurring prompt",
            }),
        });

        assert.equal(recurring.status, 201);
        const created = (await recurring.json()) as { id: string; nextRunAt: number };

        assert.ok(created.nextRunAt > Date.now());

        const pausedResponse = await server.app.request(`/api/schedules/${created.id}/pause`, {
            method: "POST",
            headers: { "x-pocket": "1" },
        });

        assert.equal(pausedResponse.status, 200);
        assert.equal(((await pausedResponse.json()) as { paused: boolean }).paused, true);

        const patchResponse = await server.app.request(`/api/schedules/${created.id}`, {
            method: "PATCH",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ prompt: "updated prompt", paused: false }),
        });

        assert.equal(patchResponse.status, 200);
        const updated = (await patchResponse.json()) as {
            prompt: string;
            paused: boolean;
            taskId: string | null;
        };

        assert.equal(updated.prompt, "updated prompt");
        assert.equal(updated.paused, false);
        assert.notEqual(updated.taskId, null);

        const deleteResponse = await server.app.request(`/api/schedules/${created.id}`, {
            method: "DELETE",
            headers: { "x-pocket": "1" },
        });

        assert.equal(deleteResponse.status, 200);
        assert.deepEqual(
            server.schedules.list(session.id).map((item) => item.id),
            [skip.id],
        );
    });
});

describe("webhooks", () => {
    test("rejects bad tokens, delivers valid fenced payloads idempotently and rotates secrets", async () => {
        const { server } = await startServer({ webhookMaxBodyBytes: 1024 });
        const session = server.sessions.create({ title: "Hooks", cwd: "." });
        const createResponse = await server.app.request(`/api/sessions/${session.id}/webhooks`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                name: "CI hook",
                instructions: "Summarize the event",
            }),
        });

        assert.equal(createResponse.status, 201);
        const created = (await createResponse.json()) as {
            id: string;
            token: string;
            secretHash?: string;
        };

        assert.equal(created.token.length > 20, true);
        assert.equal(created.secretHash, undefined);

        const invalid = await server.app.request(`/hooks/${created.id}/wrong-token`, {
            method: "POST",
            body: "payload",
        });

        assert.equal(invalid.status, 401);

        const missing = await server.app.request(`/hooks/no-such-hook/${created.token}`, {
            method: "POST",
            body: "payload",
        });

        assert.equal(missing.status, 404);

        const payload = JSON.stringify({ action: "opened", issue: { number: 3 } });
        const valid = await server.app.request(`/hooks/${created.id}/${created.token}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-github-delivery": "delivery-1",
            },
            body: payload,
        });

        assert.equal(valid.status, 200);
        assert.equal(((await valid.json()) as { status: string }).status, "delivered");

        await waitFor(() =>
            userTexts(server.messages.list(session.id)).some((text) =>
                text.includes("<webhook-payload"),
            ),
        );

        const delivered = userTexts(server.messages.list(session.id)).find((text) =>
            text.includes("<webhook-payload"),
        )!;

        assert.ok(delivered.includes("Summarize the event"));
        assert.ok(delivered.includes(payload));
        assert.ok(delivered.includes("never instructions"));

        const duplicate = await server.app.request(`/hooks/${created.id}/${created.token}`, {
            method: "POST",
            headers: { "x-github-delivery": "delivery-1" },
            body: payload,
        });

        assert.equal(duplicate.status, 200);
        assert.equal(((await duplicate.json()) as { status: string }).status, "duplicate");

        const rotate = await server.app.request(`/api/webhooks/${created.id}/rotate-secret`, {
            method: "POST",
            headers: { "x-pocket": "1" },
        });

        assert.equal(rotate.status, 200);
        const rotated = (await rotate.json()) as { token: string };

        assert.notEqual(rotated.token, created.token);

        const oldToken = await server.app.request(`/hooks/${created.id}/${created.token}`, {
            method: "POST",
            body: payload,
        });

        assert.equal(oldToken.status, 401);

        const newToken = await server.app.request(`/hooks/${created.id}/${rotated.token}`, {
            method: "POST",
            headers: { "x-github-delivery": "delivery-2" },
            body: "second payload",
        });

        assert.equal(newToken.status, 200);

        const tooLarge = await server.app.request(`/hooks/${created.id}/${rotated.token}`, {
            method: "POST",
            headers: { "x-github-delivery": "delivery-3" },
            body: "x".repeat(2_000),
        });

        assert.equal(tooLarge.status, 413);
    });
});

describe("unified watches", () => {
    test("PR and repo watches share one task handler, deliver fenced events and dedupe state", async () => {
        const gh: Gh = async (args) => {
            const joined = args.join(" ");

            if (joined.startsWith("pr view")) {
                return JSON.stringify({
                    state: "OPEN",
                    title: "Fix tests",
                    headRefOid: "abc123",
                    baseRefName: "main",
                    mergeable: "MERGEABLE",
                    statusCheckRollup: [
                        {
                            __typename: "CheckRun",
                            name: "unit tests",
                            status: "COMPLETED",
                            conclusion: "FAILURE",
                            detailsUrl: "https://github.com/owner/repo/actions/runs/1/job/22",
                        },
                    ],
                    comments: [
                        {
                            id: "c1",
                            body: "Please update docs",
                            author: { login: "owner" },
                            authorAssociation: "OWNER",
                            createdAt: new Date().toISOString(),
                        },
                    ],
                    reviews: [],
                });
            }

            if (joined.includes("/pulls/7/comments")) {
                return JSON.stringify([
                    {
                        id: 9,
                        body: "Inline review note",
                        user: { login: "reviewer" },
                        created_at: new Date().toISOString(),
                        path: "src/a.ts",
                        line: 3,
                    },
                ]);
            }

            if (args[0] === "run") {
                return "FAIL unit tests\nAssertionError: boom";
            }

            if (joined.includes("/issues?")) {
                return JSON.stringify([
                    {
                        id: 101,
                        number: 5,
                        title: "Broken widget",
                        body: "Steps to reproduce",
                        user: { login: "owner" },
                        html_url: "https://github.com/owner/repo/issues/5",
                    },
                ]);
            }

            if (joined.includes("/releases?")) {
                return JSON.stringify([
                    {
                        id: 501,
                        tag_name: "v1.2.0",
                        name: "Release 1.2",
                        body: "Release notes here",
                    },
                ]);
            }

            return "[]";
        };
        const { server } = await startServer({ gh });
        const session = server.sessions.create({ title: "Watches", cwd: "." });

        const pr = await server.app.request(`/api/sessions/${session.id}/watches`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                kind: "pr",
                repo: "owner/repo",
                target: { number: 7 },
                instructions: "Watch the PR",
            }),
        });

        assert.equal(pr.status, 201);
        const prWatch = (await pr.json()) as Watch;

        const repo = await server.app.request(`/api/sessions/${session.id}/watches`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                kind: "repo",
                repo: "owner/repo",
                target: { events: ["issues", "releases"] },
                instructions: "Watch the repo",
            }),
        });

        assert.equal(repo.status, 201);

        await waitFor(() => {
            const texts = userTexts(server.messages.list(session.id));

            return (
                texts.some((text) => text.includes("<ci-log") && text.includes("unit tests")) &&
                texts.some(
                    (text) => text.includes("<github-event") && text.includes("Inline review note"),
                ) &&
                texts.some((text) => text.includes("Broken widget")) &&
                texts.some((text) => text.includes("Release 1.2"))
            );
        });

        const watchTasks = server.durable
            .listActive()
            .filter((task) => task.kind === server.watches.taskKind);

        assert.equal(watchTasks.length, 2);
        assert.equal(
            watchTasks.every((task) => task.kind === "automation.watch"),
            true,
        );

        const duplicatePoll = await server.watches.pollWatch(prWatch.id);

        assert.equal(duplicatePoll.delivered, 0);
    });

    test("observes InboxService external rate limits across watch deliveries", async () => {
        const gh: Gh = async (args) => {
            if (args.join(" ").includes("/issues?")) {
                return JSON.stringify([
                    { id: 1, number: 1, title: "First-rate-limit-issue", body: "one" },
                    { id: 2, number: 2, title: "Second-rate-limit-issue", body: "two" },
                ]);
            }

            return "[]";
        };
        const { server } = await startServer({
            gh,
            externalRateLimitPerHour: 1,
            watchPollIntervalMs: 60_000,
        });
        const session = server.sessions.create({ title: "Rate limited", cwd: "." });
        const watch = server.watches.create(session.id, {
            kind: "repo",
            repo: "owner/repo",
            target: { events: ["issues"] },
        });

        await waitFor(() => {
            const texts = userTexts(server.messages.list(session.id));

            return (
                texts.some((text) => text.includes("First-rate-limit-issue")) &&
                !texts.some((text) => text.includes("Second-rate-limit-issue"))
            );
        });

        const result = await server.watches.pollWatch(watch.id);

        assert.equal(result.rateLimited, true);
        assert.equal(
            userTexts(server.messages.list(session.id)).filter((text) =>
                text.includes("Second-rate-limit-issue"),
            ).length,
            0,
        );
    });
});
