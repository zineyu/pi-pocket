import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    ApprovalDecisionSchema,
    ApprovalSchema,
    DecideApprovalSchema,
    type Approval,
    type ApprovalDecision,
    type DecideApproval,
    type ServerEvent,
} from "@pi-pocket/shared";
import type { WsHub } from "../http/ws.ts";

export interface ApprovalRequestInput {
    readonly sessionId: string;
    readonly tool: string;
    readonly summary: string;
    readonly payload?: unknown;
    readonly signal?: AbortSignal;
}

export interface ApprovalServiceOptions {
    readonly db: DatabaseSync;
    readonly ws?: WsHub;
    readonly now?: () => number;
}

interface ApprovalRow {
    id: string;
    session_id: string;
    tool: string;
    summary: string;
    payload_json: string;
    status: string;
    decided_by: string | null;
    decided_at: number | null;
    created_at: number;
}

type Waiter = (approval: Approval) => void;

function parsePayload(json: string): unknown {
    try {
        return JSON.parse(json);
    } catch {
        return null;
    }
}

function rowToApproval(row: ApprovalRow): Approval {
    return {
        id: row.id,
        sessionId: row.session_id,
        tool: row.tool,
        summary: row.summary,
        payload: parsePayload(row.payload_json),
        status: row.status as Approval["status"],
        decidedBy: row.decided_by,
        decidedAt: row.decided_at,
        createdAt: row.created_at,
    };
}

/** SQLite-backed approval requests with WS broadcasts and exactly-once parked-caller resolution. */
export class ApprovalService {
    readonly #db: DatabaseSync;
    readonly #ws: WsHub | undefined;
    readonly #now: () => number;
    readonly #waiters = new Map<string, Waiter>();

    constructor(options: ApprovalServiceOptions) {
        this.#db = options.db;
        this.#ws = options.ws;
        this.#now = options.now ?? Date.now;
    }

    async requestApproval(input: ApprovalRequestInput): Promise<Approval>;
    async requestApproval(
        sessionId: string,
        input: Omit<ApprovalRequestInput, "sessionId">,
    ): Promise<Approval>;
    async requestApproval(
        first: ApprovalRequestInput | string,
        second?: Omit<ApprovalRequestInput, "sessionId">,
    ): Promise<Approval> {
        const input: ApprovalRequestInput =
            typeof first === "string"
                ? {
                      sessionId: first,
                      tool: second?.tool ?? "",
                      summary: second?.summary ?? "",
                      ...(second?.payload === undefined ? {} : { payload: second.payload }),
                      ...(second?.signal === undefined ? {} : { signal: second.signal }),
                  }
                : first;

        if (
            typeof input.sessionId !== "string" ||
            input.sessionId.trim() === "" ||
            typeof input.tool !== "string" ||
            input.tool.trim() === "" ||
            typeof input.summary !== "string" ||
            input.summary.trim() === ""
        ) {
            throw new AppError("invalid", "Approval requires sessionId, tool, and summary");
        }

        const session = this.#db
            .prepare("SELECT 1 AS present FROM sessions WHERE id = ?")
            .get(input.sessionId);

        if (!session) {
            throw new AppError("not_found", `Session ${input.sessionId} not found`);
        }

        if (input.signal?.aborted) {
            const now = this.#now();
            const id = randomUUID();

            this.#db
                .prepare(
                    `INSERT INTO approvals
                        (id, session_id, tool, summary, payload_json, status, decided_by, decided_at, created_at)
                     VALUES (?, ?, ?, ?, ?, 'aborted', 'system', ?, ?)`,
                )
                .run(
                    id,
                    input.sessionId,
                    input.tool,
                    input.summary,
                    JSON.stringify(input.payload ?? null),
                    now,
                    now,
                );

            const aborted = this.#get(id);

            this.#broadcast({ type: "approval.created", approval: aborted });
            this.#broadcast({ type: "approval.resolved", approval: aborted });

            return aborted;
        }

        const id = randomUUID();
        const createdAt = this.#now();
        const payloadJson = JSON.stringify(input.payload ?? null);

        this.#db
            .prepare(
                `INSERT INTO approvals
                    (id, session_id, tool, summary, payload_json, status, decided_by, decided_at, created_at)
                 VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`,
            )
            .run(id, input.sessionId, input.tool, input.summary, payloadJson, createdAt);

        const created = this.#get(id);

        this.#broadcast({ type: "approval.created", approval: created });

        return await new Promise<Approval>((resolveApproval) => {
            let settled = false;

            const finish = (approval: Approval): void => {
                if (settled) {
                    return;
                }

                settled = true;
                this.#waiters.delete(id);
                input.signal?.removeEventListener("abort", onAbort);
                resolveApproval(approval);
            };

            const onAbort = (): void => {
                const aborted = this.#abortRow(id);

                if (aborted !== null) {
                    finish(aborted);
                }
            };

            this.#waiters.set(id, finish);
            input.signal?.addEventListener("abort", onAbort, { once: true });

            if (input.signal?.aborted) {
                onAbort();
            }
        });
    }

