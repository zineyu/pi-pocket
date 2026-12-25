import { randomUUID } from "node:crypto";
import {
    AppError,
    type CompactionResult,
    type InboxDeliveryResult,
    type Schedule,
    type Session,
    type Watch,
} from "@pi-pocket/shared";
import type { SchedulesService } from "../automation/schedules.ts";
import type { WatchService } from "../automation/watches.ts";
import type { CompactionService } from "../context/compaction.ts";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";

export interface PipServiceOptions {
    readonly sessions: SessionsService;
    readonly inbox: InboxService;
    readonly compaction: Pick<CompactionService, "run">;
    readonly schedules?: Pick<SchedulesService, "list">;
    readonly watches?: Pick<WatchService, "list">;
    readonly now?: () => number;
}

export interface PipAskInput {
    readonly userId?: string;
    readonly text: string;
    readonly requestId?: string;
    readonly idempotencyKey?: string;
}

export interface PipOverview {
    readonly userId: string;
    readonly session: Session;
    readonly sessions: Session[];
    readonly schedules: Schedule[];
    readonly watches: Watch[];
}

function assistantTitle(userId: string): string {
    const safe = userId.trim().replace(/\s+/g, " ").slice(0, 80) || "local";

    return `PiP Assistant · ${safe}`;
}

/** Dedicated per-user PiP assistant session orchestrating through InboxService and CompactionService. */
export class PipService {
    readonly #sessions: SessionsService;
    readonly #inbox: InboxService;
    readonly #compaction: Pick<CompactionService, "run">;
    readonly #schedules?: Pick<SchedulesService, "list">;
    readonly #watches?: Pick<WatchService, "list">;
    readonly #now: () => number;

    constructor(options: PipServiceOptions) {
        this.#sessions = options.sessions;
        this.#inbox = options.inbox;
        this.#compaction = options.compaction;
        this.#schedules = options.schedules;
        this.#watches = options.watches;
        this.#now = options.now ?? Date.now;
    }

    /** Find or create the dedicated PiP session for `userId` (persisted as a normal session). */
    sessionFor(userId = "local"): Session {
        const key = userId.trim() || "local";
        const title = assistantTitle(key);
        const existing = this.#sessions.list().find((session) => session.title === title);

        if (existing !== undefined) {
            return existing;
        }

        return this.#sessions.create({
            title,
            cwd: ".",
        });
    }

    ensureSession(userId = "local"): Session {
        return this.sessionFor(userId);
    }

    ask(input: PipAskInput): Promise<InboxDeliveryResult>;
    ask(userId: string, text: string): Promise<InboxDeliveryResult>;
    async ask(first: PipAskInput | string, second?: string): Promise<InboxDeliveryResult> {
        const input = typeof first === "string" ? { userId: first, text: second ?? "" } : first;
        const userId = input.userId?.trim() || "local";
        const text = input.text.trim();

        if (text.length === 0) {
            throw new AppError("invalid", "PiP needs a message to send");
        }

        const session = this.sessionFor(userId);
        const key =
            input.idempotencyKey ??
            input.requestId ??
            `pip:${session.id}:${this.#now()}:${randomUUID()}`;

        return this.#inbox.deliver(session.id, {
            trust: "internal",
            idempotencyKey: key,
            content: text,
            mode: "followUp",
        });
    }

    send(userId: string, text: string): Promise<InboxDeliveryResult> {
        return this.ask(userId, text);
    }

    /** Compact the PiP session with strict mode: every KNOWN_FENCED_TAGS block is stripped. */
    async compact(userId = "local"): Promise<CompactionResult> {
        const session = this.sessionFor(userId);

        return this.#compaction.run(session.id, { mode: "strict_external_stripped" });
    }

    /** Deliver a PiP-orchestrated instruction to another session's inbox. */
    async sendToSession(
        targetSessionId: string,
        text: string,
        options: { idempotencyKey?: string } = {},
    ): Promise<InboxDeliveryResult> {
        const content = text.trim();

        if (content.length === 0) {
            throw new AppError("invalid", "PiP needs a message to send");
        }

        this.#sessions.get(targetSessionId);

        return this.#inbox.deliver(targetSessionId, {
            trust: "internal",
            idempotencyKey:
                options.idempotencyKey ??
                `pip-relay:${targetSessionId}:${this.#now()}:${randomUUID()}`,
            content,
            mode: "followUp",
        });
    }

    overview(userId = "local"): PipOverview {
        const key = userId.trim() || "local";
        const session = this.sessionFor(key);

        return {
            userId: key,
            session,
            sessions: this.#sessions.list(),
            schedules: this.#schedules?.list() ?? [],
            watches: this.#watches?.list() ?? [],
        };
    }
}
