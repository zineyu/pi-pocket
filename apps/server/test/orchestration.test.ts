import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    type FauxProviderHandle,
} from "@earendil-works/pi-ai/providers/faux";
import { AppError, type RunningTask, type SubagentInfo } from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";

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

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for condition");
        }

        await delay(5);
    }
}

function contextPrompt(context: TranscriptContext): string {
    return context.messages
        .map((message) => {
            if (message.role !== "user") {
                return "";
            }

            if (typeof message.content === "string") {
                return message.content;
            }

            return message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n");
        })
        .filter((text) => text.length > 0)
        .join("\n");
}

function conditionalReply(context: TranscriptContext) {
    const prompt = contextPrompt(context);

    if (prompt.includes("child task")) {
        return fauxAssistantMessage([fauxText("child result output")]);
    }

    if (prompt.includes("Stall alert:")) {
        return fauxAssistantMessage([fauxText("parent saw stall alert")]);
    }

    if (prompt.includes("<subagent-report")) {
        return fauxAssistantMessage([fauxText("parent received report")]);
    }

    return fauxAssistantMessage([fauxText("parent acknowledged")]);
}

async function startServer(
    options: {
        dbPath?: string;
        stall?: { intervalMs?: number; thresholdMs?: number };
    } = {},
) {
    const root = mkdtempSync(join(tmpdir(), "pi-pocket-orchestration-"));
    const authDir = mkdtempSync(join(tmpdir(), "pi-pocket-orchestration-auth-"));

    tempDirs.push(root, authDir);
    const runtime = await ModelRuntime.create({
        refreshOnCreate: false,
        modelsPath: null,
        authPath: join(authDir, "auth.json"),
    });
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });

    runtime.registerNativeProvider(faux.provider);
    const server = createPocketServer({
        dbPath: options.dbPath ?? ":memory:",
        modelRuntime: runtime,
        uploadsDir: join(root, "uploads"),
        stall: options.stall ?? { intervalMs: 60_000, thresholdMs: 60_000 },
    });

    servers.push(server);
    faux.setResponses(Array.from({ length: 12 }, () => conditionalReply));
    server.settings.patch({ defaultModel: { provider: "faux", modelId: "faux-1" } });

    return { server, faux: faux as FauxProviderHandle, root };
}

function reportMessages(server: PocketServer, parentId: string) {
    return server.messages
        .list(parentId)
        .filter(
            (message) =>
                message.role === "user" &&
                message.content.some(
                    (block) => block.type === "text" && block.text.includes("<subagent-report"),
                ),
        );
}

