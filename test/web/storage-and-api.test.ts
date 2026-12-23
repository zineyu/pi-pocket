import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";

const { createStorageBucket } = (await import(
    new URL("../../web/core/storage.js", import.meta.url).href
)) as {
    createStorageBucket(
        backing: () => Storage,
        options?: { prefix?: string },
    ): {
        get(key: string): string | null;
        set(key: string, value: unknown): boolean;
        remove(key: string): boolean;
        getJson<T>(key: string, fallback?: T | (() => T), validate?: (v: unknown) => boolean): T;
        setJson(key: string, value: unknown): boolean;
        getNumber(key: string, fallback?: number | null): number | null;
        getBool(key: string, fallback?: boolean): boolean;
        setBool(key: string, value: boolean): boolean;
        keys(subPrefix?: string): string[];
        clearPrefix(subPrefix?: string): void;
    };
};

const { createPersonStorage } = (await import(
    new URL("../../web/core/person-storage.js", import.meta.url).href
)) as {
    createPersonStorage(storage: () => Storage): {
        identify(signedIn: string | null): void;
        get(key: string): string | null;
        set(key: string, value: string | null): boolean;
        getJson<T>(key: string, fallback?: T | (() => T), validate?: (v: unknown) => boolean): T;
        setJson(key: string, value: unknown): boolean;
        clear(): void;
    };
};

const { api, apiRequest, ApiError, NETWORK_ERROR_MESSAGE } = (await import(
    new URL("../../web/core/api-client.js", import.meta.url).href
)) as {
    api(path: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>;
    apiRequest(path: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>;
    ApiError: new (status: number, message: string) => Error & { status: number };
    NETWORK_ERROR_MESSAGE: string;
};

function memoryStorage(entries: Record<string, string> = {}): Storage {
    const saved = new Map(Object.entries(entries));

    return {
        get length() {
            return saved.size;
        },
        key: (index) => [...saved.keys()][index] ?? null,
        getItem: (key) => saved.get(key) ?? null,
        setItem: (key, value) => void saved.set(key, value),
        removeItem: (key) => void saved.delete(key),
        clear: () => saved.clear(),
    };
}

const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
});

describe("web/core/storage", () => {
    test("supports typed JSON, number, bool, keys, and clearPrefix helpers", () => {
        const disk = memoryStorage();
        const bucket = createStorageBucket(() => disk, { prefix: "pocket." });

        assert.deepEqual(
            bucket.getJson("missing", () => ({ a: 1 })),
            { a: 1 },
        );
        bucket.setJson("obj", { ok: true });
        assert.deepEqual(bucket.getJson("obj"), { ok: true });

        bucket.set("bad", "{broken");
        assert.deepEqual(bucket.getJson("bad", []), []);
        assert.deepEqual(bucket.getJson("obj", [], Array.isArray), []);

        bucket.set("num", "42.5");
        assert.equal(bucket.getNumber("num"), 42.5);
        bucket.set("nan", "nope");
        assert.equal(bucket.getNumber("nan", 7), 7);

        assert.equal(bucket.getBool("flag", true), true);
        bucket.setBool("flag", false);
        assert.equal(bucket.getBool("flag", true), false);
        bucket.setBool("flag", true);
        assert.equal(bucket.getBool("flag", false), true);

        bucket.set("seen.1", "100");
        bucket.set("seen.2", "200");
        assert.deepEqual(bucket.keys("seen.").sort(), ["seen.1", "seen.2"]);

        bucket.clearPrefix("seen.");
        assert.deepEqual(bucket.keys("seen."), []);
        assert.equal(bucket.getBool("flag"), true);
    });

    test("falls back to in-memory state when storage throws", () => {
        const blocked = createStorageBucket(() => {
            throw new Error("SecurityError");
        });

        assert.equal(blocked.setJson("k", { a: 1 }), false);
        assert.deepEqual(blocked.getJson("k"), { a: 1 });
        assert.deepEqual(blocked.keys(), ["k"]);
        blocked.remove("k");
        assert.equal(blocked.get("k"), null);
        assert.deepEqual(blocked.keys(), []);
    });
});

describe("web/core/person-storage", () => {
    test("getJson/setJson respect lock state and clear wipes per-person legacy keys", () => {
        const disk = memoryStorage({
            "pocket.prefs": "keep-me",
            "pocket.peekSeen.1": "123",
            "pocket.peekSince": "100",
            "pocket.modelFavorites.owner": '["a"]',
        });
        const ps = createPersonStorage(() => disk);

        assert.equal(ps.setJson("draft", { text: "locked" }), false);
        assert.deepEqual(ps.getJson("draft", null), null);

        ps.identify("owner");
        assert.equal(ps.setJson("draft", { text: "hello" }), true);
        assert.deepEqual(ps.getJson("draft"), { text: "hello" });

        ps.clear();
        const remaining = Array.from({ length: disk.length }, (_, i) => disk.key(i));

        assert.deepEqual(remaining, ["pocket.prefs"]);
    });
});

describe("web/core/api-client", () => {
    test("supports json, text, blob, and response modes with X-Pocket header", async () => {
        const seenHeaders: Record<string, string>[] = [];

        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
            seenHeaders.push((init?.headers ?? {}) as Record<string, string>);
            const path = String(url);

            if (path.endsWith("/json")) {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
            }

            if (path.endsWith("/text")) {
                return new Response("diff --git a b", { status: 200 });
            }

            if (path.endsWith("/blob")) {
                return new Response(new Uint8Array([1, 2, 3]), {
                    status: 200,
                    headers: { "content-type": "image/jpeg" },
                });
            }

            if (path.endsWith("/fail-text")) {
                return new Response(JSON.stringify({ error: "nope" }), { status: 400 });
            }

            return new Response(null, { status: 204, headers: { "x-closed": "1" } });
        }) as typeof fetch;

        assert.deepEqual(await api("json"), { ok: true });
        assert.equal(
            await apiRequest("text", undefined, { responseType: "text" }),
            "diff --git a b",
        );

        const blob = (await apiRequest("blob", undefined, { responseType: "blob" })) as Blob;

        assert.equal(blob.size, 3);

        const raw = (await apiRequest("raw", undefined, { responseType: "response" })) as Response;

        assert.equal(raw.status, 204);
        assert.equal(raw.headers.get("x-closed"), "1");

        await assert.rejects(
            () => apiRequest("fail-text", undefined, { responseType: "text" }),
            (err: unknown) =>
                err instanceof ApiError && err.status === 400 && err.message === "nope",
        );

        assert.ok(seenHeaders.every((h) => h["X-Pocket"] === "1"));
    });

    test("maps raw network failures to ApiError(0, NETWORK_ERROR_MESSAGE)", async () => {
        globalThis.fetch = (async () => {
            throw new TypeError("Failed to fetch");
        }) as typeof fetch;

        await assert.rejects(
            () => api("ping"),
            (err: unknown) =>
                err instanceof ApiError &&
                err.status === 0 &&
                err.message === NETWORK_ERROR_MESSAGE,
        );
    });
});
