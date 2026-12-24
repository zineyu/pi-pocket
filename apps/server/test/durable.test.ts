import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { defineTask } from "@earendil-works/pi-durable";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import { openDatabase, type PocketDatabase } from "../src/db/index.ts";
import { IdempotencyStore } from "../src/services/idempotency.ts";

const tempDirs: string[] = [];
const openDbs: PocketDatabase[] = [];
const servers: PocketServer[] = [];

function tempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-durable-"));

    tempDirs.push(dir);

    return join(dir, "pocket.db");
}

function openTestDb(dbPath = ":memory:"): PocketDatabase {
    const db = openDatabase(dbPath);

    openDbs.push(db);

    return db;
}

async function closeTestDb(db: PocketDatabase): Promise<void> {
    const index = openDbs.indexOf(db);

    if (index >= 0) {
        openDbs.splice(index, 1);
    }

    db.close();
}

async function startServer(dbPath = ":memory:"): Promise<PocketServer> {
    const server = await createPocketServer({ dbPath });

    servers.push(server);

    return server;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function tick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

async function waitForAsync(
    check: () => boolean | Promise<boolean>,
    timeoutMs = 3000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!(await check())) {
        if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for condition");
        }

        await delay(5);
    }
}

type SleepState =
    | { phase: "prepare"; steps: string[] }
    | { phase: "wait"; steps: string[] }
    | { phase: "finish"; steps: string[] };

