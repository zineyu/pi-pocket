import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { AppError } from "@pi-pocket/shared";
import { openDatabase, type PocketDatabase } from "../src/db/index.ts";
import { LimitGate } from "../src/models/limit-gate.ts";

const dbs: PocketDatabase[] = [];
const dirs: string[] = [];

afterEach(() => {
    for (const db of dbs.splice(0)) {
        try {
            db.close();
        } catch {
            // already closed
        }
    }

    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function tempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-limits-"));

    dirs.push(dir);

    return join(dir, "pocket.db");
}

function open(path = ":memory:"): PocketDatabase {
    const db = openDatabase(path);

    dbs.push(db);

    return db;
}

function fakeClock(start = 1_000_000) {
    let now = start;
    const sleepers: { at: number; resolve: () => void }[] = [];
    const sleep = (ms: number, signal?: AbortSignal) => {
        return new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
                reject(signal.reason ?? new Error("Aborted"));
                return;
            }

            const entry = {
                at: now + ms,
                resolve: () => {
                    signal?.removeEventListener("abort", onAbort);
                    resolve();
                },
            };
            const onAbort = () => reject(signal?.reason ?? new Error("Aborted"));

            signal?.addEventListener("abort", onAbort, { once: true });
            sleepers.push(entry);
        });
    };
    const advance = async (target: number) => {
        now = target;

        for (const sleeper of [...sleepers]) {
            if (sleeper.at <= now) {
                sleepers.splice(sleepers.indexOf(sleeper), 1);
                sleeper.resolve();
            }
        }

        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
    };

    return {
        now: () => now,
        sleep,
        advance,
        pending: () => sleepers.length,
    };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

function waitError(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(
        () => {
            throw new Error("Expected promise to reject");
        },
        (error: unknown) => error,
    );
}

describe("LimitGate", () => {
    test("persists a closed gate across reopen and probes with one canary after expiry", async () => {
        const path = tempDbPath();
        const first = open(path);
        const clock = fakeClock();

        first.sqlite
            .prepare(
                "INSERT INTO provider_limits (gate_key, kind, until_ms, tries, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            )
            .run("faux", "limit", clock.now() + 1000, 1, "usage limit", clock.now());
        first.close();
        dbs.pop();

        const second = open(path);
        const gate = new LimitGate(second.sqlite, {
            now: clock.now,
            sleep: clock.sleep,
            waitHours: () => 1,
        });
        const order: string[] = [];
        let active = 0;
        let maxActive = 0;
        const firstProbe = deferred<string>();
        const gateRow = gate.lookup("faux")!;

        assert.equal(gateRow.until, clock.now() + 1000);
        assert.equal(gateRow.tries, 1);

        const run = (name: string, result: string, hold = false) => {
            return gate.wait("faux", async () => {
                order.push(name);
                active += 1;
                maxActive = Math.max(maxActive, active);

                if (hold) {
                    const value = await firstProbe.promise;

                    active -= 1;

                    return value;
                }

                active -= 1;

                return result;
            });
        };

        const firstCall = run("first", "one", true);
        const secondCall = run("second", "two");

        await Promise.resolve();
        await Promise.resolve();
        assert.equal(order.length, 0);
        assert.equal(clock.pending(), 2);

        await clock.advance(clock.now() + 1000);
        assert.deepEqual(order, ["first"]);
        assert.equal(maxActive, 1);
        assert.equal(clock.pending(), 0);

        firstProbe.resolve("one");
        assert.equal(await firstCall, "one");
        assert.equal(await secondCall, "two");
        assert.deepEqual(order, ["first", "second"]);
        assert.equal(maxActive, 1);
        assert.equal(gate.lookup("faux"), undefined);
    });

    test("respects the wait budget and abort signal while closed", async () => {
        const db = open();
        const clock = fakeClock();
        let waitHours = 0;
        const gate = new LimitGate(db.sqlite, {
            now: clock.now,
            sleep: clock.sleep,
            waitHours: () => waitHours,
        });

        gate.close("faux", { until: clock.now() + 60_000, kind: "limit", reason: "limit" });

        const noWait = await waitError(gate.wait("faux", async () => "never"));

        assert.ok(noWait instanceof AppError);
        assert.equal(noWait.code, "rate_limited");

        waitHours = 1;
        const controller = new AbortController();
        const running = gate.wait("faux", async () => "never", {
            signal: controller.signal,
        });

        await Promise.resolve();
        controller.abort();
        const aborted = await waitError(running);

        assert.equal((aborted as Error).name, "AbortError");
        assert.equal(gate.lookup("faux")?.tries, 1);
    });

    test("reset opens one provider and releaseAll wakes all waiters", async () => {
        const db = open();
        const clock = fakeClock();
        const gate = new LimitGate(db.sqlite, {
            now: clock.now,
            sleep: clock.sleep,
            waitHours: () => 2,
        });

        gate.close("faux", { until: clock.now() + 60_000, reason: "faux limit" });
        gate.close("faux/other", { until: clock.now() + 60_000, reason: "model limit" });
        gate.close("other", { until: clock.now() + 60_000, reason: "other limit" });

        const fauxRun = gate.wait("faux", async () => "faux");
        const fauxModelRun = gate.wait("faux/other", async () => "model");

        await Promise.resolve();
        gate.reset("faux");
        assert.equal(await fauxRun, "faux");
        assert.equal(await fauxModelRun, "model");
        assert.notEqual(gate.lookup("other"), undefined);

        const otherRun = gate.wait("other", async () => "other");

        await Promise.resolve();
        gate.releaseAll();
        assert.equal(await otherRun, "other");
        assert.deepEqual(gate.list(), []);
    });
});
