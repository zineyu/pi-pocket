/**
 * Web Push notifications, with the protocol work (RFC 8291 encryption and RFC 8292 VAPID signing) in `web-push`.
 * PushStore keeps the server's VAPID keys, each user's browser subscriptions, and which kinds of notification they
 * want in `push.json` in the data directory.
 */
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as webpush from "web-push";

export type PushKeys = { p256dh: string; auth: string };
export type PushSubscriptionJson = { endpoint: string; keys: PushKeys };
/** `publicKey`: base64url uncompressed P-256 point (65 bytes); `privateKey`: base64url 32-byte scalar. */
export type VapidKeys = { publicKey: string; privateKey: string };
export type PushPrefs = {
    done: boolean;
    approval: boolean;
    /** A run began to wait a long while for a provider's limit to clear (`limit-gate.ts`). */
    limit: boolean;
    /** Work passed a hard limit with no progress (a stalled subagent): for the owner. */
    stalled: boolean;
};
export const DEFAULT_PREFS: PushPrefs = Object.freeze({
    done: true,
    approval: true,
    limit: true,
    stalled: true,
});
export type StoredSubscription = PushSubscriptionJson & {
    userId: string;
    device: string;
    credential: string;
    createdAt: number;
    userAgent?: string;
};
export type PushMessage = {
    title: string;
    body: string;
    url: string;
    tag?: string;
    /** The tool call this notification asks about; `allow`: whether it may be allowed from the notification itself. */
    approval?: { id: string; allow: boolean };
};
export type Urgency = "very-low" | "low" | "normal" | "high";
/**
 * A notification as an embedder gets it over its live connection (`embedder-notify`,
 * `PocketApp.notifyEmbedders`): the push message, its urgency, and for an approval the whole call
 * and whether this person may allow it, so that the embedder decides how much of it to show and whether
 * to offer Allow (docs/embedders.md).
 */
export type EmbedderMessage = PushMessage & {
    urgency: Urgency;
    approval?: { id: string; allow: boolean; may: boolean; call: string };
};

const DEFAULT_SUBJECT = "mailto:pi-pocket@example.com";
const MAX_BODY = 1000;
const MAX_TITLE = 200;

/** Decode base64url (padding and standard base64 characters tolerated, as some browsers send them). */
function decode(value: string): Buffer {
    return Buffer.from(
        value.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"),
        "base64url",
    );
}

export function generateVapidKeys(): VapidKeys {
    return webpush.generateVAPIDKeys();
}