function sleepDemoTask(onFinish: () => void) {
    return defineTask<{ label?: string }, SleepState, { steps: string[] }, object>({
        name: "demo",
        version: 1,
        initial: () => ({ phase: "prepare", steps: [] }),
        phases: {
            prepare: async (task, runtime, context) => {
                await runtime.commit(
                    () => ({
                        status: "running",
                        checkpoint: {
                            phase: "wait",
                            steps: [...task.state.checkpoint.steps, "prepare"],
                        },
                    }),
                    context,
                );
            },
            wait: async (task, runtime, context) => {
                await runtime.commit(
                    () => ({
                        status: "sleeping",
                        until: Date.now() + 50,
                        checkpoint: {
                            phase: "finish",
                            steps: [...task.state.checkpoint.steps, "wait"],
                        },
                    }),
                    context,
                );
            },
            finish: async (task, runtime, context) => {
                onFinish();
                const steps = [...task.state.checkpoint.steps, "finish"];

                await runtime.commit(
                    () => ({
                        status: "terminal",
                        outcome: { status: "completed", result: { steps } },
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
}

afterEach(async () => {
    for (const server of servers.splice(0).reverse()) {
        await server.close();
    }

    for (const db of openDbs.splice(0)) {
        db.close();
    }

    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("TaskService", () => {
    test("native pi-durable task sleeps across reopen and completes once", async () => {
        const dbPath = tempDbPath();
        const server1 = await startServer(dbPath);
        let finishes1 = 0;
        const task1 = sleepDemoTask(() => {
            finishes1 += 1;
        });

        server1.tasks.registerTask(task1);
        const taskId = await server1.tasks.createTask(task1, { label: "persist" });

        await waitForAsync(
            async () => (await server1.tasks.getTask(taskId))?.state.status === "sleeping",
        );
        const sleeping = await server1.tasks.getTask(taskId);

        assert.ok(sleeping);
        assert.equal(sleeping.state.status, "sleeping");
        assert.equal(
            sleeping.state.status === "sleeping" ? sleeping.state.checkpoint.phase : "",
            "finish",
        );
        assert.deepEqual(
            sleeping.state.status === "sleeping" ? sleeping.state.checkpoint.steps : [],
            ["prepare", "wait"],
        );
        assert.equal(finishes1, 0);

        await server1.close();
        servers.splice(servers.indexOf(server1), 1);

        const server2 = await startServer(dbPath);
        let finishes2 = 0;

        server2.tasks.registerTask(
            sleepDemoTask(() => {
                finishes2 += 1;
            }),
        );
        await waitForAsync(
            async () => (await server2.tasks.getTask(taskId))?.state.status === "terminal",
        );
        const completed = await server2.tasks.getTask(taskId);

        assert.ok(completed);

        const outcome = completed.state.status === "terminal" ? completed.state.outcome : null;

        assert.equal(outcome?.status, "completed");
        assert.equal(finishes2, 1);
        assert.deepEqual(outcome?.status === "completed" ? outcome.result : null, {
            steps: ["prepare", "wait", "finish"],
        });

        await server2.close();
        servers.splice(servers.indexOf(server2), 1);

        const server3 = await startServer(dbPath);

        server3.tasks.registerTask(
            sleepDemoTask(() => {
                finishes2 += 1;
            }),
        );
        await tick();
        assert.equal(finishes2, 1);
    });

    test("abort invokes the abort handler and prevents later phases", async () => {
        const server = await startServer();
        let abortRuns = 0;
        let phaseRuns = 0;
        let secondRan = false;
        const abortable = defineTask<
            Record<string, never>,
            { phase: "first" | "second" },
            null,
            object
        >({
            name: "abortable",
            version: 1,
            initial: () => ({ phase: "first" }),
            phases: {
                first: async (_task, runtime) => {
                    phaseRuns += 1;
                    await new Promise<void>((resolve) => {
                        if (runtime.signal.aborted) {
                            resolve();
                            return;
                        }

                        runtime.signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                },
                second: async (_task, runtime, context) => {
                    secondRan = true;
                    await runtime.commit(
                        () => ({
                            status: "terminal",
                            outcome: { status: "completed", result: null },
                        }),
                        context,
                    );
                },
            },
            abort: async (_task, runtime, context) => {
                abortRuns += 1;
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                );
            },
        });

        server.tasks.registerTask(abortable);
        const taskId = await server.tasks.createTask(abortable, {});

        await waitForAsync(
            async () => (await server.tasks.getTask(taskId))?.state.status === "running",
        );
        await server.tasks.abort(taskId);
        await tick();

        const task = await server.tasks.getTask(taskId);

        assert.ok(task);
        assert.equal(task.state.status, "terminal");
        assert.equal(task.state.status === "terminal" ? task.state.outcome.status : "", "aborted");
        assert.equal(abortRuns, 1);
        assert.equal(phaseRuns, 1);
        assert.equal(secondRan, false);
    });

    test("listActive projects registered task metadata", async () => {
        const server = await startServer();
        const described = defineTask<{ name: string }, { phase: "idle" }, null, object>({
            name: "described",
            version: 1,
            initial: () => ({ phase: "idle" }),
            phases: {
                idle: async (_task, runtime, context) => {
                    await runtime.commit(
                        () => ({
                            status: "sleeping",
                            until: Date.now() + 10_000,
                            checkpoint: { phase: "idle" },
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

        server.tasks.registerTask(described, ({ input, phase }) => ({
            label: `Waiting in ${phase}`,
            detail: `input ${JSON.stringify(input)}`,
        }));
        await server.tasks.createTask(described, { name: "demo" });

        await waitForAsync(async () =>
            (await server.tasks.listActive()).some(
                (task) => task.kind === "described" && task.status === "sleeping",
            ),
        );
        const entry = (await server.tasks.listActive()).find((task) => task.kind === "described");

        assert.ok(entry);
        assert.equal(entry.kind, "described");
        assert.equal(entry.phase, "idle");
        assert.equal(entry.label, "Waiting in idle");
        assert.equal(entry.detail, 'input {"name":"demo"}');
        assert.equal(entry.wakeAt !== null, true);
    });
});

describe("IdempotencyStore", () => {
    test("replays cached results across reopen and prunes expired keys", async () => {
        const dbPath = tempDbPath();
        const db1 = openTestDb(dbPath);
        const store1 = new IdempotencyStore(db1.sqlite);
        let runs = 0;

        const first = await store1.runOnce("scope", "k1", 60_000, async () => {
            runs += 1;

            return { value: 7 };
        });

        assert.deepEqual(first, { value: 7 });

        const second = await store1.runOnce("scope", "k1", 60_000, () => {
            runs += 1;

            return { value: 99 };
        });

        assert.deepEqual(second, { value: 7 });
        assert.equal(runs, 1);
        assert.deepEqual(store1.lookup("scope", "k1"), { value: 7 });

        const otherScope = await store1.runOnce("other", "k1", 60_000, () => ({ value: 2 }));

        assert.deepEqual(otherScope, { value: 2 });
        assert.equal(runs, 1);

        let concurrentRuns = 0;
        const [concurrentA, concurrentB] = await Promise.all([
            store1.runOnce("scope", "concurrent", 60_000, async () => {
                concurrentRuns += 1;
                await delay(15);

                return 5;
            }),
            store1.runOnce("scope", "concurrent", 60_000, async () => {
                concurrentRuns += 1;
                await delay(15);

                return 6;
            }),
        ]);

        assert.equal(concurrentRuns, 1);
        assert.equal(concurrentA, 5);
        assert.equal(concurrentB, 5);

        await closeTestDb(db1);

        const db2 = openTestDb(dbPath);
        const store2 = new IdempotencyStore(db2.sqlite);

        assert.deepEqual(store2.lookup("scope", "k1"), { value: 7 });
        assert.deepEqual(
            await store2.runOnce("scope", "k1", 60_000, () => {
                runs += 1;

                return { value: 3 };
            }),
            { value: 7 },
        );
        assert.equal(runs, 1);

        await store2.runOnce("scope", "short", -1, () => "expired");
        assert.equal(store2.lookup("scope", "short"), undefined);
        assert.equal(await store2.runOnce("scope", "short", 60_000, () => "fresh"), "fresh");
        assert.equal(store2.lookup("scope", "short"), "fresh");

        assert.ok(store2.prune(Date.now() + 120_000) >= 2);
        assert.equal(store2.lookup("scope", "k1"), undefined);
        assert.deepEqual(await store2.runOnce("scope", "k1", 60_000, () => ({ value: 8 })), {
            value: 8,
        });
    });
});
