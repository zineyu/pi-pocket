import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { BoundedCache } from "../../src/server/kernel/cache.ts";
import { REBASED, REBASED_ON_DELETE } from "../../src/server/kernel/durable.ts";
import { Emitter } from "../../src/server/kernel/emitter.ts";
import {
    clampTimeoutMs,
    createPeriodicLoop,
    exponentialBackoff,
    MAX_TIMEOUT_MS,
    sleep,
} from "../../src/server/kernel/timers.ts";

describe("kernel/timers", () => {
    test("clampTimeoutMs and exponentialBackoff bound delays safely", () => {
        assert.equal(clampTimeoutMs(-5), 0);
        assert.equal(clampTimeoutMs(NaN), 0);
        assert.equal(clampTimeoutMs(12.9), 12);
        assert.equal(clampTimeoutMs(MAX_TIMEOUT_MS + 1000), MAX_TIMEOUT_MS);

        assert.equal(exponentialBackoff(0, { baseMs: 100, maxMs: 500 }), 100);
        assert.equal(exponentialBackoff(1, { baseMs: 100, maxMs: 500 }), 200);
        assert.equal(exponentialBackoff(4, { baseMs: 100, maxMs: 500 }), 500);
    });

    test("sleep resolves normally and honors AbortSignal with optional throw", async () => {
        await sleep(5);

        const pre = new AbortController();

        pre.abort();
        await sleep(5_000, { signal: pre.signal });
        await assert.rejects(() => sleep(5_000, { signal: pre.signal, throwOnAbort: true }));

        const mid = new AbortController();
        const pending = sleep(5_000, { signal: mid.signal, unref: true });

        setTimeout(() => mid.abort(), 15);
        await pending;
    });

    test("createPeriodicLoop prevents overlap, supports triggerNow, isolates errors, and stops cleanly", async () => {
        let active = 0;
        let maxActive = 0;
        let calls = 0;
        const errors: unknown[] = [];

        const loop = createPeriodicLoop(
            async (signal) => {
                calls += 1;
                active += 1;
                maxActive = Math.max(maxActive, active);

                try {
                    if (calls === 1) {
                        throw new Error("boom");
                    }

                    await sleep(25, { signal });
                } finally {
                    active -= 1;
                }
            },
            {
                intervalMs: 10_000,
                initialDelayMs: 5,
                onError: (err) => errors.push(err),
            },
        );

        loop.start();
        await sleep(20);
        loop.triggerNow();
        loop.triggerNow();
        await sleep(40);
        await loop.stop();

        assert.equal(maxActive, 1);
        assert.equal(errors.length, 1);
        assert.equal(calls, 2);
        assert.equal(loop.running, false);
    });
});

describe("kernel/cache", () => {
    test("BoundedCache supports LRU, FIFO, TTL expiration, and basic operations", () => {
        let now = 1000;
        const lru = new BoundedCache<string, number>({ maxSize: 2, ttlMs: 100, now: () => now });

        lru.set("a", 1).set("b", 2);
        assert.equal(lru.get("a"), 1);
        lru.set("c", 3);
        assert.equal(lru.has("b"), false);
        assert.equal(lru.get("a"), 1);
        assert.equal(lru.get("c"), 3);

        now = 1105;
        assert.equal(lru.get("a"), undefined);
        assert.equal(lru.has("c"), false);

        const fifo = new BoundedCache<string, number>({ maxSize: 2, lru: false });

        fifo.set("x", 1).set("y", 2);
        assert.equal(fifo.get("x"), 1);
        fifo.set("z", 3);
        assert.equal(fifo.has("x"), false);
        assert.equal(fifo.size, 2);
        fifo.delete("y");
        assert.equal(fifo.size, 1);
        fifo.clear();
        assert.equal(fifo.size, 0);
    });
});

describe("kernel/emitter", () => {
    test("Emitter iterates a snapshot, unsubscribes safely, and isolates errors", () => {
        const errors: unknown[] = [];
        const emitter = new Emitter<number>((err) => errors.push(err));
        const seen: number[] = [];

        let stopFirst: () => void = () => {};

        stopFirst = emitter.subscribe((value) => {
            seen.push(value);
            stopFirst();

            throw new Error("listener failed");
        });
        emitter.subscribe((value) => seen.push(value * 10));

        emitter.emit(2);
        emitter.emit(3);

        assert.deepEqual(seen, [2, 20, 30]);
        assert.equal(errors.length, 1);
        assert.equal(emitter.size, 1);
    });
});

describe("kernel/durable", () => {
    test("REBASED and REBASED_ON_DELETE match checkpoint policy", () => {
        assert.equal(REBASED.checkpointWhen({}, [], { deltasSinceBase: 63 } as never), false);
        assert.equal(REBASED.checkpointWhen({}, [], { deltasSinceBase: 64 } as never), true);

        assert.equal(
            REBASED_ON_DELETE.checkpointWhen({}, [["s", ["items", "1"]]], {
                deltasSinceBase: 1,
            } as never),
            false,
        );
        assert.equal(
            REBASED_ON_DELETE.checkpointWhen({}, [["d", ["items", "1"]]], {
                deltasSinceBase: 1,
            } as never),
            true,
        );
        assert.equal(
            REBASED_ON_DELETE.checkpointWhen({}, [["d", ["items", "1", "nested"]]], {
                deltasSinceBase: 1,
            } as never),
            false,
        );
    });
});
