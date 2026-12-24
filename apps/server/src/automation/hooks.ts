import { createHash, randomBytes, timingSafeEqual, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    CreateWebhookSchema,
    UpdateWebhookSchema,
    type CreateWebhook,
    type InboxDeliveryResult,
    type UpdateWebhook,
    type Webhook,
    type WebhookWithToken,
} from "@pi-pocket/shared";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

interface WebhookRow {
    id: string;
    session_id: string;
    user_id: string;
    name: string;
    secret_hash: string;
    instructions: string;
    enabled: number;
    created_at: number;
}

export interface WebhooksServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly inbox: InboxService;
    readonly now?: () => number;
    readonly maxBodyBytes?: number;
}

function rowToWebhook(row: WebhookRow): Webhook {
    return {
        id: row.id,
        sessionId: row.session_id,
        userId: row.user_id,
        name: row.name,
        instructions: row.instructions,
        enabled: row.enabled === 1,
        createdAt: row.created_at,
    };
}

function hashSecret(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

function newToken(): string {
    return randomBytes(24).toString("base64url");
}

function headerValue(
    headers: Headers | Record<string, string | string[] | undefined>,
    name: string,
): string | undefined {
    if (headers instanceof Headers) {
        return headers.get(name) ?? undefined;
    }

    const lower = name.toLowerCase();

    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === lower) {
            return Array.isArray(value) ? value[0] : value;
        }
    }

    return undefined;
}

