import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Context } from "@earendil-works/chord/context";
import { defineTask, type Task, type TaskRuntime } from "@earendil-works/pi-durable";
import {
    AppError,
    CreateWatchSchema,
    UpdateWatchSchema,
    describeError,
    type CreateWatch,
    type InboxDeliveryResult,
    type UpdateWatch,
    type Watch,
    type WatchKind,
} from "@pi-pocket/shared";
import type { TaskService } from "../tasks/service.ts";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";
import { apiArgs, parsePr, parseRepo, repoArgs, runGh, type Gh } from "./github.ts";

const WATCH_TASK_KIND = "automation.watch";
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MAX_SEEN = 1_000;
const MAX_LOG_CHARS = 4_000;
const REPO_EVENTS = ["issues", "prs", "ci", "releases", "mentions"] as const;

interface WatchRow {
    id: string;
    session_id: string;
    user_id: string;
    kind: string;
    repo: string;
    target_json: string;
    instructions: string;
    state_json: string;
    task_id: string | null;
    created_at: number;
}

interface WatchTaskInput {
    readonly watchId: string;
}

interface WatchState {
    seen: string[];
    seenChecks: string[];
    seenRemarks: string[];
    lastError?: string;
    lastPollAt?: number;
    [key: string]: unknown;
}

interface GhAuthor {
    login?: string;
    type?: string;
}

interface GhComment {
    id?: string | number;
    body?: string;
    author?: GhAuthor;
    user?: GhAuthor;
    authorAssociation?: string;
    author_association?: string;
    createdAt?: string;
    created_at?: string;
    submittedAt?: string;
    state?: string;
    path?: string;
    line?: number;
    original_line?: number;
    isMinimized?: boolean;
}

interface GhRollup {
    __typename?: string;
    id?: string | number;
    name?: string;
    context?: string;
    status?: string;
    conclusion?: string | null;
    state?: string;
    detailsUrl?: string;
    targetUrl?: string;
    output?: { title?: string; summary?: string; text?: string };
}

interface NormalizedCheck {
    key: string;
    name: string;
    state: "failed" | "pending" | "passed";
    url?: string;
    job?: string;
    conclusion?: string;
    detail?: string;
}

export interface WatchPollResult {
    readonly watch: Watch;
    readonly delivered: number;
    readonly rateLimited: boolean;
    readonly error?: string;
}

export interface WatchesServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly inbox: InboxService;
    readonly tasks: TaskService;
    readonly gh?: Gh;
    readonly now?: () => number;
    readonly pollIntervalMs?: number;
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rowToWatch(row: WatchRow): Watch {
    return {
        id: row.id,
        sessionId: row.session_id,
        userId: row.user_id,
        kind: row.kind as WatchKind,
        repo: row.repo,
        target: parseJson(row.target_json),
        instructions: row.instructions,
        state: parseJson(row.state_json),
        taskId: row.task_id,
        createdAt: row.created_at,
    };
}

function emptyState(value: unknown): WatchState {
    const base: WatchState = {
        seen: [],
        seenChecks: [],
        seenRemarks: [],
    };

    if (!isRecord(value)) {
        return base;
    }

    return {
        ...value,
        seen: Array.isArray(value.seen)
            ? value.seen.filter((item) => typeof item === "string")
            : [],
        seenChecks: Array.isArray(value.seenChecks)
            ? value.seenChecks.filter((item) => typeof item === "string")
            : [],
        seenRemarks: Array.isArray(value.seenRemarks)
            ? value.seenRemarks.filter((item) => typeof item === "string")
            : [],
    };
}

function boundedAdd(list: string[], value: string): void {
    if (!list.includes(value)) {
        list.push(value);
    }

    if (list.length > MAX_SEEN) {
        list.splice(0, list.length - MAX_SEEN);
    }
}