    decide(id: string, input: DecideApproval | ApprovalDecision, decidedBy?: string): Approval {
        const parsed = DecideApprovalSchema.safeParse(
            typeof input === "string" ? { decision: input, decidedBy } : input,
        );

        if (!parsed.success) {
            const message = parsed.error.issues.map((issue) => issue.message).join("; ");

            throw new AppError("invalid", message || "Invalid approval decision");
        }

        const current = this.#getRow(id);

        if (!current) {
            throw new AppError("not_found", `Approval ${id} not found`);
        }

        if (current.status !== "pending") {
            throw new AppError("conflict", "Approval has already been resolved");
        }

        const decision = ApprovalDecisionSchema.parse(parsed.data.decision);
        const decidedAt = this.#now();
        const status = decision === "approve" ? "approved" : "denied";

        this.#db
            .prepare(
                `UPDATE approvals
                 SET status = ?, decided_by = ?, decided_at = ?
                 WHERE id = ? AND status = 'pending'`,
            )
            .run(status, parsed.data.decidedBy ?? "local", decidedAt, id);

        const updated = this.#get(id);
        const waiter = this.#waiters.get(id);

        if (waiter !== undefined) {
            this.#waiters.delete(id);
            waiter(updated);
        }

        this.#broadcast({ type: "approval.resolved", approval: updated });

        return updated;
    }

    abort(id: string): Approval | null {
        const current = this.#getRow(id);

        if (!current) {
            throw new AppError("not_found", `Approval ${id} not found`);
        }

        if (current.status !== "pending") {
            return rowToApproval(current);
        }

        const aborted = this.#abortRow(id);

        return aborted;
    }

    abortSession(sessionId: string): Approval[] {
        const rows = this.#db
            .prepare("SELECT id FROM approvals WHERE session_id = ? AND status = 'pending'")
            .all(sessionId) as unknown as Array<{ id: string }>;
        const aborted: Approval[] = [];

        for (const row of rows) {
            const approval = this.#abortRow(row.id);

            if (approval !== null) {
                aborted.push(approval);
            }
        }

        return aborted;
    }

    list(sessionId?: string): Approval[] {
        const rows = (sessionId === undefined
            ? this.#db.prepare("SELECT * FROM approvals ORDER BY created_at DESC").all()
            : this.#db
                  .prepare("SELECT * FROM approvals WHERE session_id = ? ORDER BY created_at DESC")
                  .all(sessionId)) as unknown as ApprovalRow[];

        return rows.map(rowToApproval);
    }

    get(id: string): Approval {
        return this.#get(id);
    }

    #getRow(id: string): ApprovalRow | undefined {
        return this.#db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as
            ApprovalRow | undefined;
    }

    #get(id: string): Approval {
        const row = this.#getRow(id);

        if (!row) {
            throw new AppError("not_found", `Approval ${id} not found`);
        }

        return rowToApproval(row);
    }

    #abortRow(id: string): Approval | null {
        const row = this.#getRow(id);

        if (!row) {
            return null;
        }

        if (row.status !== "pending") {
            return rowToApproval(row);
        }

        const now = this.#now();

        this.#db
            .prepare(
                `UPDATE approvals
                 SET status = 'aborted', decided_by = 'system', decided_at = ?
                 WHERE id = ? AND status = 'pending'`,
            )
            .run(now, id);

        const aborted = this.#get(id);
        const waiter = this.#waiters.get(id);

        if (waiter !== undefined) {
            this.#waiters.delete(id);
            waiter(aborted);
        }

        this.#broadcast({ type: "approval.resolved", approval: aborted });

        return aborted;
    }

    #broadcast(event: {
        type: "approval.created" | "approval.resolved";
        approval: Approval;
    }): void {
        if (this.#ws === undefined) {
            return;
        }

        this.#ws.broadcast({
            seq: this.#ws.latestSeq(),
            ...event,
        } as ServerEvent);
    }
}

export { ApprovalSchema };
