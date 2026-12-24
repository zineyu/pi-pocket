import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import { defineTask } from "@earendil-works/pi-durable";
import WebSocket from "ws";
import {
    decodeBinaryFrame,
    ServerEventSchema,
    type ClientMessage,
    type ServerEvent,
} from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import type { WsHubOptions } from "../src/http/ws.ts";

const servers: PocketServer[] = [];
const clients: TestClient[] = [];

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

class TestClient {
    readonly ws: WebSocket;
    readonly messages: ServerEvent[] = [];
    readonly binary: Uint8Array[] = [];
    readonly #autoPong: boolean;

    constructor(url: string, autoPong: boolean) {
        this.#autoPong = autoPong;
        this.ws = new WebSocket(url);
        this.ws.on("message", (raw, isBinary) => {
            if (isBinary) {
                this.binary.push(new Uint8Array(raw as Buffer));

                return;
            }

            const event = ServerEventSchema.parse(JSON.parse(String(raw)));

            this.messages.push(event);

            if (event.type === "ping" && this.#autoPong) {
                this.send({ type: "pong" });
            }
        });
    }

    async open(): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            this.ws.once("open", resolve);
            this.ws.once("error", reject);
        });
    }

    send(message: ClientMessage): void {
        this.ws.send(JSON.stringify(message));
    }

    async waitUntil(check: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
        const deadline = Date.now() + timeoutMs;

        while (!check()) {
            if (Date.now() >= deadline) {
                throw new Error(`Timed out waiting for ${what}`);
            }

            await delay(5);
        }
    }

    async waitFor(
        predicate: (event: ServerEvent) => boolean,
        what: string,
        timeoutMs = 2000,
    ): Promise<ServerEvent> {
        await this.waitUntil(
            () => this.messages.some((event) => predicate(event)),
            what,
            timeoutMs,
        );

        return this.messages.find((event) => predicate(event))!;
    }

    async waitForClose(timeoutMs = 2000): Promise<void> {
        if (this.ws.readyState === WebSocket.CLOSED) {
            return;
        }

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error("Timed out waiting for close")),
                timeoutMs,
            );

            this.ws.once("close", () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }
}

async function startServer(ws: WsHubOptions = {}) {
    const server = await createPocketServer({ dbPath: ":memory:", ws });

    servers.push(server);
    const info = await server.listen(0);

    return { server, baseUrl: `ws://${info.host}:${info.port}/ws` };
}

async function connect(url: string, autoPong = true): Promise<TestClient> {
    const client = new TestClient(url, autoPong);

    clients.push(client);
    await client.open();
    await client.waitFor((event) => event.type === "hello", "hello");

    return client;
}

afterEach(async () => {
    for (const client of clients.splice(0)) {
        client.ws.removeAllListeners();
        client.ws.terminate();
    }

    while (servers.length > 0) {
        await servers.pop()!.close();
    }
});

