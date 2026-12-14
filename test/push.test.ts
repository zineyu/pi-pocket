import assert from "node:assert/strict";
import {
    createDecipheriv,
    createECDH,
    createHmac,
    createPublicKey,
    randomBytes,
    verify,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
    encryptPayload,
    generateVapidKeys,
    PushStore,
    sendPush,
    vapidAuthorization,
    type PushKeys,
} from "../src/server/push.ts";
import { pushRoutes } from "../src/server/http/push-routes.ts";

// RFC 8291 Section 5 and Appendix A.
const RFC = {
    plaintext: "When I grow up, I want to be a watermelon",
    asPublic:
        "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
    uaPublic:
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
    salt: "DGv6ra1nlYgDCS1FRnbzlw",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
    output:
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
        "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
        "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

const b64 = (value: string) => Buffer.from(value, "base64url");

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

test("encryptPayload matches the RFC 8291 example byte for byte", () => {
    const body = encryptPayload(
        RFC.plaintext,
        { p256dh: RFC.uaPublic, auth: RFC.auth },
        {
            salt: b64(RFC.salt),
            serverKeys: { publicKey: b64(RFC.asPublic), privateKey: b64(RFC.asPrivate) },
            recordSize: 4096,
        },
    );

    assert.equal(body.toString("base64url"), RFC.output);
    // 86-byte header + 41 + 1 + 16 (the RFC's "Content-Length: 145" is off by one; its bytes are 144).
    assert.equal(body.length, 144);
    // The receiver side in this test decrypts the RFC example too.
    assert.equal(
        decrypt(b64(RFC.output), b64(RFC.uaPrivate), b64(RFC.auth)).toString(),
        RFC.plaintext,
    );
});

test("vapidAuthorization signs a valid ES256 JWT for the endpoint origin", () => {
    const vapid = generateVapidKeys();

    assert.equal(b64(vapid.publicKey).length, 65);
    assert.equal(b64(vapid.privateKey).length, 32);
    const now = Date.now();
    const header = vapidAuthorization(
        "https://push.example.net/push/abc?x=1",
        vapid,
        "mailto:me@example.com",
        now,
    );
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(header);

    assert.ok(match);
    const [, jwt = "", k] = match;

    assert.equal(k, vapid.publicKey);
    const [h = "", p = "", s = ""] = jwt.split(".");

    assert.deepEqual(JSON.parse(b64(h).toString()), { typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(b64(p).toString()) as { aud: string; exp: number; sub: string };

    assert.equal(claims.aud, "https://push.example.net");
    assert.equal(claims.sub, "mailto:me@example.com");
    assert.ok(claims.exp > now / 1000);
    assert.ok(claims.exp <= now / 1000 + 24 * 60 * 60);
    const point = b64(vapid.publicKey);
    const key = createPublicKey({
        key: {
            kty: "EC",
            crv: "P-256",
            x: point.subarray(1, 33).toString("base64url"),
            y: point.subarray(33).toString("base64url"),
        },
        format: "jwk",
    });
    const signature = b64(s);

    assert.equal(signature.length, 64);
    assert.ok(
        verify("sha256", Buffer.from(`${h}.${p}`), { key, dsaEncoding: "ieee-p1363" }, signature),
    );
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
        b64(ua.keys.auth),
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

    t.after(() => rmSync(directory, { recursive: true, force: true }));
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

    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const store = new PushStore(directory, () => "fixture");
    const sub = {
        endpoint: "https://fcm.googleapis.com/fcm/send/test",
        keys: { p256dh: RFC.uaPublic, auth: RFC.auth },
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

    runInNewContext(readFileSync(new URL("../web/sw.js", import.meta.url), "utf8"), {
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

    runInNewContext(readFileSync(new URL("../web/sw.js", import.meta.url), "utf8"), {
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

    t.after(() => rmSync(directory, { recursive: true, force: true }));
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
