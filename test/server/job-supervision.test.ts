import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, test, type TestContext } from "vitest";
import { mock } from "../support/mocks.ts";
import { taskProcesses, type TaskProcesses } from "../../src/server/execution/processes/index.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BackgroundDoc, LinkedSessionPeersDoc, SessionsDoc } from "../../src/server/docs.ts";
import { createHandler } from "../../src/server/http/index.ts";
import {
    type JobSupervision,
    readJobSupervision,
} from "../../src/server/execution/job-supervision.ts";

const model = scriptedModel();
const secret = "never-share-this-command-or-directory";
let app: App;
let server: Server;
let base: string;

beforeAll(async () => {
    app = await openApp(model);
    await app.setExtensionEnabled(owner(app), "agent-teams.ts", false);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/c`;
});

afterAll(async () => {
    if (server !== undefined) {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
    }

    await app?.close();
    cleanUp();
});

function page(id: ConversationId, token: string, after?: string) {
    return fetch(`${base}/${id}/background/jobs${after === undefined ? "" : `?after=${after}`}`, {
        headers: { authorization: `Bearer ${token}`, "x-pocket": "1" },
    });
}

async function seed(id: ConversationId): Promise<void> {
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(BackgroundDoc, id);

        doc.items.bbbbbb = {
            id: "bbbbbb",
            jobId: "aaaaaa",
            attempt: 2,
            resumedFrom: "aaaaaa",
            cwd: secret,
            command: secret,
            pid: 123456,
            status: "exited",
            code: 0,
            startedAt: 4,
            endedAt: 5,
            notify: false,
            read: 0,
            taskId: 1 as never,
        };
        doc.adverse = [
            {
                jobId: "aaaaaa",
                attemptId: "aaaaaa",
                attempt: 1,
                startedAt: 1,
                endedAt: 2,
                outcome: "timeout",
                status: "stopped",
            },
        ];
    }, context);
}

async function worker(lead: ConversationId) {
    const id = await newSession(app);
    const address = `session-${crypto.randomUUID()}`;

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.linkedFrom = { id: Number(lead) };
        (await tx.doc(LinkedSessionPeersDoc, lead)).peers[address] = Number(id);
    }, context);
    await seed(id);

    return { id, address };
}

async function guardedFixture(t: TestContext) {
    const id = await newSession(app);
    const original = owner(app).id;
    const processes = Object.getPrototypeOf(taskProcesses()) as TaskProcesses;
    let requester: string | undefined = original;

    mock.method(app.attribution, "requesterOf", () => requester);
    mock.method(processes, "unsupported", async () => undefined);
    mock.method(processes, "left", async () => []);
    const members = mock.method(processes, "members", async () => []);
    const signal = mock.method(processes, "signal", async () => {});
    const spawn = mock.method(processes, "spawn", async () => {
        throw new Error("Unexpected fake spawn");
    });

    await seed(id);
    await app.harness.commit(async (tx) => {
        (await tx.doc(BackgroundDoc, id)).items.bbbbbb!.requestedBy = original;
    }, context);

    return {
        id,
        change: () => {
            requester = "someone-else";
        },
        members,
        signal,
        spawn,
        target: { jobId: "aaaaaa", expectedAttempt: "bbbbbb" },
    };
}

test("a requester change during the resume probe cannot reserve a new attempt", async (t) => {
    const { id, change, members, target, spawn } = await guardedFixture(t);

    members.mockImplementation(async () => {
        change();

        return [];
    });
    const before = await app.harness.snapshot(BackgroundDoc, id, context);

    await assert.rejects(
        app.background.controlJob(id, {
            action: "start",
            ...target,
            command: "synthetic",
            key: "guard-test",
        }),
        { code: "forbidden" },
    );
    assert.deepEqual(await app.harness.snapshot(BackgroundDoc, id, context), before);
    assert.equal(spawn.mock.calls.length, 0);
});

test("a requester change after reservation prevents spawn", async (t) => {
    const { id, change, target, spawn } = await guardedFixture(t);
    const before = app.background.beforeSpawn;

    t.onTestFinished(() => {
        app.background.beforeSpawn = before;
    });
    app.background.beforeSpawn = async () => change();
    await assert.rejects(
        app.background.controlJob(id, { action: "start", ...target, command: "synthetic" }),
        { code: "forbidden" },
    );
    assert.equal(spawn.mock.calls.length, 0);
});

test("a queued durable abort checks the tool requester at admission", async (t) => {
    const { id, change, target, signal } = await guardedFixture(t);

    await app.harness.commit(async (tx) => {
        (await tx.doc(BackgroundDoc, id)).items.bbbbbb!.status = "running";
    }, context);
    const cancelled: boolean[] = [];
    const abort = mock.method(
        app.harness,
        "abortTask",
        async (...[_task, admission]: Parameters<typeof app.harness.abortTask>) => {
            cancelled.push(admission.abortSignal?.aborted ?? false);
            change();
            cancelled.push(admission.abortSignal?.aborted ?? false);
            admission.abortSignal?.throwIfAborted();

            return "terminal" as const;
        },
    );

    await assert.rejects(app.background.controlJob(id, { action: "stop", ...target }), {
        code: "forbidden",
    });
    assert.equal(abort.mock.calls.length, 1);
    assert.deepEqual(cancelled, [false, true]);
    assert.equal(signal.mock.calls.length, 0);
    assert.equal(
        (await app.harness.snapshot(BackgroundDoc, id, context))?.items.bbbbbb?.status,
        "running",
    );
});

test("a guarded stop cannot escalate for a replacement requester; a signed-in human can still stop", async (t) => {
    const { id, change, target, members, signal } = await guardedFixture(t);
    const before = await app.harness.snapshot(BackgroundDoc, id, context);
    const grace = app.background.timing.grace;

    t.onTestFinished(() => {
        app.background.timing.grace = grace;
    });
    app.background.timing.grace = 0;
    members.mockImplementation(async () => [123456]);
    signal.mockImplementation(async () => change());
    await assert.rejects(app.background.controlJob(id, { action: "stop", ...target }), {
        code: "forbidden",
    });
    assert.deepEqual(
        signal.mock.calls.map((c) => c[1]),
        ["SIGTERM"],
    );
    assert.deepEqual(await app.harness.snapshot(BackgroundDoc, id, context), before);

    const stop = await fetch(`${base}/${id}/background/1/stop`, {
        method: "POST",
        headers: { authorization: `Bearer ${app.config.ownerToken}`, "x-pocket": "1" },
    });

    assert.equal(stop.status, 200);
    assert.deepEqual(
        signal.mock.calls.map((c) => c[1]),
        ["SIGTERM", "SIGTERM", "SIGKILL"],
    );
});

test("an explicit read sees archived workers with reports and notify off; a peer address alone grants nothing", async () => {
    const lead = await newSession(app);
    const child = await worker(lead);
    const grandchild = await worker(child.id);
    const unrelated = await newSession(app);

    await say(app, lead, "hello");
    await seed(lead);
    await seed(unrelated);
    await app.harness.commit(async (tx) => {
        const sessions = await tx.doc(SessionsDoc);
        const peers = await tx.doc(LinkedSessionPeersDoc, lead);

        sessions.items[String(lead)]!.linkedReports = false;
        sessions.items[String(child.id)]!.archived = true;
        peers.peers[`session-${crypto.randomUUID()}`] = Number(grandchild.id);
        peers.peers[`session-${crypto.randomUUID()}`] = Number(unrelated);
    }, context);
    const calls = model.state.callCount;
    const data = await readJobSupervision(app, lead);

    assert.deepEqual(data.current.map((r) => r.worker).sort(), ["self", child.address].sort());
    assert.deepEqual(data.failures.map((r) => r.worker).sort(), ["self", child.address].sort());
    assert.ok(
        data.current.every(
            (r) => r.attempt === 2 && r.resumedFrom === "aaaaaa" && r.outcome === "exited",
        ),
    );
    assert.ok(data.failures.every((r) => r.attempt === 1 && r.outcome === "timeout"));
    assert.doesNotMatch(JSON.stringify(data), /never-share|taskId|conversationId|command|123456/);
    assert.equal(data.truncated, false);
    assert.equal(model.state.callCount, calls);
});
test("running status does not confirm a live process without fresh evidence", async (t) => {
    const lead = await newSession(app);
    const at = app.now();
    const base = {
        status: "running",
        startedAt: 0,
        attempt: 1,
        jobId: "aaaaaa",
        attemptId: "aaaaaa",
    } as const;

    mock.method(app.background, "jobs", async () => ({
        jobs: [
            { ...base, processAlive: true },
            { ...base, processAlive: true, processObservedAt: at - 60_000 },
            { ...base, processAlive: true, processObservedAt: at },
            { ...base, processAlive: false, processObservedAt: at },
            { ...base, processAlive: true, processObservedAt: at + 60_000 },
        ],
        recentAdverse: [],
        truncated: true,
    }));
    const { current, truncated, next } = await readJobSupervision(app, lead, owner(app));

    assert.equal(truncated, true, "a truncated session is still marked on the last worker page");
    assert.equal(next, undefined);

    assert.deepEqual(
        current.map((r) => [r.processFreshness, r.processAlive]),
        [
            ["unknown", undefined],
            ["stale", true],
            ["fresh", true],
            ["fresh", false],
            ["unknown", undefined],
        ],
    );
});
test("page every authorized direct worker, including its retained failures, without scanning worker documents beyond the page", async (t) => {
    const lead = await newSession(app);
    const addresses: string[] = [];

    await seed(lead);

    for (let i = 0; i < 10; i++) {
        addresses.push((await worker(lead)).address);
    }

    const reads = mock.method(app.background, "jobs");
    const seen: string[] = [];
    const failed: string[] = [];
    let cursor: string | undefined;

    do {
        const first = cursor === undefined;
        const before = reads.mock.calls.length;
        const response = await page(lead, app.config.ownerToken, cursor);

        assert.equal(response.status, 200);
        const data = (await response.json()) as JobSupervision;

        assert.ok(reads.mock.calls.length - before <= (first ? 4 : 3));
        assert.equal(data.truncated, data.next !== undefined);
        assert.equal(
            data.current.some((r) => r.worker === "self"),
            first,
        );
        assert.ok(data.next === undefined || addresses.includes(data.next));
        seen.push(...data.current.map((r) => r.worker));
        failed.push(...data.failures.map((r) => r.worker));
        assert.ok(seen.length <= addresses.length + 1, "the cursor must advance");
        cursor = data.next;
    } while (cursor !== undefined);

    assert.deepEqual(seen.sort(), ["self", ...addresses].sort());
    assert.deepEqual(failed.sort(), seen);
    assert.equal((await page(lead, app.config.ownerToken, "123")).status, 400);
});