/** A Topic header value (at most 32 base64url characters) for a tag; long or unusual tags are hashed. */
function topicFor(tag: string): string {
    if (/^[A-Za-z0-9_-]{1,32}$/.test(tag)) {
        return tag;
    }

    return createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

function clip(text: string, max: number): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** POST an encrypted message to the push service. Resolves to the HTTP status. */
export async function sendPush(
    subscription: PushSubscriptionJson,
    message: PushMessage,
    vapid: VapidKeys,
    options: {
        subject?: string;
        ttl?: number;
        urgency?: Urgency;
        fetch?: typeof fetch;
        device?: string;
    } = {},
): Promise<number> {
    const payload: PushMessage = {
        title: clip(message.title, MAX_TITLE),
        body: clip(message.body, MAX_BODY),
        url: message.url,
    };

    if (message.tag !== undefined) {
        payload.tag = message.tag;
    }

    if (message.approval !== undefined) {
        payload.approval = message.approval;
    }

    const request = webpush.generateRequestDetails(
        { endpoint: subscription.endpoint, keys: subscription.keys },
        JSON.stringify({ ...payload, device: options.device }),
        {
            TTL: options.ttl ?? 24 * 60 * 60,
            urgency: options.urgency ?? "normal",
            contentEncoding: "aes128gcm",
            ...(message.tag !== undefined && message.tag !== ""
                ? { topic: topicFor(message.tag) }
                : {}),
            vapidDetails: {
                subject: options.subject ?? DEFAULT_SUBJECT,
                publicKey: vapid.publicKey,
                privateKey: vapid.privateKey,
            },
        },
    );
    const doFetch = options.fetch ?? fetch;
    const response = await doFetch(request.endpoint!, {
        method: request.method,
        headers: request.headers as Record<string, string>,
        body: new Uint8Array(request.body as Buffer),
    });

    await response.arrayBuffer().catch(() => undefined);

    return response.status;
}

/**
 * The push services browsers use: Chrome and other Chromium browsers (FCM), Firefox, Edge, and Safari. The person
 * subscribing picks the endpoint, and the server posts to it: any other host would let them aim the server at
 * addresses only it can reach.
 */
const PUSH_HOSTS = [
    /^fcm\.googleapis\.com$/,
    /^android\.googleapis\.com$/,
    /(^|\.)push\.services\.mozilla\.com$/,
    /(^|\.)notify\.windows\.com$/,
    /(^|\.)push\.apple\.com$/,
];

/** How many devices one person can turn notifications on for; the oldest goes when another is added. */
export const MAX_DEVICES = 10;

/** Throw a clear Error unless the subscription looks like one a browser produced. */
export function validateSubscription(subscription: PushSubscriptionJson): PushSubscriptionJson {
    const value = subscription as Partial<PushSubscriptionJson> | null | undefined;

    if (value === null || typeof value !== "object") {
        throw new Error("subscription must be an object");
    }

    if (typeof value.endpoint !== "string") {
        throw new Error("subscription endpoint is missing");
    }

    let url: URL;

    try {
        url = new URL(value.endpoint);
    } catch {
        throw new Error("subscription endpoint is not a valid URL");
    }

    if (url.protocol !== "https:") {
        throw new Error("subscription endpoint must be an https URL");
    }

    if (
        url.port !== "" ||
        url.username !== "" ||
        url.password !== "" ||
        !PUSH_HOSTS.some((host) => host.test(url.hostname))
    ) {
        throw new Error(`${url.host} is not a browser push service`);
    }

    const keys = value.keys;

    if (
        keys === null ||
        typeof keys !== "object" ||
        typeof keys.p256dh !== "string" ||
        typeof keys.auth !== "string"
    ) {
        throw new Error("subscription keys.p256dh and keys.auth are required");
    }

    const p256dh = decode(keys.p256dh);

    if (p256dh.length !== 65 || p256dh[0] !== 0x04) {
        throw new Error("subscription keys.p256dh must be a 65-byte uncompressed P-256 public key");
    }

    if (decode(keys.auth).length !== 16) {
        throw new Error("subscription keys.auth must be 16 bytes");
    }

    return { endpoint: value.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

interface PushFile {
    version: 1;
    vapid: VapidKeys;
    subscriptions: StoredSubscription[];
    prefs: Record<string, Partial<PushPrefs>>;
}

/** `push.json` in the data directory, written atomically with mode 0600. Creates VAPID keys on first use. */
export class PushStore {
    readonly file: string;
    #data: PushFile;
    readonly #credential: (id: string) => string | undefined;
    #revision = 0;

    constructor(directory: string, credential: (id: string) => string | undefined) {
        this.#credential = credential;
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.file = join(directory, "push.json");

        if (existsSync(this.file)) {
            const loaded = JSON.parse(readFileSync(this.file, "utf8")) as Partial<PushFile>;

            this.#data = {
                version: 1,
                vapid: loaded.vapid ?? generateVapidKeys(),
                subscriptions: loaded.subscriptions ?? [],
                prefs: loaded.prefs ?? {},
            };

            const count = this.#data.subscriptions.length;

            this.#data.subscriptions = this.#active();

            if (loaded.vapid === undefined || this.#data.subscriptions.length !== count) {
                this.save();
            }
        } else {
            this.#data = { version: 1, vapid: generateVapidKeys(), subscriptions: [], prefs: {} };
            this.save();
        }
    }

    get publicKey(): string {
        return this.#data.vapid.publicKey;
    }

    get vapid(): VapidKeys {
        return { ...this.#data.vapid };
    }

    #active(userId?: string): StoredSubscription[] {
        return this.#data.subscriptions.filter(
            (sub) =>
                (userId === undefined || sub.userId === userId) &&
                typeof sub.device === "string" &&
                sub.device !== "" &&
                typeof sub.credential === "string" &&
                sub.credential === this.#credential(sub.userId),
        );
    }

    get revision(): number {
        return this.#revision;
    }

    subscriptions(userId?: string): StoredSubscription[] {
        return this.#active(userId).map((sub) => ({ ...sub }));
    }

    deviceUser(device: string): string | undefined {
        return this.#active().find((sub) => sub.device === device)?.userId;
    }

    #saveSubscriptions(next: StoredSubscription[]): void {
        const previous = this.#data.subscriptions;

        this.#data.subscriptions = next;

        try {
            this.save();
        } catch (error) {
            this.#data.subscriptions = previous;

            throw error;
        }
    }

    /** Add a browser subscription; one with the same endpoint is replaced (it may move to another user). */
    subscribe(
        userId: string,
        subscription: PushSubscriptionJson,
        userAgent?: string,
        previousDevice?: string,
    ): string {
        const clean = validateSubscription(subscription);
        const credential = this.#credential(userId);

        if (!credential) {
            throw new Error("Sign in first");
        }

        const stored: StoredSubscription = {
            ...clean,
            userId,
            credential,
            device: randomUUID(),
            createdAt: Date.now(),
        };

        if (userAgent !== undefined && userAgent !== "") {
            stored.userAgent = userAgent.slice(0, 300);
        }

        const others = this.#active().filter(
            (sub) =>
                sub.endpoint !== clean.endpoint &&
                (sub.userId !== userId || sub.device !== previousDevice),
        );
        const theirs = others.filter((sub) => sub.userId === userId);
        const dropped = new Set(theirs.slice(0, Math.max(0, theirs.length - (MAX_DEVICES - 1))));

        this.#revision++;
        this.#saveSubscriptions([...others.filter((sub) => !dropped.has(sub)), stored]);

        return stored.device;
    }

    /** Remove a subscription; when `userId` is given, only if it belongs to them. */
    unsubscribe(endpoint: string, userId?: string): boolean {
        const next = this.#data.subscriptions.filter(
            (sub) => sub.endpoint !== endpoint || (userId !== undefined && sub.userId !== userId),
        );

        if (this.#data.subscriptions.length === next.length) {
            return false;
        }

        this.#saveSubscriptions(next);

        return true;
    }

    /** Without a matching browser binding, no device of this person can safely keep its subscription. */
    revokeDevice(userId: string, device?: string): void {
        this.#revision++;
        const known = this.#active(userId).some((sub) => sub.device === device);

        this.#saveSubscriptions(
            this.#active().filter(
                (sub) => sub.userId !== userId || (known && sub.device !== device),
            ),
        );
    }

    removeUser(userId: string): void {
        this.#data.subscriptions = this.#data.subscriptions.filter((sub) => sub.userId !== userId);
        delete this.#data.prefs[userId];
        this.save();
    }

    prefs(userId: string): PushPrefs {
        return { ...DEFAULT_PREFS, ...this.#data.prefs[userId] };
    }

    setPrefs(userId: string, patch: Partial<PushPrefs>): PushPrefs {
        const stored = { ...this.#data.prefs[userId] };

        for (const name of Object.keys(DEFAULT_PREFS) as (keyof PushPrefs)[]) {
            const value = patch[name];

            if (typeof value === "boolean") {
                stored[name] = value;
            }
        }

        this.#data.prefs[userId] = stored;
        this.save();

        return this.prefs(userId);
    }

    /** Send to every subscription of the user; drops ones the service reports gone. Never throws; returns 2xx count. */
    async notify(
        userId: string,
        message: PushMessage,
        options: { urgency?: Urgency; fetch?: typeof fetch; subject?: string } = {},
    ): Promise<number> {
        const targets = this.#active(userId);

        if (targets.length === 0) {
            return 0;
        }

        const vapid = this.vapid;
        const results = await Promise.allSettled(
            targets.map((sub) =>
                sendPush(sub, message, vapid, {
                    device: sub.device,
                    urgency: options.urgency,
                    fetch: options.fetch,
                    subject: options.subject,
                }),
            ),
        );
        let accepted = 0;
        const gone = new Set<StoredSubscription>();

        results.forEach((result, index) => {
            if (result.status !== "fulfilled") {
                return;
            }

            if (result.value >= 200 && result.value < 300) {
                accepted++;
            } else if (result.value === 404 || result.value === 410) {
                gone.add(targets[index]!);
            }
        });

        if (gone.size > 0) {
            try {
                this.#saveSubscriptions(this.#data.subscriptions.filter((sub) => !gone.has(sub)));
            } catch {
                // Saving failed (disk full, permissions); the stale subscription is retried and dropped next time.
            }
        }

        return accepted;
    }

    save(): void {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        const temp = `${this.file}.${process.pid}.tmp`;

        writeFileSync(temp, `${JSON.stringify(this.#data, null, "\t")}\n`, { mode: 0o600 });
        renameSync(temp, this.file);
        chmodSync(this.file, 0o600);
    }
}
