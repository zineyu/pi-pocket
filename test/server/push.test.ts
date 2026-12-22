import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { Readable } from "node:stream";
import { test } from "vitest";
import {
    generateVapidKeys,
    PushStore,
    sendPush,
    type PushKeys,
} from "../../src/server/infra/push.ts";
import { pushRoutes } from "../../src/server/http/push-routes.ts";

const hmac = (key: Buffer, ...data: Buffer[]) => {
    const mac = createHmac("sha256", key);

    for (const part of data) {
        mac.update(part);
    }

    return mac.digest();
};

/** The receiving (browser) side of RFC 8291 for a single record. */
function decrypt(body: Buffer, uaPrivate: Buffer, auth: Buffer): Buffer {
    const salt = body.subarray(0, 16);
    const idlen = body.readUInt8(20);
    const asPublic = body.subarray(21, 21 + idlen);
    const record = body.subarray(21 + idlen);
    const ecdh = createECDH("prime256v1");

    ecdh.setPrivateKey(uaPrivate);
    const uaPublic = ecdh.getPublicKey();
    const prkKey = hmac(auth, ecdh.computeSecret(asPublic));
    const ikm = hmac(prkKey, Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1]));
    const prk = hmac(salt, ikm);
    const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01")).subarray(0, 16);
    const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01")).subarray(0, 12);
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);

    decipher.setAuthTag(record.subarray(record.length - 16));
    const padded = Buffer.concat([
        decipher.update(record.subarray(0, record.length - 16)),
        decipher.final(),
    ]);
    let end = padded.length - 1;

    while (end >= 0 && padded[end] === 0) {
        end--;
    }

    assert.equal(padded[end], 2, "last record ends with the 0x02 delimiter");

    return padded.subarray(0, end);
}

function browser(): { keys: PushKeys; privateKey: Buffer } {
    const ecdh = createECDH("prime256v1");

    ecdh.generateKeys();

    return {
        keys: {
            p256dh: ecdh.getPublicKey().toString("base64url"),
            auth: randomBytes(16).toString("base64url"),
        },
        privateKey: ecdh.getPrivateKey(),
    };
}

test("generateVapidKeys returns an uncompressed P-256 key pair", () => {
    const vapid = generateVapidKeys();

    assert.equal(Buffer.from(vapid.publicKey, "base64url").length, 65);
    assert.equal(Buffer.from(vapid.privateKey, "base64url").length, 32);
});

test("sendPush posts an encrypted body with the right headers", async () => {
    const ua = browser();
    const vapid = generateVapidKeys();
    let seen: { url: string; init: RequestInit } | undefined;
    const stub = (async (url: string, init: RequestInit) => {
        seen = { url, init };

        return new Response(null, { status: 201 });
    }) as unknown as typeof fetch;
    const message = {
        title: "Hi",
        body: "x".repeat(5000),
        url: "/c/2",
        tag: "conversation:2/done",
    };
    const status = await sendPush(
        { endpoint: "https://push.example.net/p/1", keys: ua.keys },
        message,
        vapid,
        {
            fetch: stub,
            urgency: "high",
            device: "fixture-device",
            ttl: 60,
        },
    );

    assert.equal(status, 201);
    assert.ok(seen);
    assert.equal(seen.url, "https://push.example.net/p/1");
    const headers = seen.init.headers as Record<string, string>;

    assert.equal(headers["Content-Encoding"], "aes128gcm");
    assert.match(headers.Authorization ?? "", /^vapid t=.+, k=/);
    const plain = decrypt(
        Buffer.from(seen.init.body as Uint8Array),
        ua.privateKey,
        Buffer.from(ua.keys.auth, "base64url"),
    );
    const payload = JSON.parse(plain.toString()) as {
        body: string;
        tag: string;
        device: string;
    };

    assert.equal(payload.device, "fixture-device");
    assert.ok(payload.body.length <= 1000);
    assert.equal(payload.tag, "conversation:2/done");
});