function checkOf(item: GhRollup, index: number): NormalizedCheck {
    const url = item.detailsUrl ?? item.targetUrl;
    const job = /\/actions\/runs\/\d+\/job(?:s)?\/(\d+)/.exec(url ?? "")?.[1];
    const name = item.name ?? item.context ?? "check";
    let state: NormalizedCheck["state"];

    if (item.__typename === "StatusContext") {
        const value = item.state ?? "";

        state =
            value === "PENDING"
                ? "pending"
                : value === "FAILURE" || value === "ERROR"
                  ? "failed"
                  : "passed";
    } else if (item.status !== undefined && item.status !== "COMPLETED") {
        state = "pending";
    } else {
        const conclusion = item.conclusion ?? item.state ?? "";
        state = ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR", "FAILED"].includes(
            conclusion.toUpperCase(),
        )
            ? "failed"
            : "passed";
    }

    const conclusion = item.conclusion ?? item.state ?? undefined;
    const detail = item.output?.text ?? item.output?.summary ?? item.output?.title;
    const key = `${name}:${conclusion ?? ""}:${url ?? job ?? index}`;

    return {
        key,
        name,
        state,
        ...(url === undefined || url === "" ? {} : { url }),
        ...(job === undefined ? {} : { job }),
        ...(conclusion === undefined ? {} : { conclusion }),
        ...(detail === undefined || detail === "" ? {} : { detail }),
    };
}

function ghJson(raw: unknown): unknown {
    if (typeof raw === "string") {
        return parseJson(raw);
    }

    return raw;
}

function authorOf(comment: GhComment): string {
    return comment.author?.login ?? comment.user?.login ?? "someone";
}

function commentText(comment: GhComment): string {
    return (comment.body ?? "").trim();
}

function idOf(item: unknown, fallback: string): string {
    if (isRecord(item)) {
        const id = item.id ?? item.node_id ?? item.number ?? item.name ?? item.tag_name;

        if (typeof id === "string" || typeof id === "number") {
            return String(id);
        }
    }

    return createHash("sha256")
        .update(JSON.stringify(item) ?? fallback)
        .digest("hex")
        .slice(0, 24);
}

function eventListOf(target: unknown): string[] {
    if (!isRecord(target)) {
        return [...REPO_EVENTS];
    }

    const raw = target.events;

    if (!Array.isArray(raw) || raw.length === 0) {
        return [...REPO_EVENTS];
    }

    const events = raw
        .filter((event): event is string => typeof event === "string")
        .map((event) => event.trim().toLowerCase())
        .map((event) => {
            if (event === "pull" || event === "pull_request" || event === "pull-requests") {
                return "prs";
            }

            if (event === "issue") {
                return "issues";
            }

            if (event === "release") {
                return "releases";
            }

            if (event === "workflow" || event === "runs" || event === "checks") {
                return "ci";
            }

            if (event === "mention") {
                return "mentions";
            }

            return event;
        });

    return events.length > 0 ? [...new Set(events)] : [...REPO_EVENTS];
}

function extractPrNumber(repo: string, target: Record<string, unknown>): number | undefined {
    const number = target.number;

    if (typeof number === "number" && Number.isInteger(number) && number > 0) {
        return number;
    }

    if (typeof number === "string" && /^\d+$/.test(number)) {
        return Number(number);
    }

    const pr = target.pr ?? target.pullRequest ?? target.url;

    if (typeof pr === "string") {
        const parsed =
            parsePr(pr) ?? (pr.includes("#") ? parsePr(`${repo}#${pr.split("#")[1]}`) : undefined);

        if (parsed !== undefined) {
            return parsed.number;
        }

        if (/^\d+$/.test(pr)) {
            return Number(pr);
        }
    }

    return undefined;
}

function normalizeRepoInput(repo: string): string {
    const parsed = parseRepo(repo.trim().replace(/\/+$/, ""));

    if (parsed !== undefined) {
        return parsed;
    }

    throw new AppError("invalid", `Invalid GitHub repository: ${repo}`);
}