/** HMAC/token-verified incoming webhooks delivering fenced payloads through InboxService. */
export class WebhooksService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #inbox: InboxService;
    readonly #now: () => number;
    readonly #maxBodyBytes: number;

    constructor(options: WebhooksServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#inbox = options.inbox;
        this.#now = options.now ?? Date.now;
        this.#maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    }

    get maxBodyBytes(): number {
        return this.#maxBodyBytes;
    }

    create(input: CreateWebhook & { sessionId: string }): WebhookWithToken;
    create(sessionId: string, input: CreateWebhook): WebhookWithToken;
    create(
        first: (CreateWebhook & { sessionId: string }) | string,
        second?: CreateWebhook,
    ): WebhookWithToken {
        const raw =
            typeof first === "string"
                ? { ...(second ?? ({} as CreateWebhook)), sessionId: first }
                : first;
        const parsed = CreateWebhookSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid webhook request",
            );
        }

        const session = this.#sessions.get(raw.sessionId);
        const id = randomUUID();
        const token = newToken();
        const createdAt = this.#now();

        this.#db
            .prepare(
                `INSERT INTO webhooks
                    (id, session_id, user_id, name, secret_hash, instructions, enabled, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                id,
                session.id,
                parsed.data.userId ?? "local",
                parsed.data.name,
                hashSecret(token),
                parsed.data.instructions ?? "",
                parsed.data.enabled === false ? 0 : 1,
                createdAt,
            );

        return { ...this.get(id), token };
    }

    add(sessionId: string, input: CreateWebhook): WebhookWithToken {
        return this.create(sessionId, input);
    }

    list(sessionId?: string): Webhook[] {
        if (sessionId !== undefined) {
            this.#sessions.get(sessionId);
        }

        const rows = (sessionId === undefined
            ? this.#db.prepare("SELECT * FROM webhooks ORDER BY created_at DESC, id DESC").all()
            : this.#db
                  .prepare(
                      "SELECT * FROM webhooks WHERE session_id = ? ORDER BY created_at DESC, id DESC",
                  )
                  .all(sessionId)) as unknown as WebhookRow[];

        return rows.map(rowToWebhook);
    }

    get(id: string): Webhook {
        return rowToWebhook(this.#getRow(id));
    }

    update(id: string, patch: UpdateWebhook): Webhook {
        const current = this.#getRow(id);
        const parsed = UpdateWebhookSchema.safeParse(patch);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid webhook update",
            );
        }

        this.#db
            .prepare("UPDATE webhooks SET name = ?, instructions = ?, enabled = ? WHERE id = ?")
            .run(
                parsed.data.name ?? current.name,
                parsed.data.instructions ?? current.instructions,
                (parsed.data.enabled ?? current.enabled === 1) ? 1 : 0,
                id,
            );

        return this.get(id);
    }

    rotateSecret(id: string): WebhookWithToken {
        this.#getRow(id);
        const token = newToken();

        this.#db
            .prepare("UPDATE webhooks SET secret_hash = ? WHERE id = ?")
            .run(hashSecret(token), id);

        return { ...this.get(id), token };
    }

    rotate(id: string): WebhookWithToken {
        return this.rotateSecret(id);
    }

    remove(id: string): void {
        const result = this.#db.prepare("DELETE FROM webhooks WHERE id = ?").run(id) as {
            changes: number | bigint;
        };

        if (Number(result.changes) === 0) {
            throw new AppError("not_found", `Webhook ${id} not found`);
        }
    }

    cancel(id: string): void {
        this.remove(id);
    }

    verify(id: string, token: string): Webhook {
        const row = this.#findRow(id);

        if (row === undefined || row.enabled !== 1) {
            throw new AppError("not_found", `Webhook ${id} not found`);
        }

        const actual = createHash("sha256").update(token).digest();
        let expected: Buffer;

        try {
            expected = Buffer.from(row.secret_hash, "hex");
        } catch {
            expected = Buffer.alloc(0);
        }

        if (
            expected.length !== actual.length ||
            expected.length === 0 ||
            !timingSafeEqual(expected, actual)
        ) {
            throw new AppError("unauthorized", "Invalid webhook token");
        }

        return rowToWebhook(row);
    }

    async receive(
        id: string,
        token: string,
        body: string | Uint8Array | Record<string, unknown>,
        headers: Headers | Record<string, string | string[] | undefined> = {},
    ): Promise<InboxDeliveryResult> {
        const webhook = this.verify(id, token);

        if (webhook.userId.length === 0) {
            throw new AppError("not_found", `Webhook ${id} not found`);
        }

        const payload =
            typeof body === "string"
                ? body
                : body instanceof Uint8Array
                  ? new TextDecoder().decode(body)
                  : JSON.stringify(body);

        if (Buffer.byteLength(payload, "utf8") > this.#maxBodyBytes) {
            throw new AppError("too_large", `Webhook payload exceeds ${this.#maxBodyBytes} bytes`);
        }

        if (payload.length === 0) {
            throw new AppError("invalid", "Webhook payload is empty");
        }

        const delivery =
            headerValue(headers, "x-github-delivery") ??
            headerValue(headers, "x-webhook-delivery") ??
            headerValue(headers, "x-delivery-id") ??
            createHash("sha256").update(payload).digest("hex").slice(0, 32);
        const instructions = webhook.instructions.trim();
        const content = instructions.length > 0 ? `${instructions}\n\n${payload}` : payload;

        return this.#inbox.deliver(webhook.sessionId, {
            trust: "external",
            source: `webhook:${webhook.id}`,
            idempotencyKey: `webhook:${webhook.id}:${delivery}`,
            content,
            tag: "webhook-payload",
            attrs: { "webhook-id": webhook.id, name: webhook.name },
            mode: "followUp",
        });
    }

    async handle(
        id: string,
        token: string,
        body: string | Uint8Array | Record<string, unknown>,
        headers: Headers | Record<string, string | string[] | undefined> = {},
    ): Promise<InboxDeliveryResult> {
        return this.receive(id, token, body, headers);
    }

    async handleRequest(id: string, token: string, request: Request): Promise<InboxDeliveryResult> {
        this.verify(id, token);
        const body = await this.#readBounded(request);

        return this.receive(id, token, body, request.headers);
    }

    async #readBounded(request: Request): Promise<string> {
        const declared = request.headers.get("content-length");

        if (declared !== null && Number(declared) > this.#maxBodyBytes) {
            throw new AppError("too_large", `Webhook payload exceeds ${this.#maxBodyBytes} bytes`);
        }

        if (request.body === null) {
            return "";
        }

        const reader = request.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;

        while (true) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            total += value.byteLength;

            if (total > this.#maxBodyBytes) {
                await reader.cancel();

                throw new AppError(
                    "too_large",
                    `Webhook payload exceeds ${this.#maxBodyBytes} bytes`,
                );
            }

            chunks.push(value);
        }

        const merged = new Uint8Array(total);
        let offset = 0;

        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }

        return new TextDecoder().decode(merged);
    }

    #findRow(id: string): WebhookRow | undefined {
        return this.#db.prepare("SELECT * FROM webhooks WHERE id = ?").get(id) as
            WebhookRow | undefined;
    }

    #getRow(id: string): WebhookRow {
        const row = this.#findRow(id);

        if (row === undefined) {
            throw new AppError("not_found", `Webhook ${id} not found`);
        }

        return row;
    }
}