test("legacy registrations stop without losing the server key or notification preferences", (t) => {
    const directory = mkdtempSync(join(tmpdir(), "push-migration-"));

    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const store = new PushStore(directory, () => "fixture");
    const data = JSON.parse(readFileSync(store.file, "utf8"));

    data.subscriptions = [{ userId: "fixture", endpoint: "legacy", createdAt: 1 }];
    data.prefs = { fixture: { approval: false } };
    writeFileSync(store.file, JSON.stringify(data));
    const reopened = new PushStore(directory, () => "fixture");

    assert.deepEqual(reopened.subscriptions(), []);
    assert.deepEqual(JSON.parse(readFileSync(store.file, "utf8")).subscriptions, []);
    assert.equal(reopened.publicKey, store.publicKey);
    assert.equal(reopened.prefs("fixture").approval, false);
});

test("a late delivery result cannot retire a replacement registration", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "push-inflight-"));

    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const store = new PushStore(directory, () => "fixture");
    const sub = {
        endpoint: "https://fcm.googleapis.com/fcm/send/test",
        keys: browser().keys,
    };
    const first = store.subscribe("user", sub);
    let finish!: (response: Response) => void;
    const delivery = store.notify(
        "user",
        { title: "Title", body: "Body", url: "/" },
        {
            fetch: () =>
                new Promise<Response>((resolve) => {
                    finish = resolve;
                }),
        },
    );

    store.revokeDevice("user", first);
    const fresh = store.subscribe("user", sub);

    finish(new Response(null, { status: 410 }));
    assert.equal(await delivery, 0);
    assert.deepEqual(
        store.subscriptions("user").map((s) => s.device),
        [fresh],
    );
});

test("a worker shows queued push content only for the active device", async () => {
    let push: (event: object) => void;
    let current: string | null = "active";
    const shown: string[] = [];
    const self = {
        addEventListener: (name: string, fn: typeof push) => {
            if (name === "push") {
                push = fn;
            }
        },
        registration: { showNotification: (title: string) => shown.push(title) },
        navigator: {},
    };

    runInNewContext(readFileSync(new URL("../../web/sw.js", import.meta.url), "utf8"), {
        self,
        fetch: async () => ({ ok: current !== null, json: () => ({ device: current }) }),
    });

    const deliver = async (device?: string) => {
        let done: Promise<void> | undefined;

        push({
            data: { json: () => ({ title: "Test", device }) },
            waitUntil: (work: Promise<void>) => {
                done = work;
            },
        });
        await done;
    };

    await deliver("active");
    await deliver("expired");
    await deliver();
    current = null;
    await deliver("active");
    assert.deepEqual(shown, ["Test"]);
});

test("the worker includes the displayed binding with the approval decision", async () => {
    let click!: (event: object) => void;
    let done!: Promise<void>;
    const posts: { path: string; body: unknown }[] = [];
    const self = {
        addEventListener: (name: string, fn: typeof click) => {
            if (name === "notificationclick") {
                click = fn;
            }
        },
    };

    runInNewContext(readFileSync(new URL("../../web/sw.js", import.meta.url), "utf8"), {
        self,
        fetch: async (path: string, options: { body?: string }) => {
            if (options.body !== undefined) {
                posts.push({ path, body: JSON.parse(options.body) });
            }

            return { ok: true, json: () => ({ device: "current" }) };
        },
    });
    click({
        action: "deny",
        notification: { close() {}, data: { device: "current", approval: { id: "one/two" } } },
        waitUntil: (work: Promise<void>) => {
            done = work;
        },
    });
    await done;
    assert.deepEqual(posts, [
        {
            path: "/api/approvals/one%2Ftwo",
            body: { source: "push", device: "current", allow: false },
        },
    ]);
});

test("every push kind, the limit wait too, can be turned off through the prefs route", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "push-prefs-"));

    t.onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
    const store = new PushStore(directory, () => "fixture");
    let answer = "";
    const request = Object.assign(
        Readable.from([Buffer.from(JSON.stringify({ limit: false, done: false }))]),
        {
            method: "POST",
            headers: {},
        },
    );
    const response = { writeHead: () => {}, end: (body: string) => (answer = body) };

    await pushRoutes(
        { app: { pushStore: store }, request, response, user: { id: "u" } } as never,
        "prefs",
    );
    assert.deepEqual(
        [JSON.parse(answer).prefs.limit, JSON.parse(answer).prefs.done, store.prefs("u").limit],
        [false, false, false],
    );
});