describe("Subagents, Teams & Declarative Running Board", () => {
    test("spawns allowlisted subagents, fences one run-end report, lists, and dismisses", async () => {
        const { server, faux } = await startServer();
        const parent = server.sessions.create({ title: "Parent", cwd: "." });

        server.settings.patch({ subagentModels: ["faux/faux-1"] });
        const child = await server.subagents.spawn(parent.id, { prompt: "child task do work" });

        assert.equal(child.parentSessionId, parent.id);
        assert.equal(child.roleKind, "subagent");
        assert.equal(child.reportPolicy, "always");
        assert.equal(child.modelSpec, "faux/faux-1");

        await waitFor(() => reportMessages(server, parent.id).length === 1);

        const report = reportMessages(server, parent.id)[0]!;
        const reportText = report.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");

        assert.ok(reportText.includes('<subagent-report child-session-id="'));
        assert.ok(reportText.includes("child result output"));
        assert.ok(reportText.includes("</subagent-report>"));
        await waitFor(() => faux.state.callCount >= 2);
        await delay(30);
        assert.equal(reportMessages(server, parent.id).length, 1);

        await assert.rejects(
            () =>
                server.subagents.spawn(parent.id, {
                    prompt: "model not allowed",
                    model: "faux/not-allowed",
                }),
            (error: unknown) => error instanceof AppError && error.code === "invalid",
        );

        const listed = server.subagents.list(parent.id);

        assert.equal(listed.length, 1);
        assert.equal(listed[0]!.id, child.id);

        await server.subagents.dismiss(parent.id, child.id);
        assert.throws(() => server.sessions.get(child.id), /not found/i);
    });

    test("queued report task replays idempotently and survives db reopen with one parent report", async () => {
        const root = mkdtempSync(join(tmpdir(), "pi-pocket-orchestration-db-"));
        const dbPath = join(root, "pocket.db");

        tempDirs.push(root);
        const first = await startServer({ dbPath });
        const parent = first.server.sessions.create({ title: "Durable Parent", cwd: "." });

        first.server.settings.patch({ subagentModels: ["faux/faux-1"] });
        const child = await first.server.subagents.spawn(parent.id, {
            prompt: "child task restart",
        });

        await waitFor(() => reportMessages(first.server, parent.id).length === 1);

        const reportRow = first.server.db.sqlite
            .prepare(
                "SELECT id, input_json, status FROM durable_tasks WHERE kind = 'orchestration.subagent-report' ORDER BY created_at ASC LIMIT 1",
            )
            .get() as { id: string; input_json: string; status: string } | undefined;

        assert.ok(reportRow);
        assert.equal(reportRow.status, "completed");

        const replayInput = JSON.parse(reportRow.input_json) as Record<string, unknown>;

        first.server.durable.createTask("orchestration.subagent-report", replayInput, {
            id: `subagent-report-replay:${randomUUID()}`,
        });
        await waitFor(() => {
            const replayed = first.server.db.sqlite
                .prepare(
                    "SELECT status FROM durable_tasks WHERE id LIKE 'subagent-report-replay:%'",
                )
                .get() as { status: string } | undefined;

            return replayed?.status === "completed";
        });
        assert.equal(reportMessages(first.server, parent.id).length, 1);

        await first.server.close();
        servers.splice(servers.indexOf(first.server), 1);

        const reopened = await startServer({ dbPath });
        const parentMessagesAfterReopen = reportMessages(reopened.server, parent.id);

        assert.equal(parentMessagesAfterReopen.length, 1);
        assert.equal(reopened.server.sessions.get(child.id).roleKind, "subagent");
    });

    test("single stall watch alerts parent once for stalled subagents and team members", async () => {
        const { server, faux } = await startServer({
            stall: { intervalMs: 60_000, thresholdMs: 1_000 },
        });
        const parent = server.sessions.create({ title: "Lead", cwd: "." });
        const subagent = server.sessions.create(
            { title: "Worker", cwd: "." },
            { parentSessionId: parent.id, roleKind: "subagent", reportPolicy: "always" },
        );
        const team = server.subagents.createTeam(parent.id, "Alpha");
        const teammate = server.sessions.create(
            { title: "Teammate", cwd: "." },
            {
                parentSessionId: parent.id,
                roleKind: "team_member",
                teamId: team.id,
                reportPolicy: "always",
            },
        );
        const now = Date.now();

        const insertStalledTask = (childId: string): string => {
            const taskId = randomUUID();

            server.db.sqlite
                .prepare(
                    `INSERT INTO durable_tasks
                        (id, kind, status, input_json, checkpoint_json, wake_at, created_at,
                         updated_at, phase, result_json, error)
                     VALUES (?, 'agent.turn', 'running', ?, 'null', NULL, ?, ?, 'run', NULL, NULL)`,
                )
                .run(
                    taskId,
                    JSON.stringify({
                        sessionId: childId,
                        requestId: `stall-${taskId}`,
                        text: "stalled",
                        attachments: [],
                    }),
                    now - 10_000,
                    now - 5_000,
                );

            return taskId;
        };

        insertStalledTask(subagent.id);
        insertStalledTask(teammate.id);

        const alertTexts = () =>
            server.messages
                .list(parent.id)
                .filter((message) => message.role === "user")
                .map((message) =>
                    message.content
                        .filter((block) => block.type === "text")
                        .map((block) => block.text)
                        .join("\n"),
                )
                .filter((text) => text.includes("Stall alert:"));
        const firstAlerts = await server.stallWatch.scanNow();

        assert.equal(firstAlerts, 2);
        await waitFor(() => alertTexts().length === 2);

        const secondAlerts = await server.stallWatch.scanNow();

        assert.equal(secondAlerts, 0);
        await delay(30);
        assert.equal(alertTexts().length, 2);

        const texts = alertTexts();

        assert.ok(
            texts.some((text) => text.includes("Stall alert:") && text.includes(subagent.id)),
        );
        assert.ok(
            texts.some(
                (text) =>
                    text.includes("Stall alert:") &&
                    text.includes(teammate.id) &&
                    text.includes("<linked-session-message"),
            ),
        );
        await waitFor(() => faux.state.callCount >= 1);
    });

    test("routes expose running board descriptions with zero task-kind conditionals", async () => {
        const { server } = await startServer();
        const parent = server.sessions.create({ title: "Board", cwd: "." });

        server.durable.registerTask<{ name: string }, unknown>({
            kind: "test.board",
            phases: {
                wait: (ctx) => {
                    ctx.sleepUntil(Date.now() + 60_000, "wait");
                },
            },
            describe: (task) => ({
                label: `Custom ${task.input.name}`,
                detail: "from describe callback",
                sessionId: parent.id,
            }),
        });
        server.durable.createTask("test.board", { name: "visible" });
        await waitFor(() => server.durable.listActive().some((task) => task.kind === "test.board"));

        const runningResponse = await server.app.request("/api/running", {
            headers: { "X-Pocket": "1" },
        });

        assert.equal(runningResponse.status, 200);
        const tasks = (await runningResponse.json()) as RunningTask[];
        const custom = tasks.find((task) => task.kind === "test.board");

        assert.ok(custom);
        assert.equal(custom.label, "Custom visible");
        assert.equal(custom.detail, "from describe callback");
        assert.equal(custom.sessionId, parent.id);
        assert.equal(custom.status, "sleeping");

        const spawnResponse = await server.app.request(`/api/sessions/${parent.id}/subagents`, {
            method: "POST",
            headers: { "X-Pocket": "1", "content-type": "application/json" },
            body: JSON.stringify({ prompt: "child task through route" }),
        });

        assert.equal(spawnResponse.status, 201);
        const spawned = (await spawnResponse.json()) as SubagentInfo;

        assert.equal(spawned.parentSessionId, parent.id);

        const listResponse = await server.app.request(
            `/api/subagents?parentSessionId=${parent.id}`,
            { headers: { "X-Pocket": "1" } },
        );
        const listed = (await listResponse.json()) as SubagentInfo[];

        assert.equal(listed.length, 1);
        assert.equal(listed[0]!.id, spawned.id);

        const stopResponse = await server.app.request(
            `/api/sessions/${parent.id}/subagents/${spawned.id}/stop`,
            { method: "POST", headers: { "X-Pocket": "1" } },
        );

        assert.equal(stopResponse.status, 200);

        const source = readFileSync(
            new URL("../src/orchestration/running-board.ts", import.meta.url),
            "utf8",
        );

        assert.equal(/switch\s*\(/.test(source), false);
        assert.equal(/\bif\s*\([^)]*\.kind\s*===/.test(source), false);
    });
});
