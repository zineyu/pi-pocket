import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { openDatabase, type PocketDatabase } from "../src/db/index.ts";
import { DurableRunner } from "../src/durable/runner.ts";
import { IdempotencyStore } from "../src/services/idempotency.ts";

const tempDirs: string[] = [];
const openDbs: PocketDatabase[] = [];
const runners: DurableRunner[] = [];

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

function makeRunner(db: PocketDatabase): DurableRunner {
    const runner = new DurableRunner(db.sqlite);

    runners.push(runner);

    return runner;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function tick(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

async function waitForAsync(check: () => boolean, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!check()) {
        if (Date.now() >= deadline) {
            throw new Error("Timed out waiting for condition");
        }

        await delay(5);
    }
}

function registerSleepDemo(runner: DurableRunner, onFinish: () => void): void {
    runner.registerTask<{ label?: string }, { steps: string[] }>({
        kind: "demo",
        phases: {
            prepare: (ctx) => {
                ctx.checkpoint.set({ steps: ["prepare"] });
                ctx.transition("wait");
            },
            wait: (ctx) => {
                const checkpoint = ctx.checkpoint.get<{ steps: string[] }>();

                ctx.checkpoint.set({ steps: [...(checkpoint?.steps ?? []), "wait"] });
                ctx.sleepUntil(Date.now() + 250, "finish");
            },
            finish: (ctx) => {
                onFinish();
                const checkpoint = ctx.checkpoint.get<{ steps: string[] }>();
                const steps = [...(checkpoint?.steps ?? []), "finish"];

                ctx.checkpoint.set({ steps });
                ctx.complete({ steps });
            },
        },
        describe: (task) => ({ label: `demo ${task.phase ?? "idle"}` }),
    });
}

afterEach(async () => {
    for (const runner of runners.splice(0)) {
        await runner.stop();
    }

    for (const db of openDbs.splice(0)) {
        db.close();
    }

    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("DurableRunner", () => {
    test("multi-phase task checkpoints, sleeps across reopen, and completes once", async () => {
        const dbPath = tempDbPath();
        const db1 = openTestDb(dbPath);
        const runner1 = makeRunner(db1);
        let finishes1 = 0;

        registerSleepDemo(runner1, () => {
            finishes1 += 1;
        });

        const task = runner1.createTask("demo", { label: "persist" });

        assert.equal(task.status, "queued");
        runner1.start();
        await waitForAsync(() => runner1.getTask(task.id)?.status === "sleeping");

        const sleeping = runner1.getTask(task.id)!;

        assert.equal(sleeping.phase, "finish");
        assert.deepEqual(sleeping.checkpoint, { steps: ["prepare", "wait"] });
        assert.equal(finishes1, 0);

        await runner1.stop();
        await closeTestDb(db1);

        const db2 = openTestDb(dbPath);
        const runner2 = makeRunner(db2);
        let finishes2 = 0;

        registerSleepDemo(runner2, () => {
            finishes2 += 1;
        });

        runner2.start();
        await waitForAsync(() => runner2.getTask(task.id)?.status === "completed");

        const completed = runner2.getTask(task.id)!;

        assert.equal(finishes2, 1);
        assert.deepEqual(completed.result, { steps: ["prepare", "wait", "finish"] });
        assert.deepEqual(completed.checkpoint, { steps: ["prepare", "wait", "finish"] });

        await runner2.stop();
        runner2.start();
        await tick();
        assert.equal(finishes2, 1);
    });

    test("orphaned running task recovers from its committed checkpoint on reopen", async () => {
        const dbPath = tempDbPath();
        const db1 = openTestDb(dbPath);
        const runner1 = makeRunner(db1);

        runner1.registerTask({
            kind: "resume",
            phases: {
                work: async (ctx) => {
                    ctx.checkpoint.set({ attempt: "started" });
                    await new Promise<void>((resolve) => {
                        if (ctx.signal.aborted) {
                            resolve();

                            return;
                        }

                        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                },
                after: (ctx) => {
                    ctx.complete({ resumed: true });
                },
            },
        });

        const task = runner1.createTask("resume", {});

        runner1.start();
        await waitForAsync(
            () =>
                (runner1.getTask(task.id)?.checkpoint as { attempt?: string } | undefined)
                    ?.attempt === "started",
        );
        await runner1.stop();
        assert.equal(runner1.getTask(task.id)?.status, "running");
        await closeTestDb(db1);

        const db2 = openTestDb(dbPath);
        const runner2 = makeRunner(db2);
        let laterPhases = 0;

        runner2.registerTask({
            kind: "resume",
            phases: {
                work: (ctx) => {
                    const checkpoint = ctx.checkpoint.get<{ attempt?: string }>();

                    ctx.checkpoint.set({ attempt: checkpoint?.attempt, resumed: true });
                    ctx.transition("after");
                },
                after: (ctx) => {
                    laterPhases += 1;
                    ctx.complete({ resumed: true });
                },
            },
        });

        runner2.start();
        await waitForAsync(() => runner2.getTask(task.id)?.status === "completed");

        assert.equal(laterPhases, 1);
        assert.deepEqual(runner2.getTask(task.id)?.checkpoint, {
            attempt: "started",
            resumed: true,
        });
    });

    test("abort invokes onAbort and prevents further phases", async () => {
        const db = openTestDb();
        const runner = makeRunner(db);
        let onAbortCount = 0;
        let phaseRuns = 0;
        let secondRan = false;

        runner.registerTask({
            kind: "abortable",
            onAbort: (task) => {
                assert.equal(task.status, "aborted");
                onAbortCount += 1;
            },
            phases: {
                first: async (ctx) => {
                    phaseRuns += 1;
                    await new Promise<void>((resolve) => {
                        if (ctx.signal.aborted) {
                            resolve();

                            return;
                        }

                        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
                    });
                },
                second: (ctx) => {
                    secondRan = true;
                    ctx.complete({ ok: true });
                },
            },
        });

        const running = runner.createTask("abortable", {});

        runner.start();
        await waitForAsync(() => runner.getTask(running.id)?.status === "running");

        const aborted = await runner.abort(running.id);

        assert.equal(aborted.status, "aborted");

        const queued = runner.createTask("abortable", {});

        await runner.abort(queued.id);
        await tick();

        assert.equal(onAbortCount, 2);
        assert.equal(runner.getTask(running.id)?.status, "aborted");
        assert.equal(runner.getTask(queued.id)?.status, "aborted");
        assert.equal(phaseRuns, 1);
        assert.equal(secondRan, false);

        runner.start();
        await tick();
        assert.equal(phaseRuns, 1);
    });

    test("describe returns normalized board metadata from the registered hook", () => {
        const db = openTestDb();
        const runner = makeRunner(db);

        runner.registerTask({
            kind: "described",
            phases: {
                idle: (ctx) => {
                    ctx.sleepUntil(Date.now() + 10_000, "idle");
                },
            },
            describe: (task) => ({
                label: `Waiting in ${task.phase}`,
                detail: `input ${JSON.stringify(task.input)}`,
            }),
        });
        runner.registerTask({
            kind: "plain",
            phases: {
                only: (ctx) => {
                    ctx.complete();
                },
            },
        });

        const task = runner.createTask("described", { name: "demo" });
        const entry = runner.describe(task.id);

        assert.ok(entry);
        assert.equal(entry.id, task.id);
        assert.equal(entry.kind, "described");
        assert.equal(entry.status, "queued");
        assert.equal(entry.phase, "idle");
        assert.equal(entry.label, "Waiting in idle");
        assert.equal(entry.detail, 'input {"name":"demo"}');
        assert.equal(entry.wakeAt, null);

        const plain = runner.createTask("plain", {});

        assert.equal(runner.describe(plain.id)?.label, "plain");
        assert.equal(runner.describe("missing"), null);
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
