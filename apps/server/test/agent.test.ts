import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import WebSocket from "ws";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxThinking,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
    ServerEventSchema,
    type Attachment,
    type Message,
    type QueueItem,
    type ServerEvent,
    type Session,
    type SubmitPromptResult,
} from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";

const servers: PocketServer[] = [];
const tempDirs: string[] = [];
const sockets: WebSocket[] = [];
const WRITE_HEADERS = { "content-type": "application/json", "x-pocket": "1" };

class TestClient {
    readonly ws: WebSocket;
    readonly events: ServerEvent[] = [];

    constructor(url: string) {
        this.ws = new WebSocket(url);
        this.ws.on("message", (raw, isBinary) => {
            if (isBinary) {
                return;
            }

            this.events.push(ServerEventSchema.parse(JSON.parse(String(raw))));
        });
    }

    async open(): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            this.ws.once("open", resolve);
            this.ws.once("error", reject);
        });
        await this.waitFor((event) => event.type === "hello", "hello");
    }

    async waitFor(
        predicate: (event: ServerEvent) => boolean,
        what: string,
        timeoutMs = 4000,
    ): Promise<ServerEvent> {
        const deadline = Date.now() + timeoutMs;

        while (!this.events.some(predicate)) {
            if (Date.now() >= deadline) {
                const summary = this.events.map((event) => {
                    if (event.type === "run.finished") {
                        return `run.finished:${event.status}`;
                    }

                    if (event.type === "run.started") {
                        return `run.started:${event.requestId}`;
                    }

                    if (event.type === "message.appended") {
                        return `message:${event.message.role}`;
                    }

                    return event.type;
                });

                throw new Error(`Timed out waiting for ${what}: ${summary.join(",")}`);
            }

            await delay(5);
        }

        return this.events.find(predicate)!;
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startAgentServer(options: { tokensPerSecond?: number } = {}) {
    const authDir = mkdtempSync(join(tmpdir(), "pi-pocket-agent-auth-"));

    tempDirs.push(authDir);
    const runtime = await ModelRuntime.create({
        refreshOnCreate: false,
        modelsPath: null,
        authPath: join(authDir, "auth.json"),
    });
    const faux = fauxProvider({
        models: [{ id: "faux-1" }],
        tokensPerSecond: options.tokensPerSecond ?? 4000,
    });

    runtime.registerNativeProvider(faux.provider);
    const uploadsDir = mkdtempSync(join(tmpdir(), "pi-pocket-agent-"));

    tempDirs.push(uploadsDir);
    const server = createPocketServer({
        dbPath: ":memory:",
        modelRuntime: runtime,
        uploadsDir,
    });

    servers.push(server);
    server.settings.patch({ defaultModel: { provider: "faux", modelId: "faux-1" } });

    return { server, faux, uploadsDir };
}

async function connect(server: PocketServer): Promise<TestClient> {
    const info = await server.listen(0);
    const client = new TestClient(`ws://${info.host}:${info.port}/ws`);

    sockets.push(client.ws);
    await client.open();

    return client;
}

function submit(server: PocketServer, sessionId: string, body: Record<string, unknown>) {
    return server.app.request(`/api/sessions/${sessionId}/submit`, {
        method: "POST",
        headers: WRITE_HEADERS,
        body: JSON.stringify(body),
    });
}

async function messagesOf(server: PocketServer, sessionId: string): Promise<Message[]> {
    const response = await server.app.request(`/api/sessions/${sessionId}/messages`);

    assert.equal(response.status, 200);

    return (await response.json()) as Message[];
}

function joinDeltas(events: readonly ServerEvent[], kind: "text" | "thinking"): string {
    let joined = "";

    for (const event of events) {
        if (event.type !== "run.delta") {
            continue;
        }

        if (kind === "text" && event.delta.type === "text") {
            joined += event.delta.text;
        } else if (kind === "thinking" && event.delta.type === "thinking") {
            joined += event.delta.thinking;
        }
    }

    return joined;
}

afterEach(async () => {
    for (const socket of sockets.splice(0)) {
        socket.removeAllListeners();
        socket.terminate();
    }

    for (const server of servers.splice(0)) {
        await server.close();
    }

    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("agent turn loop", () => {
    test("submit streams deltas over WS, persists messages, and dedupes requestId", async () => {
        const { server, faux } = await startAgentServer();
        const session = server.sessions.create({ title: "Chat", cwd: "." });

        faux.setResponses([
            fauxAssistantMessage([fauxThinking("plan"), fauxText("Hello from faux")]),
            fauxAssistantMessage([fauxText("must not run")]),
        ]);
        const ws = await connect(server);
        const response = await submit(server, session.id, {
            requestId: "req-1",
            text: "Hi there",
        });

        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()) as SubmitPromptResult, {
            requestId: "req-1",
            queued: false,
            queueId: null,
        });
        await ws.waitFor(
            (event) => event.type === "run.finished" && event.status === "completed",
            "completed run",
        );

        assert.ok(ws.events.some((event) => event.type === "run.started"));
        assert.equal(joinDeltas(ws.events, "text"), "Hello from faux");
        assert.equal(joinDeltas(ws.events, "thinking"), "plan");

        const appended = ws.events
            .filter((event) => event.type === "message.appended")
            .map((event) => event.type === "message.appended" && event.message);

        assert.equal(appended.length, 2);

        const messages = await messagesOf(server, session.id);

        assert.equal(messages.length, 2);
        assert.equal(messages[0]?.role, "user");
        assert.equal(messages[1]?.role, "assistant");
        assert.ok(messages[1]?.usage);
        assert.ok((messages[1]?.usage?.totalTokens ?? 0) > 0);
        assert.deepEqual(
            messages[1]?.content.map((block) => block.type),
            ["thinking", "text"],
        );

        const duplicate = await submit(server, session.id, {
            requestId: "req-1",
            text: "Duplicate request",
        });

        assert.equal(duplicate.status, 200);
        assert.deepEqual((await duplicate.json()) as SubmitPromptResult, {
            requestId: "req-1",
            queued: false,
            queueId: null,
        });
        await delay(80);
        assert.equal((await messagesOf(server, session.id)).length, 2);
        assert.equal(faux.state.callCount, 1);
    });

    test("stop cancels the active run, withdraws queued messages, and drains the next", async () => {
        const { server, faux } = await startAgentServer({ tokensPerSecond: 40 });
        const session = server.sessions.create({ title: "Queue", cwd: "." });

        faux.setResponses([
            fauxAssistantMessage([fauxText("slow response ".repeat(120))]),
            fauxAssistantMessage([fauxText("next reply")]),
            fauxAssistantMessage([fauxText("withdrawn reply")]),
        ]);
        const ws = await connect(server);
        const first = await submit(server, session.id, {
            requestId: "slow-1",
            text: "first",
        });

        assert.equal(first.status, 200);
        await ws.waitFor((event) => event.type === "run.delta", "first slow delta");

        const second = await submit(server, session.id, {
            requestId: "queued-2",
            text: "second",
            mode: "followUp",
        });
        const secondResult = (await second.json()) as SubmitPromptResult;

        assert.equal(secondResult.queued, true);
        assert.ok(secondResult.queueId);

        const third = await submit(server, session.id, {
            requestId: "queued-3",
            text: "withdraw me",
            mode: "steer",
        });
        const thirdResult = (await third.json()) as SubmitPromptResult;

        assert.equal(thirdResult.queued, true);
        assert.ok(thirdResult.queueId);

        const withdraw = await server.app.request(
            `/api/sessions/${session.id}/queue/${thirdResult.queueId}`,
            { method: "DELETE", headers: { "x-pocket": "1" } },
        );

        assert.equal(withdraw.status, 200);

        const stop = await server.app.request(`/api/sessions/${session.id}/stop`, {
            method: "POST",
            headers: { "x-pocket": "1" },
        });

        assert.equal(stop.status, 200);
        assert.deepEqual(await stop.json(), { stopped: true });
        await ws.waitFor(
            (event) =>
                event.type === "run.finished" &&
                event.status === "completed" &&
                ws.events.some(
                    (earlier) => earlier.type === "run.finished" && earlier.status === "stopped",
                ),
            "stopped then completed run",
        );

        const statuses = ws.events
            .filter((event) => event.type === "run.finished")
            .map((event) => event.type === "run.finished" && event.status);

        assert.deepEqual(statuses, ["stopped", "completed"]);

        const messages = await messagesOf(server, session.id);

        assert.equal(messages.filter((message) => message.role === "user").length, 2);
        assert.ok(
            messages.some(
                (message) =>
                    message.role === "assistant" &&
                    message.content.some(
                        (block) => block.type === "text" && block.text === "next reply",
                    ),
            ),
        );
        assert.ok(
            !messages.some(
                (message) =>
                    message.role === "assistant" &&
                    message.content.some(
                        (block) => block.type === "text" && block.text === "withdrawn reply",
                    ),
            ),
        );
        assert.equal(faux.state.callCount, 2);
    });

    test("queue edit and reorder apply atomically before draining", async () => {
        const { server, faux } = await startAgentServer({ tokensPerSecond: 40 });
        const session = server.sessions.create({ title: "Queue edit", cwd: "." });

        faux.setResponses([
            fauxAssistantMessage([fauxText("slow response ".repeat(120))]),
            fauxAssistantMessage([fauxText("queued reply two")]),
            fauxAssistantMessage([fauxText("queued reply edited")]),
        ]);
        const ws = await connect(server);

        await submit(server, session.id, {
            requestId: "active-queue-edit",
            text: "active prompt",
        });
        await ws.waitFor((event) => event.type === "run.delta", "active delta");

        const firstResponse = await submit(server, session.id, {
            requestId: "queue-edit-1",
            text: "queue one",
            mode: "followUp",
        });
        const firstItem = (await firstResponse.json()) as SubmitPromptResult;
        const secondResponse = await submit(server, session.id, {
            requestId: "queue-edit-2",
            text: "queue two",
            mode: "steer",
        });
        const secondItem = (await secondResponse.json()) as SubmitPromptResult;

        assert.ok(firstItem.queueId);
        assert.ok(secondItem.queueId);

        const initial = await server.app.request(`/api/sessions/${session.id}/queue`);

        assert.equal(initial.status, 200);
        assert.deepEqual(
            ((await initial.json()) as QueueItem[]).map((item) => item.text),
            ["queue one", "queue two"],
        );

        const edited = await server.app.request(
            `/api/sessions/${session.id}/queue/${firstItem.queueId}`,
            {
                method: "PATCH",
                headers: WRITE_HEADERS,
                body: JSON.stringify({ text: "queue one edited" }),
            },
        );

        assert.equal(edited.status, 200);
        assert.equal(((await edited.json()) as QueueItem).text, "queue one edited");

        const reordered = await server.app.request(`/api/sessions/${session.id}/queue/reorder`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ ids: [secondItem.queueId, firstItem.queueId] }),
        });

        assert.equal(reordered.status, 200);
        assert.deepEqual(
            ((await reordered.json()) as QueueItem[]).map((item) => item.text),
            ["queue two", "queue one edited"],
        );

        const rejected = await server.app.request(`/api/sessions/${session.id}/queue/reorder`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ ids: [secondItem.queueId] }),
        });

        assert.equal(rejected.status, 400);

        const stop = await server.app.request(`/api/sessions/${session.id}/stop`, {
            method: "POST",
            headers: { "x-pocket": "1" },
        });

        assert.equal(stop.status, 200);
        await ws.waitFor(
            (event) =>
                event.type === "run.finished" &&
                ws.events.filter((entry) => entry.type === "run.finished").length >= 3,
            "three finished runs",
        );

        const messages = await messagesOf(server, session.id);
        const userTexts = messages
            .filter((message) => message.role === "user")
            .map((message) => {
                const block = message.content.find((part) => part.type === "text");

                return block?.type === "text" ? block.text : "";
            });

        assert.deepEqual(userTexts, ["active prompt", "queue two", "queue one edited"]);
    });

    test("interrupt stops the active run, starts immediately, then drains queued work", async () => {
        const { server, faux } = await startAgentServer({ tokensPerSecond: 40 });
        const session = server.sessions.create({ title: "Interrupt", cwd: "." });

        faux.setResponses([
            fauxAssistantMessage([fauxText("active response ".repeat(120))]),
            fauxAssistantMessage([fauxText("interrupt reply")]),
            fauxAssistantMessage([fauxText("queued reply")]),
        ]);
        const ws = await connect(server);

        await submit(server, session.id, { requestId: "active-1", text: "start" });
        await ws.waitFor((event) => event.type === "run.delta", "first slow delta");
        await submit(server, session.id, {
            requestId: "queued-1",
            text: "queued prompt",
            mode: "followUp",
        });

        const interrupted = await server.app.request(`/api/sessions/${session.id}/interrupt`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ requestId: "interrupt-1", text: "change course" }),
        });

        assert.equal(interrupted.status, 200);
        assert.deepEqual((await interrupted.json()) as SubmitPromptResult, {
            requestId: "interrupt-1",
            queued: false,
            queueId: null,
        });
        await ws.waitFor(
            () =>
                ws.events.filter(
                    (event) => event.type === "run.finished" && event.status === "completed",
                ).length === 2 &&
                ws.events.some(
                    (event) => event.type === "run.finished" && event.status === "stopped",
                ),
            "interrupt and queued completion",
        );

        const messages = await messagesOf(server, session.id);
        const assistantTexts = messages
            .filter((message) => message.role === "assistant")
            .flatMap((message) =>
                message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
            );

        assert.ok(assistantTexts.includes("interrupt reply"));
        assert.ok(assistantTexts.includes("queued reply"));
        assert.equal(faux.state.callCount, 3);
    });

    test("fork copies history through the selected message independently", async () => {
        const { server, faux } = await startAgentServer({ tokensPerSecond: 10_000 });
        const session = server.sessions.create({ title: "Original", cwd: "." });

        faux.setResponses([
            fauxAssistantMessage([fauxText("answer one")]),
            fauxAssistantMessage([fauxText("answer two")]),
            fauxAssistantMessage([fauxText("child answer")]),
        ]);
        const ws = await connect(server);

        await submit(server, session.id, { requestId: "fork-1", text: "question one" });
        await ws.waitFor(
            () =>
                ws.events.filter(
                    (event) => event.type === "run.finished" && event.status === "completed",
                ).length === 1,
            "first turn",
        );
        await submit(server, session.id, { requestId: "fork-2", text: "question two" });
        await ws.waitFor(
            () =>
                ws.events.filter(
                    (event) => event.type === "run.finished" && event.status === "completed",
                ).length === 2,
            "second turn",
        );

        const original = await messagesOf(server, session.id);

        assert.equal(original.length, 4);

        const forkResponse = await server.app.request(`/api/sessions/${session.id}/fork`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({
                throughMessageId: original[1]!.id,
                title: "Forked",
            }),
        });

        assert.equal(forkResponse.status, 201);

        const child = (await forkResponse.json()) as Session;

        assert.equal(child.title, "Forked");
        assert.equal(child.forkedFromSessionId, session.id);

        const childMessages = await messagesOf(server, child.id);

        assert.equal(childMessages.length, 2);
        assert.equal(childMessages[0]?.role, "user");
        assert.equal(childMessages[1]?.role, "assistant");
        assert.deepEqual(
            childMessages[1]?.content.map((block) => (block.type === "text" ? block.text : "")),
            ["answer one"],
        );

        await submit(server, child.id, { requestId: "fork-child-1", text: "child question" });
        await ws.waitFor(
            (event) =>
                event.type === "message.appended" &&
                event.message.sessionId === child.id &&
                event.message.role === "assistant",
            "child answer",
        );
        assert.equal((await messagesOf(server, child.id)).length, 4);
        assert.equal((await messagesOf(server, session.id)).length, 4);
    });

    test("tool calls stream deltas and persist tool results through the built-in read tool", async () => {
        const { server, faux } = await startAgentServer({ tokensPerSecond: 10_000 });
        const workspace = mkdtempSync(join(tmpdir(), "pi-pocket-tools-"));

        tempDirs.push(workspace);
        writeFileSync(join(workspace, "note.txt"), "tool file contents");
        const session = server.sessions.create({ title: "Tools", cwd: workspace });

        faux.setResponses([
            fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], {
                stopReason: "toolUse",
            }),
            fauxAssistantMessage([fauxText("read complete")]),
        ]);
        const ws = await connect(server);
        const response = await submit(server, session.id, {
            requestId: "tool-1",
            text: "read note.txt",
        });

        assert.equal(response.status, 200);
        await ws.waitFor(
            (event) => event.type === "run.finished" && event.status === "completed",
            "tool turn",
        );
        assert.ok(
            ws.events.some(
                (event) => event.type === "run.delta" && event.delta.type === "toolCall",
            ),
        );

        const messages = await messagesOf(server, session.id);

        assert.deepEqual(
            messages.map((message) => message.role),
            ["user", "assistant", "tool", "assistant"],
        );

        const assistantCall = messages[1]?.content.find((block) => block.type === "toolCall");

        assert.ok(assistantCall && assistantCall.type === "toolCall");
        assert.equal(assistantCall.name, "read");

        const result = messages[2]?.content.find((block) => block.type === "toolResult");

        assert.ok(result && result.type === "toolResult");
        assert.equal(result.toolName, "read");
        assert.equal(result.isError, false);
        assert.ok(
            result.content.some(
                (block) => block.type === "text" && block.text.includes("tool file contents"),
            ),
        );
        assert.equal(
            messages[3]?.content.some(
                (block) => block.type === "text" && block.text === "read complete",
            ),
            true,
        );
    });

    test("attachments stream to disk with sanitized names, hashes, and image prompting", async () => {
        const { server, faux, uploadsDir } = await startAgentServer({ tokensPerSecond: 10_000 });
        const session = server.sessions.create({ title: "Attachments", cwd: "." });
        const body = "hello attachment";

        const textUpload = await server.app.request(
            `/api/sessions/${session.id}/attachments?name=${encodeURIComponent("../../evil name.txt")}`,
            {
                method: "POST",
                headers: { "content-type": "text/plain", "x-pocket": "1" },
                body,
            },
        );

        assert.equal(textUpload.status, 201);

        const attachment = (await textUpload.json()) as Attachment;

        assert.equal(attachment.name, "evil_name.txt");
        assert.equal(attachment.size, Buffer.byteLength(body));
        assert.equal(attachment.sha256, createHash("sha256").update(body).digest("hex"));
        assert.ok(existsSync(join(uploadsDir, session.id, `${attachment.id}-evil_name.txt`)));

        const huge = await server.app.request(
            `/api/sessions/${session.id}/attachments?name=huge.bin`,
            {
                method: "POST",
                headers: {
                    "content-type": "application/octet-stream",
                    "content-length": String(50 * 1024 * 1024 + 1),
                    "x-pocket": "1",
                },
                body: "x",
            },
        );

        assert.equal(huge.status, 413);

        const png = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
            "base64",
        );
        const imageUpload = await server.app.request(
            `/api/sessions/${session.id}/attachments?name=tiny.png`,
            {
                method: "POST",
                headers: { "content-type": "image/png", "x-pocket": "1" },
                body: png,
            },
        );

        assert.equal(imageUpload.status, 201);
        const image = (await imageUpload.json()) as Attachment;
        let sawContext = "";

        faux.setResponses([
            (request) => {
                sawContext = JSON.stringify(request.messages);

                return fauxAssistantMessage([fauxText("saw image")]);
            },
        ]);
        const ws = await connect(server);
        const response = await submit(server, session.id, {
            requestId: "img-1",
            text: "describe this",
            attachments: [image.id, attachment.id],
        });

        assert.equal(response.status, 200);
        await ws.waitFor(
            (event) => event.type === "run.finished" && event.status === "completed",
            "image run",
        );

        const messages = await messagesOf(server, session.id);
        const user = messages[0]!;

        assert.equal(user.role, "user");
        assert.ok(user.content.some((block) => block.type === "image"));
        assert.ok(
            user.content.some(
                (block) =>
                    block.type === "text" && block.text.includes("[Attachment: evil_name.txt]"),
            ),
        );
        assert.ok(sawContext.includes('"type":"image"'));
    });
});
