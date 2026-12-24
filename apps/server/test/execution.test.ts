import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import WebSocket from "ws";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
    AppError,
    type Approval,
    type BackgroundJob,
    type BackgroundOutput,
} from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import { runProcess, startProcess } from "../src/execution/run-process.ts";

const servers: PocketServer[] = [];
const sockets: WebSocket[] = [];
const tempDirs: string[] = [];
const WRITE_HEADERS = { "content-type": "application/json", "x-pocket": "1" };

afterEach(async () => {
    for (const socket of sockets.splice(0)) {
        socket.terminate();
    }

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

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);

        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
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

async function startServer(
    options: {
        background?: {
            maxBytes?: number;
            killGraceMs?: number;
            watchIntervalMs?: number;
            outputTailBytes?: number;
        };
    } = {},
) {
    const root = mkdtempSync(join(tmpdir(), "pi-pocket-execution-"));
    const authDir = mkdtempSync(join(tmpdir(), "pi-pocket-execution-auth-"));

    tempDirs.push(root, authDir);
    const runtime = await ModelRuntime.create({
        refreshOnCreate: false,
        modelsPath: null,
        authPath: join(authDir, "auth.json"),
    });
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });

    runtime.registerNativeProvider(faux.provider);
    const server = createPocketServer({
        dbPath: ":memory:",
        modelRuntime: runtime,
        uploadsDir: join(root, "uploads"),
        background: options.background ?? { watchIntervalMs: 60_000 },
    });

    servers.push(server);
    faux.setResponses(
        Array.from({ length: 10 }, () => (context: TranscriptContext) => {
            const prompt = contextPrompt(context);

            if (prompt.includes("<background-output")) {
                return fauxAssistantMessage([fauxText("parent saw background report")]);
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
    );
    server.settings.patch({
        defaultModel: { provider: "faux", modelId: "faux-1" },
    });

    return { server, faux };
}

describe("run-process bounded subprocess runner", () => {
    test("kills a SIGTERM-ignoring child via SIGKILL after the grace period", async () => {
        const script = `
            process.on("SIGTERM", () => {});
            process.stdout.write("ready\\n");
            setInterval(() => {}, 1000);
        `;
        let ready = false;
        const handle = startProcess(process.execPath, ["-e", script], {
            killGraceMs: 80,
            onOutput: () => {
                ready = true;
            },
        });

        await waitFor(() => ready);
        const started = Date.now();

        handle.stop(false);

        const result = await withTimeout(handle.done, 2_000, "SIGTERM escalation");

        assert.equal(result.aborted, true);
        assert.equal(result.signal, "SIGKILL");
        assert.ok(Date.now() - started < 2_000);

        const timedOut = await withTimeout(
            runProcess(
                process.execPath,
                ["-e", `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);`],
                { timeoutMs: 250, killGraceMs: 60 },
            ),
            2_000,
            "timeout escalation",
        );

        assert.equal(timedOut.timedOut, true);
        assert.equal(timedOut.signal, "SIGKILL");
    });

    test("clips output over maxBytes in head/tail/kill-on-limit modes and flags clipped", async () => {
        const head = await runProcess(
            process.execPath,
            ["-e", `process.stdout.write("A".repeat(5000));`],
            { maxBytes: 120, captureMode: "head" },
        );

        assert.equal(head.clipped, true);
        assert.equal(head.stdout.length, 120);
        assert.ok(head.stdout.startsWith("AAAA"));

        const tail = await runProcess(
            process.execPath,
            ["-e", `process.stdout.write("A".repeat(4000) + "TAIL-MARK");`],
            { maxBytes: 100, captureMode: "tail" },
        );

        assert.equal(tail.clipped, true);
        assert.equal(tail.stdout.length, 100);
        assert.ok(tail.stdout.endsWith("TAIL-MARK"));

        const killed = await withTimeout(
            runProcess(process.execPath, ["-e", `process.stdout.write("B".repeat(100000));`], {
                maxBytes: 80,
                captureMode: "kill-on-limit",
            }),
            2_000,
            "kill on limit",
        );

        assert.equal(killed.clipped, true);
        assert.ok(killed.stdout.length <= 80);

        const utf8Head = await runProcess(
            process.execPath,
            ["-e", `process.stdout.write("é".repeat(20));`],
            {
                maxBytes: 9,
                captureMode: "head",
            },
        );
        const utf8Tail = await runProcess(
            process.execPath,
            ["-e", `process.stdout.write("é".repeat(20));`],
            {
                maxBytes: 9,
                captureMode: "tail",
            },
        );

        assert.equal(utf8Head.clipped, true);
        assert.equal(utf8Head.stdout, "é".repeat(4));
        assert.equal(utf8Tail.clipped, true);
        assert.equal(utf8Tail.stdout, "é".repeat(4));
    });

    test("decodes chunk-safe UTF-8 lines across chunk boundaries and guards stdin EPIPE", async () => {
        const script = `
            const bytes = Buffer.from("héllo\\nこんにちは\\nlast", "utf8");
            let offset = 0;
            const timer = setInterval(() => {
                if (offset >= bytes.length) {
                    clearInterval(timer);
                    return;
                }
                const end = Math.min(bytes.length, offset + 3);
                process.stdout.write(bytes.subarray(offset, end));
                offset = end;
            }, 5);
        `;
        const lines: string[] = [];
        const result = await runProcess(process.execPath, ["-e", script], {
            onLine: (line) => lines.push(line),
            maxBytes: 10_000,
        });

        assert.equal(result.code, 0);
        assert.deepEqual(lines, ["héllo", "こんにちは", "last"]);

        const epipe = await runProcess(process.execPath, ["-e", "process.exit(0);"], {
            stdin: "x".repeat(500_000),
        });

        assert.equal(epipe.code, 0);
    });
});

describe("approvals and background execution", () => {
    test("approval resolves parked caller once, broadcasts WS events, and duplicate decision is 409", async () => {
        const { server } = await startServer();
        const session = server.sessions.create({ title: "Approvals", cwd: "." });
        const info = await server.listen(0);
        const socket = new WebSocket(`ws://${info.host}:${info.port}/ws`);
        const events: Array<{ type: string; [key: string]: unknown }> = [];

        sockets.push(socket);
        socket.on("message", (raw) => {
            events.push(JSON.parse(String(raw)) as { type: string });
        });
        await new Promise<void>((resolve, reject) => {
            socket.once("open", () => resolve());
            socket.once("error", reject);
        });
        await waitFor(() => events.some((event) => event.type === "hello"));

        let pendingResolutions = 0;
        const pending = server.approvals
            .requestApproval({
                sessionId: session.id,
                tool: "shell",
                summary: "Run destructive command",
                payload: { command: "rm -rf tmp" },
            })
            .then((approval) => {
                pendingResolutions += 1;

                return approval;
            });

        await waitFor(() => events.some((event) => event.type === "approval.created"));
        const createdEvent = events.find((event) => event.type === "approval.created")!;
        const created = createdEvent.approval as Approval;

        assert.equal(created.status, "pending");
        assert.equal(created.tool, "shell");

        const decisionResponse = await server.app.request(`/api/approvals/${created.id}`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ decision: "approve", decidedBy: "person" }),
        });

        assert.equal(decisionResponse.status, 200);
        const decided = (await decisionResponse.json()) as Approval;

        assert.equal(decided.status, "approved");
        assert.equal(decided.decidedBy, "person");

        const resolved = await withTimeout(pending, 1_000, "approval parked caller");

        assert.equal(resolved.status, "approved");
        assert.equal(pendingResolutions, 1);
        await waitFor(() => events.some((event) => event.type === "approval.resolved"));

        const duplicateResponse = await server.app.request(`/api/approvals/${created.id}`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ decision: "deny" }),
        });

        assert.equal(duplicateResponse.status, 409);
        assert.throws(
            () => server.approvals.decide(created.id, "deny"),
            (error: unknown) => error instanceof AppError && error.code === "conflict",
        );

        const controller = new AbortController();
        const abortedPending = server.approvals.requestApproval({
            sessionId: session.id,
            tool: "shell",
            summary: "Aborted call",
            signal: controller.signal,
        });

        await waitFor(
            () => events.filter((event) => event.type === "approval.created").length === 2,
        );
        controller.abort();

        const aborted = await withTimeout(abortedPending, 1_000, "aborted approval");

        assert.equal(aborted.status, "aborted");
        assert.equal(server.approvals.get(aborted.id).status, "aborted");
    });

    test("background jobs stream/collect output, stop ignoring children, report once, and recover orphans", async () => {
        const { server } = await startServer({
            background: {
                maxBytes: 128,
                killGraceMs: 60,
                watchIntervalMs: 60_000,
                outputTailBytes: 64,
            },
        });
        const session = server.sessions.create({ title: "Background", cwd: "." });

        const completed = await server.background.start(session.id, {
            command: `printf 'background-line\\n'`,
        });

        await waitFor(() => server.background.get(session.id, completed.id).status === "completed");

        const outputResponse = await server.app.request(
            `/api/sessions/${session.id}/background/${completed.id}/output`,
        );

        assert.equal(outputResponse.status, 200);
        const output = (await outputResponse.json()) as BackgroundOutput;

        assert.ok(output.output.includes("background-line"));

        await waitFor(() =>
            server.messages
                .list(session.id)
                .some(
                    (message) =>
                        message.role === "user" &&
                        message.content.some(
                            (block) =>
                                block.type === "text" &&
                                block.text.includes("<background-output") &&
                                block.text.includes("background-line"),
                        ),
                ),
        );
        await delay(40);
        const reportCount = server.messages
            .list(session.id)
            .filter(
                (message) =>
                    message.role === "user" &&
                    message.content.some(
                        (block) =>
                            block.type === "text" && block.text.includes("<background-output"),
                    ),
            ).length;

        assert.equal(reportCount, 1);

        const huge = await server.background.start(session.id, {
            command: `node -e "process.stdout.write('Z'.repeat(500));"`,
        });

        await waitFor(() => server.background.get(session.id, huge.id).status === "completed");
        const clipped = await server.background.output(session.id, huge.id);

        assert.equal(clipped.clipped, true);
        assert.ok(clipped.output.length <= 64);

        const stubborn = await server.background.start(session.id, {
            command: `node -e "process.on('SIGTERM', () => {}); process.stdout.write('ready\\\\n'); setInterval(() => {}, 1000);"`,
        });

        const stubbornDeadline = Date.now() + 4000;
        let stubbornOutput = "";

        while (!stubbornOutput.includes("ready")) {
            if (Date.now() >= stubbornDeadline) {
                throw new Error("Timed out waiting for stubborn background output");
            }

            stubbornOutput = (await server.background.output(session.id, stubborn.id)).output;
            await delay(10);
        }

        const stopStarted = Date.now();
        const stopResponse = await server.app.request(
            `/api/sessions/${session.id}/background/${stubborn.id}/stop`,
            { method: "POST", headers: { "x-pocket": "1" } },
        );

        assert.equal(stopResponse.status, 200);
        const stopped = (await stopResponse.json()) as BackgroundJob;

        assert.equal(stopped.status, "stopped");
        assert.ok(Date.now() - stopStarted < 2_000);

        const logsDir = server.background.logsDir;
        const orphanId = "orphan-job";
        const orphanLog = join(logsDir, `${orphanId}.log`);

        mkdirSync(logsDir, { recursive: true });
        writeFileSync(orphanLog, "orphan output\n");
        server.db.sqlite
            .prepare(
                `INSERT INTO background_jobs
                    (id, session_id, task_id, command, cwd, status, exit_code, log_path, started_at, ended_at)
                 VALUES (?, ?, NULL, 'echo orphan', '.', 'running', NULL, ?, ?, NULL)`,
            )
            .run(orphanId, session.id, orphanLog, Date.now());

        const recovered = await server.background.watch();

        assert.equal(recovered, 1);
        assert.equal(server.background.get(session.id, orphanId).status, "failed");

        const watchTasks = server.durable
            .listActive()
            .filter((task) => task.kind === "execution.background-watch");

        assert.equal(watchTasks.length, 1);
        assert.ok(
            server.durable.listActive().some((task) => task.kind === "execution.background-watch"),
        );
    });
});