describe("hardened WebSocket transport", () => {
    test("heartbeat terminates sockets that miss two pongs and keeps healthy sockets", async () => {
        const { server, baseUrl } = await startServer({ heartbeatMs: 30, maxMissedPongs: 2 });
        const dead = await connect(baseUrl, false);
        const healthy = await connect(baseUrl, true);
        const closed = dead.waitForClose(2000);

        server.sessions.create({ title: "Alive", cwd: "." });
        await healthy.waitFor(
            (event) => event.type === "session.created" && event.session.title === "Alive",
            "first session event",
        );
        await closed;

        server.sessions.create({ title: "Still alive", cwd: "." });
        await healthy.waitFor(
            (event) => event.type === "session.created" && event.session.title === "Still alive",
            "second session event",
        );
        assert.equal(healthy.ws.readyState, WebSocket.OPEN);
    });

    test("pruned event history emits resync_required and replays retained events exactly", async () => {
        const { server, baseUrl } = await startServer({ maxEventRows: 2 });

        for (const title of ["One", "Two", "Three", "Four"]) {
            server.sessions.create({ title, cwd: "." });
        }

        assert.equal(server.ws.latestSeq(), 4);
        assert.equal(server.ws.pruneEvents(), 2);
        assert.equal(server.ws.minRetainedSeq(), 3);

        const stale = await connect(`${baseUrl}?sinceSeq=1`);
        const resync = await stale.waitFor(
            (event) => event.type === "resync_required",
            "resync_required",
        );

        assert.equal(resync.type === "resync_required" && resync.latestSeq, 4);
        assert.equal(resync.type === "resync_required" && resync.minRetainedSeq, 3);

        const caughtUp = await connect(`${baseUrl}?sinceSeq=2`);

        await caughtUp.waitFor(
            (event) => event.type === "session.created" && event.seq === 4,
            "replayed event 4",
        );

        const replayed = caughtUp.messages.filter((event) => event.type === "session.created");

        assert.deepEqual(
            replayed.map((event) => event.seq),
            [3, 4],
        );
        assert.equal(
            caughtUp.messages.some((event) => event.type === "resync_required"),
            false,
        );

        const syncing = await connect(baseUrl);

        syncing.send({ type: "sync", sinceSeq: 1 });
        await syncing.waitFor((event) => event.type === "resync_required", "sync resync");
    });

    test("age-based pruning keeps seq monotonic and reports resync", async () => {
        const { server, baseUrl } = await startServer({ eventRetentionMs: 1000 });

        server.sessions.create({ title: "Old 1", cwd: "." });
        server.sessions.create({ title: "Old 2", cwd: "." });
        assert.equal(server.ws.pruneEvents(Date.now() + 5000), 2);
        assert.equal(server.ws.latestSeq(), 2);
        assert.equal(server.ws.minRetainedSeq(), 3);

        const client = await connect(`${baseUrl}?sinceSeq=1`);
        const resync = await client.waitFor(
            (event) => event.type === "resync_required",
            "resync after age prune",
        );

        assert.equal(resync.type === "resync_required" && resync.latestSeq, 2);
        assert.equal(resync.type === "resync_required" && resync.minRetainedSeq, 3);

        server.sessions.create({ title: "New", cwd: "." });
        assert.equal(server.ws.latestSeq(), 3);
    });

    test("binary broadcast frames encode channel, stream, payload and honor subscriptions", async () => {
        const { server, baseUrl } = await startServer();
        const subscriber = await connect(baseUrl);
        const other = await connect(baseUrl);

        subscriber.send({ type: "subscribe", target: { kind: "stream", id: 42 } });
        subscriber.send({ type: "ping" });
        await subscriber.waitFor((event) => event.type === "pong", "first pong");

        const payload = new Uint8Array([0, 1, 2, 255]);
        const sent = server.ws.broadcastBinary(7, 0x01020304, payload, (client) =>
            client.subscriptions.has("stream:42"),
        );

        assert.equal(sent, 1);
        await subscriber.waitUntil(() => subscriber.binary.length === 1, "binary frame");

        const frame = decodeBinaryFrame(subscriber.binary[0]!);

        assert.ok(frame);
        assert.equal(frame.channelId, 7);
        assert.equal(frame.streamId, 0x01020304);
        assert.deepEqual([...frame.payload], [...payload]);
        await delay(60);
        assert.equal(other.binary.length, 0);

        subscriber.send({ type: "unsubscribe", target: { kind: "stream", id: 42 } });
        subscriber.send({ type: "ping" });
        await subscriber.waitUntil(
            () => subscriber.messages.filter((event) => event.type === "pong").length >= 2,
            "second pong",
        );

        const afterUnsubscribe = server.ws.broadcastBinary(7, 0x01020304, payload, (client) =>
            client.subscriptions.has("stream:42"),
        );

        assert.equal(afterUnsubscribe, 0);
    });

    test("broadcasts running.updated snapshots when durable tasks change", async () => {
        const { server, baseUrl } = await startServer();
        const client = await connect(baseUrl);

        const broadcastTask = defineTask<{ name: string }, { phase: "wait" }, null, object>({
            name: "test.broadcast",
            version: 1,
            initial: () => ({ phase: "wait" }),
            phases: {
                wait: async (_task, runtime, context) => {
                    await runtime.commit(
                        () => ({
                            status: "sleeping",
                            until: Date.now() + 60_000,
                            checkpoint: { phase: "wait" },
                        }),
                        context,
                    );
                },
            },
            abort: async (_task, runtime, context) => {
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                );
            },
        });

        server.tasks.registerTask(broadcastTask, ({ input }) => ({
            label: `Job ${input.name}`,
        }));
        await server.tasks.createTask(broadcastTask, { name: "alpha" });

        const updated = await client.waitFor(
            (event) =>
                event.type === "running.updated" &&
                event.tasks.some(
                    (task) => task.label === "Job alpha" && task.status === "sleeping",
                ),
            "running.updated with sleeping task",
        );

        assert.equal(
            updated.type === "running.updated" &&
                updated.tasks.find((task) => task.label === "Job alpha")?.status,
            "sleeping",
        );
    });

    test("broadcasts surface updates and removals", async () => {
        const { server, baseUrl } = await startServer();
        const client = await connect(baseUrl);
        const session = server.sessions.create({ title: "Surfaces", cwd: "." });
        const created = server.surfaces.create(session.id, {
            root: "title",
            components: { title: { type: "Text", text: "Hello" } },
            data: {},
        });

        const createdEvent = await client.waitFor(
            (event) => event.type === "surface.updated" && event.surface.id === created.id,
            "surface.updated on create",
        );

        assert.equal(
            createdEvent.type === "surface.updated" && createdEvent.surface.sessionId,
            session.id,
        );

        server.surfaces.update(created.id, { data: { name: "Ada" } });
        await client.waitFor(
            (event) =>
                event.type === "surface.updated" &&
                event.surface.id === created.id &&
                event.surface.pv === 2,
            "surface.updated on update",
        );

        server.surfaces.remove(created.id);
        const removed = await client.waitFor(
            (event) => event.type === "surface.removed" && event.id === created.id,
            "surface.removed",
        );

        assert.equal(removed.type === "surface.removed" && removed.sessionId, session.id);
    });

    test("congested sockets skip frames and receive resync_required once drained", async () => {
        const { server, baseUrl } = await startServer({ maxBufferedBytes: 0 });
        const client = await connect(baseUrl);

        server.sessions.create({ title: "Dropped", cwd: "." });

        const resync = await client.waitFor(
            (event) => event.type === "resync_required",
            "backpressure resync",
        );

        assert.equal(resync.seq, 1);
        assert.equal(resync.type === "resync_required" && resync.latestSeq, 1);
        assert.equal(
            client.messages.some((event) => event.type === "session.created"),
            false,
        );

        const sent = server.ws.broadcastBinary(1, 1, new Uint8Array([9]));

        assert.equal(sent, 0);
        await delay(60);
        assert.equal(client.binary.length, 0);
    });
});