/** Unified PR + repository watch polling service backed by one durable task handler. */
export class WatchService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #inbox: InboxService;
    readonly #tasks: TaskService;
    readonly #definition: Task<WatchTaskInput, { phase: "poll" }, unknown, object>;
    readonly #now: () => number;
    gh: Gh;
    pollIntervalMs: number;

    constructor(options: WatchesServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#inbox = options.inbox;
        this.#tasks = options.tasks;
        this.#now = options.now ?? Date.now;
        this.gh = options.gh ?? runGh;
        this.pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);

        this.#definition = defineTask<WatchTaskInput, { phase: "poll" }, unknown, object>({
            name: WATCH_TASK_KIND,
            version: 1,
            initial: () => ({ phase: "poll" }),
            phases: {
                poll: async (task, runtime, context) =>
                    this.#pollTask(task.input, runtime, context),
            },
            abort: async (_task, runtime, context) => {
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                );
            },
        });
        this.#tasks.registerTask(this.#definition, ({ input }) => {
            const row = this.#findRow(input.watchId);

            return {
                label: row?.kind === "pr" ? "PR watch" : "Repo watch",
                detail: row?.repo,
                ...(row ? { sessionId: row.session_id } : {}),
            };
        });
    }

    get taskKind(): string {
        return WATCH_TASK_KIND;
    }

    create(input: CreateWatch & { sessionId: string }): Promise<Watch>;
    create(sessionId: string, input: CreateWatch): Promise<Watch>;
    async create(
        first: (CreateWatch & { sessionId: string }) | string,
        second?: CreateWatch,
    ): Promise<Watch> {
        const rawInput = (
            typeof first === "string"
                ? { ...(second ?? ({} as CreateWatch)), sessionId: first }
                : first
        ) as CreateWatch & { sessionId: string } & Record<string, unknown>;
        const raw = {
            ...rawInput,
            ...(rawInput.target === undefined && rawInput.targetJson !== undefined
                ? { target: rawInput.targetJson }
                : {}),
            ...(rawInput.target === undefined && typeof rawInput.target_json === "string"
                ? { target: parseJson(rawInput.target_json) ?? undefined }
                : {}),
        } as typeof rawInput;
        const parsed = CreateWatchSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid watch request",
            );
        }

        const session = this.#sessions.get(raw.sessionId);
        const repo = normalizeRepoInput(parsed.data.repo);
        const kind = parsed.data.kind;
        const rawTarget = parsed.data.target;
        let target: Record<string, unknown>;

        if (isRecord(rawTarget)) {
            target = { ...rawTarget };
        } else if (typeof rawTarget === "number") {
            target = { number: rawTarget };
        } else if (typeof rawTarget === "string") {
            target = { url: rawTarget };
        } else {
            target = {};
        }

        if (parsed.data.number !== undefined && target.number === undefined) {
            target.number = parsed.data.number;
        }

        if (raw.number !== undefined && target.number === undefined) {
            target.number = raw.number;
        }

        if (parsed.data.events !== undefined && target.events === undefined) {
            target.events = parsed.data.events;
        }

        if (raw.events !== undefined && target.events === undefined) {
            target.events = raw.events;
        }

        if (kind === "pr") {
            const number = extractPrNumber(repo, target);

            if (number === undefined) {
                throw new AppError("invalid", "PR watches need a pull request number");
            }

            target = { ...target, number };
        }

        const id = randomUUID();
        const createdAt = this.#now();
        const initialState =
            raw.state !== undefined
                ? raw.state
                : typeof raw.state_json === "string"
                  ? (parseJson(raw.state_json) ?? {})
                  : {};

        this.#db
            .prepare(
                `INSERT INTO watches
                    (id, session_id, user_id, kind, repo, target_json, instructions, state_json, task_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            )
            .run(
                id,
                session.id,
                parsed.data.userId ?? "local",
                kind,
                repo,
                JSON.stringify(target),
                parsed.data.instructions ?? "",
                JSON.stringify(initialState),
                createdAt,
            );

        await this.#ensureTask(id);

        return this.get(id);
    }

    add(sessionId: string, input: CreateWatch): Promise<Watch> {
        return this.create(sessionId, input);
    }

    list(sessionId?: string): Watch[] {
        if (sessionId !== undefined) {
            this.#sessions.get(sessionId);
        }

        const rows = (sessionId === undefined
            ? this.#db.prepare("SELECT * FROM watches ORDER BY created_at DESC, id DESC").all()
            : this.#db
                  .prepare(
                      "SELECT * FROM watches WHERE session_id = ? ORDER BY created_at DESC, id DESC",
                  )
                  .all(sessionId)) as unknown as WatchRow[];

        return rows.map(rowToWatch);
    }

    get(id: string): Watch {
        return rowToWatch(this.#getRow(id));
    }

    update(id: string, patch: UpdateWatch): Watch {
        const current = this.#getRow(id);
        const parsed = UpdateWatchSchema.safeParse(patch);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid watch update",
            );
        }

        this.#db
            .prepare(
                "UPDATE watches SET target_json = ?, instructions = ?, state_json = ? WHERE id = ?",
            )
            .run(
                parsed.data.target !== undefined
                    ? JSON.stringify(parsed.data.target)
                    : current.target_json,
                parsed.data.instructions ?? current.instructions,
                parsed.data.state !== undefined
                    ? JSON.stringify(parsed.data.state)
                    : current.state_json,
                id,
            );

        return this.get(id);
    }

    async remove(id: string): Promise<void> {
        const row = this.#getRow(id);

        if (row.task_id !== null) {
            const task = await this.#tasks.getTask(row.task_id);

            if (task !== undefined && task.state.status !== "terminal") {
                await this.#tasks.abort(row.task_id);
            }
        }

        this.#db.prepare("DELETE FROM watches WHERE id = ?").run(id);
    }

    async cancel(id: string): Promise<void> {
        await this.remove(id);
    }

    async poll(id?: string): Promise<WatchPollResult[]> {
        const ids = id === undefined ? this.list().map((watch) => watch.id) : [id];

        return Promise.all(ids.map((watchId) => this.pollWatch(watchId)));
    }

    async pollWatch(id: string): Promise<WatchPollResult> {
        const row = this.#getRow(id);
        const state = emptyState(parseJson(row.state_json));
        let delivered = 0;
        let rateLimited = false;
        let error: string | undefined;

        try {
            if (row.kind === "pr") {
                const result = await this.#pollPr(row, state);

                delivered += result.delivered;
                rateLimited = result.rateLimited;
            } else {
                const result = await this.#pollRepo(row, state);

                delivered += result.delivered;
                rateLimited = result.rateLimited;
            }
        } catch (caught) {
            error = describeError(caught);
            state.lastError = error;
        }

        state.lastPollAt = this.#now();
        this.#db
            .prepare("UPDATE watches SET state_json = ? WHERE id = ?")
            .run(JSON.stringify(state), id);

        const result: WatchPollResult = {
            watch: this.get(id),
            delivered,
            rateLimited,
            ...(error === undefined ? {} : { error }),
        };

        return result;
    }

    async #pollTask(
        input: WatchTaskInput,
        runtime: TaskRuntime<WatchTaskInput, { phase: "poll" }, unknown, object>,
        context: Context,
    ): Promise<void> {
        const row = this.#findRow(input.watchId);

        if (row === undefined) {
            await runtime.commit(
                () => ({
                    status: "terminal",
                    outcome: { status: "completed", result: { status: "missing" } },
                }),
                context,
            );

            return;
        }

        await this.pollWatch(row.id);
        await runtime.commit(
            () => ({
                status: "sleeping",
                until: Date.now() + this.pollIntervalMs,
                checkpoint: { phase: "poll" },
            }),
            context,
        );
    }

    #findRow(id: string): WatchRow | undefined {
        return this.#db.prepare("SELECT * FROM watches WHERE id = ?").get(id) as
            WatchRow | undefined;
    }

    #getRow(id: string): WatchRow {
        const row = this.#findRow(id);

        if (row === undefined) {
            throw new AppError("not_found", `Watch ${id} not found`);
        }

        return row;
    }

    async #ensureTask(id: string): Promise<string> {
        const row = this.#getRow(id);

        if (row.task_id !== null) {
            const existing = await this.#tasks.getTask(row.task_id);

            if (existing !== undefined && existing.state.status !== "terminal") {
                return row.task_id;
            }
        }

        const taskId = await this.#tasks.createTask(this.#definition, { watchId: id });

        this.#db.prepare("UPDATE watches SET task_id = ? WHERE id = ?").run(String(taskId), id);

        return String(taskId);
    }

    async #deliver(
        row: WatchRow,
        state: WatchState,
        key: string,
        tag: "ci-log" | "github-event",
        content: string,
    ): Promise<InboxDeliveryResult> {
        const result = await this.#inbox.deliver(row.session_id, {
            trust: "external",
            source: `github:${row.id}`,
            idempotencyKey: `watch:${row.id}:${key}`,
            content: content.length > 32_000 ? content.slice(0, 32_000) : content,
            tag,
            attrs: { repo: row.repo, watch: row.kind },
            mode: "followUp",
        });

        if (result.status === "delivered" || result.status === "duplicate") {
            boundedAdd(state.seen, key);
        }

        return result;
    }

    async #fetchJson(args: string[]): Promise<unknown> {
        return ghJson(await this.gh(args));
    }

    async #pollPr(
        row: WatchRow,
        state: WatchState,
    ): Promise<{ delivered: number; rateLimited: boolean }> {
        const { repo, host, path } = repoArgs(row.repo);
        const target = isRecord(parseJson(row.target_json)) ? parseJson(row.target_json) : {};
        const number = isRecord(target) ? extractPrNumber(row.repo, target) : undefined;

        if (number === undefined) {
            throw new AppError("invalid", "PR watch is missing its number");
        }

        let pr: Record<string, unknown>;

        try {
            const raw = await this.#fetchJson([
                "pr",
                "view",
                String(number),
                "--repo",
                repo,
                "--json",
                "state,title,headRefOid,baseRefName,mergeable,statusCheckRollup,comments,reviews",
            ]);

            if (!isRecord(raw)) {
                throw new Error("GitHub returned an invalid PR payload");
            }

            pr = raw;
        } catch (cliError) {
            try {
                const raw = await this.#fetchJson(
                    apiArgs(row.repo, `repos/${path}/pulls/${number}`),
                );

                if (!isRecord(raw)) {
                    throw cliError;
                }

                pr = raw;
            } catch {
                throw cliError;
            }
        }

        let lineComments: unknown = [];

        try {
            lineComments = await this.#fetchJson(
                apiArgs(
                    row.repo,
                    `repos/${path}/pulls/${number}/comments?per_page=100&sort=created&direction=desc`,
                ),
            );
        } catch {
            lineComments = [];
        }

        let delivered = 0;
        let rateLimited = false;
        const head = typeof pr.headRefOid === "string" ? pr.headRefOid : "";
        const title = typeof pr.title === "string" ? pr.title : "";
        const rollup = Array.isArray(pr.statusCheckRollup)
            ? (pr.statusCheckRollup as GhRollup[])
            : [];

        for (let index = 0; index < rollup.length; index += 1) {
            const check = checkOf(rollup[index]!, index);

            if (check.state !== "failed" || state.seenChecks.includes(check.key)) {
                continue;
            }

            const log = await this.#checkLog(repo, path, check, host);
            const lines = [
                `Pull request #${number}${title ? ` (${title})` : ""} in ${row.repo}: check "${check.name}" failed${check.conclusion ? ` (${check.conclusion})` : ""}.`,
            ];

            if (check.url !== undefined) {
                lines.push(`Details: ${check.url}`);
            }

            if (check.detail !== undefined) {
                lines.push(check.detail);
            }

            if (log.length > 0) {
                lines.push("", log);
            }

            const result = await this.#deliver(
                row,
                state,
                `check:${number}:${head}:${check.key}`,
                "ci-log",
                lines.join("\n"),
            );

            if (result.status === "rate_limited") {
                rateLimited = true;
                break;
            }

            if (result.status === "delivered" || result.status === "duplicate") {
                delivered += 1;
                boundedAdd(state.seenChecks, check.key);
            }
        }

        const remarks: Array<{ key: string; text: string }> = [];
        const comments = Array.isArray(pr.comments) ? (pr.comments as GhComment[]) : [];
        const reviews = Array.isArray(pr.reviews) ? (pr.reviews as GhComment[]) : [];
        const lines = Array.isArray(lineComments)
            ? (lineComments as GhComment[])
            : isRecord(lineComments) && Array.isArray(lineComments.items)
              ? (lineComments.items as GhComment[])
              : [];

        for (const [index, comment] of comments.entries()) {
            const text = commentText(comment);

            if (text.length === 0 || comment.isMinimized === true) {
                continue;
            }

            const id = comment.id !== undefined ? `c${String(comment.id)}` : `c${index}`;

            remarks.push({
                key: `remark:${number}:${id}`,
                text: `PR #${number} comment from ${authorOf(comment)}:\n${text}`,
            });
        }

        for (const [index, review] of reviews.entries()) {
            const text = commentText(review);
            const changes = review.state === "CHANGES_REQUESTED";

            if (text.length === 0 && !changes) {
                continue;
            }

            const id = review.id !== undefined ? `r${String(review.id)}` : `r${index}`;
            const body = text.length > 0 ? text : "(changes requested)";

            remarks.push({
                key: `remark:${number}:${id}`,
                text: `PR #${number} review from ${authorOf(review)} (${review.state ?? "REVIEW"}):\n${body}`,
            });
        }

        for (const [index, comment] of lines.entries()) {
            const text = commentText(comment);

            if (text.length === 0) {
                continue;
            }

            const id = comment.id !== undefined ? `l${String(comment.id)}` : `l${index}`;
            const where = comment.path
                ? ` at ${comment.path}${comment.line === undefined ? "" : `:${comment.line}`}`
                : "";

            remarks.push({
                key: `remark:${number}:${id}`,
                text: `PR #${number} line comment from ${authorOf(comment)}${where}:\n${text}`,
            });
        }

        for (const remark of remarks) {
            if (state.seenRemarks.includes(remark.key)) {
                continue;
            }

            if (rateLimited) {
                break;
            }

            const result = await this.#deliver(
                row,
                state,
                remark.key,
                "github-event",
                `${remark.text}\n\nRepository: ${row.repo}\nPull request: #${number}`,
            );

            if (result.status === "rate_limited") {
                rateLimited = true;
                break;
            }

            if (result.status === "delivered" || result.status === "duplicate") {
                delivered += 1;
                boundedAdd(state.seenRemarks, remark.key);
            }
        }

        delete state.lastError;

        return { delivered, rateLimited };
    }

    async #checkLog(
        repo: string,
        path: string,
        check: NormalizedCheck,
        host: string | undefined,
    ): Promise<string> {
        if (check.job !== undefined) {
            try {
                const raw = await this.gh([
                    "run",
                    "view",
                    "--job",
                    check.job,
                    "--log-failed",
                    "--repo",
                    repo,
                ]);
                const cleaned = raw
                    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
                    .trim()
                    .slice(-MAX_LOG_CHARS);

                if (cleaned.length > 0) {
                    return cleaned;
                }
            } catch {
                // Fall through to details from the check payload.
            }
        }

        if (check.detail !== undefined) {
            return check.detail.slice(-MAX_LOG_CHARS);
        }

        return "";
    }

    async #pollRepo(
        row: WatchRow,
        state: WatchState,
    ): Promise<{ delivered: number; rateLimited: boolean }> {
        const { path } = repoArgs(row.repo);
        const target = isRecord(parseJson(row.target_json)) ? parseJson(row.target_json) : {};
        const events = isRecord(target) ? eventListOf(target) : [...REPO_EVENTS];
        const branch =
            isRecord(target) && typeof target.branch === "string" ? target.branch : undefined;
        const items: Array<{
            key: string;
            tag: "ci-log" | "github-event";
            text: string;
        }> = [];
        const addItems = (
            raw: unknown,
            type: string,
            render: (item: unknown, id: string) => string,
            listKey?: string,
        ): void => {
            let source: unknown[] = [];

            if (Array.isArray(raw)) {
                source = raw;
            } else if (isRecord(raw)) {
                if (listKey !== undefined && Array.isArray(raw[listKey])) {
                    source = raw[listKey] as unknown[];
                } else if (Array.isArray(raw.items)) {
                    source = raw.items as unknown[];
                }
            }

            for (const item of source) {
                const id = idOf(item, `${type}-${items.length}`);

                items.push({
                    key: `${type}:${id}`,
                    tag:
                        type === "ci" && isRecord(item) && item.conclusion === "failure"
                            ? "ci-log"
                            : "github-event",
                    text: render(item, id),
                });
            }
        };

        if (events.includes("issues")) {
            try {
                const raw = await this.#fetchJson(
                    apiArgs(
                        row.repo,
                        `repos/${path}/issues?state=open&sort=created&direction=desc&per_page=50`,
                    ),
                );

                const issueList = (
                    Array.isArray(raw)
                        ? raw
                        : isRecord(raw) && Array.isArray(raw.items)
                          ? raw.items
                          : []
                ).filter((item) => !(isRecord(item) && item.pull_request !== undefined));

                addItems(issueList, "issue", (item) => {
                    const record = isRecord(item) ? item : {};
                    const title = String(record.title ?? "Issue");
                    const url = typeof record.html_url === "string" ? record.html_url : "";
                    const body = typeof record.body === "string" ? record.body : "";
                    const author = isRecord(record.user) ? String(record.user.login ?? "") : "";

                    return [
                        `New issue ${row.repo}#${record.number ?? ""}: ${title}`,
                        author ? `Author: ${author}` : "",
                        url ? `URL: ${url}` : "",
                        body ? `\n${body}` : "",
                    ]
                        .filter((line) => line.length > 0)
                        .join("\n");
                });
            } catch (error) {
                state.lastError = describeError(error);
            }
        }

        if (events.includes("prs")) {
            try {
                const raw = await this.#fetchJson(
                    apiArgs(
                        row.repo,
                        `repos/${path}/pulls?state=open&sort=updated&direction=desc&per_page=30`,
                    ),
                );

                addItems(raw, "pr", (item) => {
                    const record = isRecord(item) ? item : {};
                    const title = String(record.title ?? "Pull request");
                    const url = typeof record.html_url === "string" ? record.html_url : "";
                    const body = typeof record.body === "string" ? record.body : "";

                    return [
                        `Pull request ${row.repo}#${record.number ?? ""}: ${title}`,
                        url ? `URL: ${url}` : "",
                        body ? `\n${body}` : "",
                    ]
                        .filter((line) => line.length > 0)
                        .join("\n");
                });
            } catch (error) {
                state.lastError = describeError(error);
            }
        }

        if (events.includes("ci")) {
            try {
                const query = branch === undefined ? "" : `&branch=${encodeURIComponent(branch)}`;
                const raw = await this.#fetchJson(
                    apiArgs(
                        row.repo,
                        `repos/${path}/actions/runs?status=completed&per_page=20${query}`,
                    ),
                );

                addItems(
                    raw,
                    "ci",
                    (item) => {
                        const record = isRecord(item) ? item : {};
                        const name = String(record.name ?? "workflow");
                        const conclusion = String(record.conclusion ?? "completed");
                        const url = typeof record.html_url === "string" ? record.html_url : "";

                        return [
                            `CI run ${row.repo} ${name}: ${conclusion}`,
                            url ? `URL: ${url}` : "",
                            typeof record.head_branch === "string"
                                ? `Branch: ${record.head_branch}`
                                : "",
                        ]
                            .filter((line) => line.length > 0)
                            .join("\n");
                    },
                    "workflow_runs",
                );
            } catch (error) {
                state.lastError = describeError(error);
            }
        }

        if (events.includes("releases")) {
            try {
                const raw = await this.#fetchJson(
                    apiArgs(row.repo, `repos/${path}/releases?per_page=10`),
                );

                addItems(raw, "release", (item) => {
                    const record = isRecord(item) ? item : {};
                    const name = String(record.name ?? record.tag_name ?? "release");
                    const url = typeof record.html_url === "string" ? record.html_url : "";
                    const body = typeof record.body === "string" ? record.body : "";

                    return [
                        `Release ${row.repo} ${name}${record.tag_name ? ` (${record.tag_name})` : ""}`,
                        url ? `URL: ${url}` : "",
                        body ? `\n${body}` : "",
                    ]
                        .filter((line) => line.length > 0)
                        .join("\n");
                });
            } catch (error) {
                state.lastError = describeError(error);
            }
        }

        if (events.includes("mentions")) {
            try {
                const raw = await this.#fetchJson(
                    apiArgs(
                        row.repo,
                        `repos/${path}/issues/comments?sort=created&direction=desc&per_page=50`,
                    ),
                );

                addItems(raw, "mention", (item) => {
                    const record = isRecord(item) ? item : {};
                    const body = typeof record.body === "string" ? record.body : "";
                    const author = isRecord(record.user) ? String(record.user.login ?? "") : "";
                    const url = typeof record.html_url === "string" ? record.html_url : "";

                    return [
                        `Mention in ${row.repo}${author ? ` from ${author}` : ""}:`,
                        body,
                        url ? `URL: ${url}` : "",
                    ]
                        .filter((line) => line.length > 0)
                        .join("\n");
                });

                // Comments from the mentions endpoint are delivered as fenced data;
                // mentionsPi remains available for callers that want to filter them.
            } catch (error) {
                state.lastError = describeError(error);
            }
        }

        const filteredItems = items.filter((entry) => {
            if (entry.text.length === 0) {
                return false;
            }

            return !state.seen.includes(entry.key);
        });

        let delivered = 0;
        let rateLimited = false;

        for (const item of filteredItems) {
            const result = await this.#deliver(row, state, item.key, item.tag, item.text);

            if (result.status === "rate_limited") {
                rateLimited = true;
                break;
            }

            if (result.status === "delivered" || result.status === "duplicate") {
                delivered += 1;
            }
        }

        return { delivered, rateLimited };
    }
}
