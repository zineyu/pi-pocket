import type { DatabaseSync } from "node:sqlite";
import { Type } from "typebox";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
    AppError,
    RECALL_ARCHIVE_TAG,
    RecallReadInputSchema,
    RecallSearchInputSchema,
    wrapFencedBlock,
    type RecallReadInput,
    type RecallSearchInput,
} from "@pi-pocket/shared";
import { messageContentToPlainText } from "./transcript-text.ts";

export const DEFAULT_RECALL_BUDGET_CHARS = 28_000;
export const RECALL_MAX_SNIPPET_CHARS = 200;
export const RECALL_MAX_SEARCH_RESULTS = 20;
export const RECALL_MAX_READ_MESSAGES = 100;
export const RECALL_BUDGET_MESSAGE =
    "Per-turn transcript recall character budget reached. Continue with what you already recalled or verify live state directly.";

const REDACTION_RULES: readonly [RegExp, string][] = [
    [
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        "[REDACTED PRIVATE KEY]",
    ],
    [/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3"],
    [/\bsk-(?:proj-|live-)?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]"],
    [/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED]"],
    [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
    [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
    [/(Authorization\s*:\s*(?:Bearer\s+)?)[^\s\r\n]+/gi, "$1[REDACTED]"],
    [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/g, "$1[REDACTED]"],
    [
        /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?)([^\s"',;]{3,})/gi,
        "$1[REDACTED]",
    ],
];

/** Redact common credential formats before archival snippets leave the server. */
export function redactSecrets(text: string): string {
    let output = text;

    for (const [pattern, replacement] of REDACTION_RULES) {
        output = output.replace(pattern, replacement);
    }

    return output;
}

function buildFtsQuery(query: string): string {
    return query
        .trim()
        .split(/\s+/)
        .filter((token) => token.length > 0)
        .map((token) => `"${token.replaceAll('"', '""')}"`)
        .join(" ");
}

function displayQuery(query: string): string {
    return query
        .replace(/[\r\n<>"]+/g, " ")
        .trim()
        .slice(0, 200);
}

function buildSnippet(text: string, query: string): string {
    const normalized = text.replace(/\s+/g, " ").trim();

    if (normalized.length <= RECALL_MAX_SNIPPET_CHARS) {
        return normalized;
    }

    const lower = normalized.toLowerCase();
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    let match = -1;

    for (const token of tokens) {
        const position = lower.indexOf(token);

        if (position !== -1) {
            match = position;
            break;
        }
    }

    if (match === -1) {
        return `${normalized.slice(0, RECALL_MAX_SNIPPET_CHARS)}…`;
    }

    const start = Math.max(0, match - 80);
    const end = Math.min(normalized.length, start + RECALL_MAX_SNIPPET_CHARS);

    return `${start > 0 ? "…" : ""}${normalized.slice(start, end)}${end < normalized.length ? "…" : ""}`;
}

export interface RecallSearchHit {
    readonly messageId: number;
    readonly role: string;
    readonly createdAt: number;
    readonly snippet: string;
}

interface MessageSearchRow {
    id: number;
    role: string;
    created_at: number;
    content_json: string;
}

interface ReadMessageRow {
    id: number;
    role: string;
    created_at: number;
    content_json: string;
}

export class RecallBudget {
    readonly maxChars: number;
    #used = 0;

    constructor(maxChars = DEFAULT_RECALL_BUDGET_CHARS) {
        if (!Number.isInteger(maxChars) || maxChars <= 0) {
            throw new AppError("invalid", "Recall char budget must be a positive integer");
        }

        this.maxChars = maxChars;
    }

    get usedChars(): number {
        return this.#used;
    }

    get remainingChars(): number {
        return this.maxChars - this.#used;
    }

    consume(chars: number): void {
        if (chars < 0 || this.#used + chars > this.maxChars) {
            throw new AppError("invalid", "Recall response exceeds the per-turn character budget");
        }

        this.#used += chars;
    }
}

export interface RecallTurnOptions {
    readonly budgetChars?: number;
}

export class RecallTurn {
    readonly sessionId: string;
    readonly budget: RecallBudget;
    readonly #db: DatabaseSync;

    constructor(db: DatabaseSync, sessionId: string, budget: RecallBudget) {
        this.#db = db;
        this.sessionId = sessionId;
        this.budget = budget;
    }

    get budgetChars(): number {
        return this.budget.maxChars;
    }

    get usedChars(): number {
        return this.budget.usedChars;
    }

    get remainingChars(): number {
        return this.budget.remainingChars;
    }

    searchHits(input: RecallSearchInput): RecallSearchHit[] {
        const parsed = RecallSearchInputSchema.safeParse(input);

        if (!parsed.success) {
            const message = parsed.error.issues.map((issue) => issue.message).join("; ");

            throw new AppError("invalid", message || "Invalid transcript search input");
        }

        const query = parsed.data.query;
        const limit = parsed.data.limit ?? 5;
        const ftsQuery = buildFtsQuery(query);

        if (ftsQuery.length === 0) {
            return [];
        }

        let rows: { message_id: number }[];

        try {
            rows = this.#db
                .prepare(
                    `SELECT rowid AS message_id
                     FROM messages_fts
                     WHERE messages_fts MATCH ? AND session_id = ?
                     ORDER BY bm25(messages_fts)
                     LIMIT ?`,
                )
                .all(
                    ftsQuery,
                    this.sessionId,
                    Math.min(limit, RECALL_MAX_SEARCH_RESULTS),
                ) as unknown as {
                message_id: number;
            }[];
        } catch {
            throw new AppError("invalid", "Invalid transcript search query");
        }

        const hits: RecallSearchHit[] = [];

        for (const row of rows) {
            const message = this.#db
                .prepare(
                    `SELECT id, role, created_at, content_json
                     FROM messages
                     WHERE id = ? AND session_id = ?`,
                )
                .get(row.message_id, this.sessionId) as MessageSearchRow | undefined;

            if (!message) {
                continue;
            }

            const text = redactSecrets(messageContentToPlainText(message.content_json));

            hits.push({
                messageId: message.id,
                role: message.role,
                createdAt: message.created_at,
                snippet: buildSnippet(text, query),
            });
        }

        return hits;
    }

    transcriptSearch(input: RecallSearchInput): string {
        const parsed = RecallSearchInputSchema.safeParse(input);

        if (!parsed.success) {
            const message = parsed.error.issues.map((issue) => issue.message).join("; ");

            throw new AppError("invalid", message || "Invalid transcript search input");
        }

        const query = parsed.data.query;
        const hits = this.searchHits(parsed.data);
        const safeQuery = displayQuery(query);

        if (hits.length === 0) {
            const empty = `No messages matched "${safeQuery}".`;

            return this.#consumeSmall(empty);
        }

        const header = `Transcript search results for "${safeQuery}" (${hits.length}):`;
        let output = header;

        for (const hit of hits) {
            const attrs = {
                tool: "transcript_search",
                message_id: String(hit.messageId),
                role: hit.role,
                created_at: String(hit.createdAt),
            };
            const separator = "\n\n";
            const fullEnvelope = wrapFencedBlock(RECALL_ARCHIVE_TAG, attrs, hit.snippet);
            const candidate = `${output}${separator}${fullEnvelope}`;

            if (candidate.length <= this.budget.remainingChars) {
                output = candidate;
                continue;
            }

            const emptyEnvelope = wrapFencedBlock(RECALL_ARCHIVE_TAG, attrs, "");
            const room =
                this.budget.remainingChars -
                output.length -
                separator.length -
                emptyEnvelope.length;

            if (room >= 8) {
                const clipped = `${hit.snippet.slice(0, room - 1)}…`;
                const partialEnvelope = wrapFencedBlock(RECALL_ARCHIVE_TAG, attrs, clipped);
                const partial = `${output}${separator}${partialEnvelope}`;

                if (partial.length <= this.budget.remainingChars) {
                    output = partial;
                }
            }

            break;
        }

        if (output === header) {
            return RECALL_BUDGET_MESSAGE;
        }

        this.budget.consume(output.length);

        return output;
    }

    transcriptRead(input: RecallReadInput): string {
        const parsed = RecallReadInputSchema.safeParse(input);

        if (!parsed.success) {
            const message = parsed.error.issues.map((issue) => issue.message).join("; ");

            throw new AppError("invalid", message || "Invalid transcript read input");
        }

        const from = parsed.data.fromMessageId;
        const to = parsed.data.toMessageId ?? from;

        if (to < from) {
            throw new AppError(
                "invalid",
                "toMessageId must be greater than or equal to fromMessageId",
            );
        }

        const rows = this.#db
            .prepare(
                `SELECT id, role, created_at, content_json
                 FROM messages
                 WHERE session_id = ? AND id >= ? AND id <= ?
                 ORDER BY id ASC
                 LIMIT ?`,
            )
            .all(this.sessionId, from, to, RECALL_MAX_READ_MESSAGES) as unknown as ReadMessageRow[];

        if (rows.length === 0) {
            return this.#consumeSmall(`No messages found in range #${from}–#${to}.`);
        }

        const body = rows
            .map((row) => {
                const text = redactSecrets(messageContentToPlainText(row.content_json));

                return `#${row.id} ${row.role} (${new Date(row.created_at).toISOString()})\n${text}`;
            })
            .join("\n\n");
        const attrs = {
            tool: "transcript_read",
            from_message_id: String(from),
            to_message_id: String(to),
            count: String(rows.length),
        };
        const envelope = wrapFencedBlock(RECALL_ARCHIVE_TAG, attrs, body);

        if (envelope.length <= this.budget.remainingChars) {
            this.budget.consume(envelope.length);

            return envelope;
        }

        const emptyEnvelope = wrapFencedBlock(RECALL_ARCHIVE_TAG, attrs, "");
        const room = this.budget.remainingChars - emptyEnvelope.length;

        if (room < 8) {
            return RECALL_BUDGET_MESSAGE;
        }

        const clipped = `${body.slice(0, room - 1)}…`;
        const partial = wrapFencedBlock(RECALL_ARCHIVE_TAG, attrs, clipped);

        if (partial.length > this.budget.remainingChars) {
            return RECALL_BUDGET_MESSAGE;
        }

        this.budget.consume(partial.length);

        return partial;
    }

    tools(): ToolDefinition[] {
        return [
            defineTool({
                name: "transcript_search",
                label: "Transcript search",
                description:
                    "Search this session's full transcript, including messages before compaction. Returns redacted snippets in archival fences.",
                parameters: Type.Object({
                    query: Type.String({ minLength: 1, maxLength: 200 }),
                    limit: Type.Optional(
                        Type.Integer({ minimum: 1, maximum: RECALL_MAX_SEARCH_RESULTS }),
                    ),
                }),
                execute: async (_toolCallId, params) => {
                    const text = this.transcriptSearch({
                        query: params.query,
                        ...(params.limit === undefined ? {} : { limit: params.limit }),
                    });

                    return {
                        content: [{ type: "text" as const, text }],
                        details: {
                            kind: "transcript_search",
                            usedChars: this.usedChars,
                            budgetChars: this.budgetChars,
                        },
                    };
                },
            }),
            defineTool({
                name: "transcript_read",
                label: "Transcript read",
                description:
                    "Read a message-id range from this session's full transcript, including compacted history. Returns redacted text in an archival fence.",
                parameters: Type.Object({
                    fromMessageId: Type.Integer({ minimum: 1 }),
                    toMessageId: Type.Optional(Type.Integer({ minimum: 1 })),
                }),
                execute: async (_toolCallId, params) => {
                    const text = this.transcriptRead({
                        fromMessageId: params.fromMessageId,
                        ...(params.toMessageId === undefined
                            ? {}
                            : { toMessageId: params.toMessageId }),
                    });

                    return {
                        content: [{ type: "text" as const, text }],
                        details: {
                            kind: "transcript_read",
                            usedChars: this.usedChars,
                            budgetChars: this.budgetChars,
                        },
                    };
                },
            }),
        ];
    }

    #consumeSmall(text: string): string {
        if (text.length > this.budget.remainingChars) {
            return RECALL_BUDGET_MESSAGE;
        }

        this.budget.consume(text.length);

        return text;
    }
}

export interface RecallServiceOptions {
    readonly db: DatabaseSync;
    readonly defaultBudgetChars?: number;
}

/** SQLite FTS5-backed transcript recall with per-turn budgets and redacted archival envelopes. */
export class RecallService {
    readonly #db: DatabaseSync;
    readonly #defaultBudgetChars: number;

    constructor(options: RecallServiceOptions) {
        this.#db = options.db;
        this.#defaultBudgetChars = options.defaultBudgetChars ?? DEFAULT_RECALL_BUDGET_CHARS;
    }

    startTurn(sessionId: string, options: RecallTurnOptions = {}): RecallTurn {
        const session = this.#db
            .prepare("SELECT 1 AS present FROM sessions WHERE id = ?")
            .get(sessionId);

        if (!session) {
            throw new AppError("not_found", `Session ${sessionId} not found`);
        }

        const budget = new RecallBudget(options.budgetChars ?? this.#defaultBudgetChars);

        return new RecallTurn(this.#db, sessionId, budget);
    }

    createTools(sessionId: string, options: RecallTurnOptions = {}): ToolDefinition[] {
        return this.startTurn(sessionId, options).tools();
    }
}
