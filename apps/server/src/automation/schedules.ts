import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    CreateScheduleSchema,
    UpdateScheduleSchema,
    type CreateSchedule,
    type Schedule,
    type UpdateSchedule,
} from "@pi-pocket/shared";
import type { CompactionService } from "../context/compaction.ts";
import type { DurableRunner, TaskContext } from "../durable/runner.ts";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";

const SCHEDULE_TASK_KIND = "automation.schedule";

interface ScheduleRow {
    id: string;
    session_id: string;
    user_id: string;
    cron_or_at: string;
    prompt: string;
    paused: number;
    next_run_at: number | null;
    task_id: string | null;
    skipped_count: number;
    created_at: number;
}

interface ScheduleTaskInput {
    readonly scheduleId: string;
}

export interface ScheduleQueue {
    list(sessionId: string): unknown[];
}

export interface SchedulesServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly durable: DurableRunner;
    readonly inbox: InboxService;
    readonly queue: ScheduleQueue;
    readonly compaction?: Pick<CompactionService, "run">;
    readonly now?: () => number;
}

function rowToSchedule(row: ScheduleRow): Schedule {
    return {
        id: row.id,
        sessionId: row.session_id,
        userId: row.user_id,
        cronOrAt: row.cron_or_at,
        prompt: row.prompt,
        paused: row.paused === 1,
        nextRunAt: row.next_run_at,
        taskId: row.task_id,
        skippedCount: row.skipped_count,
        createdAt: row.created_at,
    };
}

interface Duration {
    readonly ms: number;
}

function parseDurationUnit(unit: string): number | undefined {
    switch (unit.toLowerCase()) {
        case "ms":
            return 1;
        case "s":
        case "sec":
        case "second":
        case "seconds":
            return 1_000;
        case "m":
        case "min":
        case "minute":
        case "minutes":
            return 60_000;
        case "h":
        case "hr":
        case "hour":
        case "hours":
            return 3_600_000;
        case "d":
        case "day":
        case "days":
            return 86_400_000;
        default:
            return undefined;
    }
}

function parseDuration(text: string): Duration | undefined {
    const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)$/.exec(text.trim());

    if (match === null) {
        return undefined;
    }

    const unit = parseDurationUnit(match[2]!);
    const amount = Number(match[1]);

    if (unit === undefined || !Number.isFinite(amount) || amount <= 0) {
        return undefined;
    }

    return { ms: Math.round(amount * unit) };
}

type CronMatcher = (date: Date) => boolean;

function parseCronField(field: string, min: number, max: number, sundaySeven = false): Set<number> {
    const values = new Set<number>();
    const tokens = field.split(",");

    for (const token of tokens) {
        const [rangePart, stepPart] = token.split("/");
        const step = stepPart === undefined ? 1 : Number(stepPart);

        if (!Number.isInteger(step) || step <= 0 || rangePart === undefined) {
            throw new AppError("invalid", `Invalid cron field: ${field}`);
        }

        let start: number;
        let end: number;

        if (rangePart === "*") {
            start = min;
            end = max;
        } else if (rangePart.includes("-")) {
            const [a, b] = rangePart.split("-");
            start = Number(a);
            end = Number(b);
        } else {
            start = Number(rangePart);
            end = stepPart === undefined ? start : max;
        }

        if (
            !Number.isInteger(start) ||
            !Number.isInteger(end) ||
            start < min ||
            end > max ||
            start > end
        ) {
            throw new AppError("invalid", `Invalid cron field: ${field}`);
        }

        for (let value = start; value <= end; value += step) {
            values.add(sundaySeven && value === 7 ? 0 : value);
        }
    }

    if (values.size === 0) {
        throw new AppError("invalid", `Invalid cron field: ${field}`);
    }

    return values;
}

function cronMatcher(expression: string): { match: CronMatcher; stepMs: number } {
    const fields = expression.trim().split(/\s+/);

    if (fields.length !== 5 && fields.length !== 6) {
        throw new AppError("invalid", "Cron schedules need 5 or 6 fields");
    }

    const withSeconds = fields.length === 6;
    const offset = withSeconds ? 1 : 0;
    const seconds = withSeconds ? parseCronField(fields[0]!, 0, 59) : new Set([0]);
    const minutes = parseCronField(fields[offset]!, 0, 59);
    const hours = parseCronField(fields[offset + 1]!, 0, 23);
    const days = parseCronField(fields[offset + 2]!, 1, 31);
    const months = parseCronField(fields[offset + 3]!, 1, 12);
    const weekdays = parseCronField(fields[offset + 4]!, 0, 7, true);
    const anyDay = fields[offset + 2] === "*";
    const anyWeekday = fields[offset + 4] === "*";

    const match = (date: Date): boolean => {
        const dayMatches = days.has(date.getUTCDate());
        const weekdayMatches = weekdays.has(date.getUTCDay());

        return (
            seconds.has(date.getUTCSeconds()) &&
            minutes.has(date.getUTCMinutes()) &&
            hours.has(date.getUTCHours()) &&
            months.has(date.getUTCMonth() + 1) &&
            (anyDay || anyWeekday ? dayMatches && weekdayMatches : dayMatches || weekdayMatches)
        );
    };

    return { match, stepMs: withSeconds ? 1_000 : 60_000 };
}

function nextCronTime(expression: string, after: number): number {
    const { match, stepMs } = cronMatcher(expression);
    const start = Math.floor(after / stepMs) * stepMs + stepMs;
    const maxIterations = stepMs === 1_000 ? 7 * 24 * 60 * 60 : 370 * 24 * 60;

    for (let index = 0; index < maxIterations; index += 1) {
        const candidate = start + index * stepMs;

        if (match(new Date(candidate))) {
            return candidate;
        }
    }

    throw new AppError("invalid", "Cron schedule has no matching time in the search window");
}

export type ScheduleSpec =
    | { kind: "once"; at: number }
    | { kind: "interval"; everyMs: number }
    | { kind: "cron"; expression: string };

export function parseScheduleSpec(cronOrAt: string, now: number): ScheduleSpec {
    const text = cronOrAt.trim();

    if (text.length === 0) {
        throw new AppError("invalid", "A schedule time is required");
    }

    if (/^\d{10,17}$/.test(text)) {
        const numeric = Number(text);
        const at = text.length <= 10 ? numeric * 1_000 : numeric;

        if (!Number.isFinite(at)) {
            throw new AppError("invalid", "Invalid schedule timestamp");
        }

        return { kind: "once", at };
    }

    if (/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/.test(text)) {
        const at = Date.parse(text);

        if (!Number.isFinite(at)) {
            throw new AppError("invalid", `Invalid schedule time: ${text}`);
        }

        return { kind: "once", at };
    }

    if (text.toLowerCase().startsWith("in ")) {
        const duration = parseDuration(text.slice(3));

        if (duration === undefined) {
            throw new AppError("invalid", `Invalid schedule delay: ${text}`);
        }

        return { kind: "once", at: now + duration.ms };
    }

    if (text.toLowerCase().startsWith("every ")) {
        const duration = parseDuration(text.slice(6));

        if (duration === undefined) {
            throw new AppError("invalid", `Invalid schedule interval: ${text}`);
        }

        return { kind: "interval", everyMs: duration.ms };
    }

    const fields = text.split(/\s+/);

    if (fields.length === 5 || fields.length === 6) {
        // Validate fields eagerly so bad cron expressions fail at creation.
        cronMatcher(text);

        return { kind: "cron", expression: text };
    }

    throw new AppError("invalid", `Invalid schedule time: ${text}`);
}

export function nextScheduleTime(spec: ScheduleSpec, after: number): number | null {
    switch (spec.kind) {
        case "once":
            return spec.at;
        case "interval":
            return after + spec.everyMs;
        case "cron":
            return nextCronTime(spec.expression, after);
    }
}

/** Durable recurring/one-shot schedules delivering through InboxService. */
export class SchedulesService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #durable: DurableRunner;
    readonly #inbox: InboxService;
    readonly #queue: ScheduleQueue;
    readonly #compaction?: Pick<CompactionService, "run">;
    readonly #now: () => number;

    constructor(options: SchedulesServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#durable = options.durable;
        this.#inbox = options.inbox;
        this.#queue = options.queue;
        this.#compaction = options.compaction;
        this.#now = options.now ?? Date.now;

        this.#durable.registerTask<ScheduleTaskInput, unknown>({
            kind: SCHEDULE_TASK_KIND,
            phases: {
                run: async (ctx) => {
                    await this.#runSchedule(ctx);
                },
            },
            describe: (task) => {
                const row = this.#findRow(task.input.scheduleId);

                return {
                    label: "Scheduled prompt",
                    detail: row?.cron_or_at,
                    ...(row ? { sessionId: row.session_id } : {}),
                };
            },
        });
    }

    get taskKind(): string {
        return SCHEDULE_TASK_KIND;
    }

    create(input: CreateSchedule & { sessionId: string }): Schedule;
    create(sessionId: string, input: CreateSchedule): Schedule;
    create(
        first: (CreateSchedule & { sessionId: string }) | string,
        second?: CreateSchedule,
    ): Schedule {
        const raw =
            typeof first === "string"
                ? { ...(second ?? ({} as CreateSchedule)), sessionId: first }
                : first;
        const parsed = CreateScheduleSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid schedule request",
            );
        }

        const sessionId = raw.sessionId;
        const session = this.#sessions.get(sessionId);
        const now = this.#now();
        const spec = parseScheduleSpec(parsed.data.cronOrAt, now);
        const nextRunAt = nextScheduleTime(spec, now);
        const id = randomUUID();
        const paused = parsed.data.paused === true;

        this.#db
            .prepare(
                `INSERT INTO schedules
                    (id, session_id, user_id, cron_or_at, prompt, paused, next_run_at, task_id, skipped_count, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?)`,
            )
            .run(
                id,
                session.id,
                parsed.data.userId ?? "local",
                parsed.data.cronOrAt,
                parsed.data.prompt,
                paused ? 1 : 0,
                nextRunAt,
                now,
            );

        if (!paused) {
            this.#ensureTask(id);
        }

        return this.get(id);
    }

    schedule(sessionId: string, input: CreateSchedule): Schedule {
        return this.create(sessionId, input);
    }

    add(sessionId: string, input: CreateSchedule): Schedule {
        return this.create(sessionId, input);
    }

    list(sessionId?: string): Schedule[] {
        if (sessionId !== undefined) {
            this.#sessions.get(sessionId);
        }

        const rows = (sessionId === undefined
            ? this.#db.prepare("SELECT * FROM schedules ORDER BY created_at DESC, id DESC").all()
            : this.#db
                  .prepare(
                      "SELECT * FROM schedules WHERE session_id = ? ORDER BY created_at DESC, id DESC",
                  )
                  .all(sessionId)) as unknown as ScheduleRow[];

        return rows.map(rowToSchedule);
    }

    get(id: string): Schedule {
        return rowToSchedule(this.#getRow(id));
    }

    async update(id: string, patch: UpdateSchedule): Promise<Schedule> {
        const current = this.#getRow(id);
        const parsed = UpdateScheduleSchema.safeParse(patch);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid schedule update",
            );
        }

        const now = this.#now();
        const nextCron = parsed.data.cronOrAt ?? current.cron_or_at;
        const nextPrompt = parsed.data.prompt ?? current.prompt;
        const paused = parsed.data.paused ?? current.paused === 1;
        const reschedule = parsed.data.cronOrAt !== undefined;
        const nextRunAt = reschedule
            ? nextScheduleTime(parseScheduleSpec(nextCron, now), now)
            : current.next_run_at;

        this.#db
            .prepare(
                `UPDATE schedules
                 SET cron_or_at = ?, prompt = ?, paused = ?, next_run_at = ?
                 WHERE id = ?`,
            )
            .run(nextCron, nextPrompt, paused ? 1 : 0, nextRunAt, id);

        const refreshed = this.#getRow(id);

        if (paused) {
            await this.#abortTask(refreshed.task_id);
        } else if (
            reschedule ||
            refreshed.task_id === null ||
            this.#taskInactive(refreshed.task_id)
        ) {
            await this.#abortTask(refreshed.task_id);
            this.#ensureTask(id);
        } else {
            this.#ensureTask(id);
        }

        return this.get(id);
    }

    async pause(id: string, paused = true): Promise<Schedule> {
        return this.update(id, { paused });
    }

    async resume(id: string): Promise<Schedule> {
        return this.update(id, { paused: false });
    }

    async cancel(id: string): Promise<void> {
        const row = this.#getRow(id);

        if (row.task_id !== null) {
            await this.#abortTask(row.task_id);
        }

        this.#db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    }

    async remove(id: string): Promise<void> {
        await this.cancel(id);
    }

    #findRow(id: string): ScheduleRow | undefined {
        return this.#db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as
            ScheduleRow | undefined;
    }

    #getRow(id: string): ScheduleRow {
        const row = this.#findRow(id);

        if (row === undefined) {
            throw new AppError("not_found", `Schedule ${id} not found`);
        }

        return row;
    }

    #taskInactive(taskId: string): boolean {
        const task = this.#durable.getTask(taskId);

        if (task === null) {
            return true;
        }

        return task.status === "completed" || task.status === "failed" || task.status === "aborted";
    }

    async #abortTask(taskId: string | null): Promise<void> {
        if (taskId === null) {
            return;
        }

        const task = this.#durable.getTask(taskId);

        if (
            task !== null &&
            task.status !== "completed" &&
            task.status !== "failed" &&
            task.status !== "aborted"
        ) {
            await this.#durable.abort(taskId);
        }
    }

    #ensureTask(id: string): string {
        const row = this.#getRow(id);

        if (row.task_id !== null) {
            const existing = this.#durable.getTask(row.task_id);

            if (
                existing !== null &&
                existing.status !== "completed" &&
                existing.status !== "failed" &&
                existing.status !== "aborted"
            ) {
                return row.task_id;
            }
        }

        const taskId = `schedule-task:${id}:${randomUUID()}`;

        this.#db.prepare("UPDATE schedules SET task_id = ? WHERE id = ?").run(taskId, id);
        this.#durable.createTask<ScheduleTaskInput>(
            SCHEDULE_TASK_KIND,
            { scheduleId: id },
            { id: taskId },
        );

        return taskId;
    }

    async #runSchedule(ctx: TaskContext<ScheduleTaskInput>): Promise<void> {
        const row = this.#findRow(ctx.input.scheduleId);

        if (row === undefined) {
            ctx.complete({ status: "missing" });
            return;
        }

        if (row.paused === 1 || row.next_run_at === null) {
            ctx.complete({ status: row.paused === 1 ? "paused" : "done" });
            return;
        }

        const now = this.#now();

        if (row.next_run_at > now) {
            ctx.sleepUntil(row.next_run_at, "run");
            return;
        }

        const dueAt = row.next_run_at;
        const spec = parseScheduleSpec(row.cron_or_at, row.created_at);
        const queued = this.#queue.list(row.session_id).length > 0;

        if (queued) {
            this.#db
                .prepare("UPDATE schedules SET skipped_count = skipped_count + 1 WHERE id = ?")
                .run(row.id);
            this.#advanceAfterFire(row.id, spec, dueAt);
            this.#continueOrComplete(ctx, row.id);
            return;
        }

        if (this.#compaction !== undefined) {
            try {
                await this.#compaction.run(row.session_id, { mode: "pre_schedule" });
            } catch {
                // No new transcript or an unavailable summarizer must not block the trigger.
            }
        }

        const result = await this.#inbox.deliver(row.session_id, {
            trust: "internal",
            idempotencyKey: `schedule:${row.id}:${dueAt}`,
            content: row.prompt,
            mode: "followUp",
        });

        if (result.status === "held" || result.status === "rate_limited") {
            ctx.sleepUntil(this.#now() + 1_000, "run");
            return;
        }

        this.#advanceAfterFire(row.id, spec, dueAt);
        this.#continueOrComplete(ctx, row.id);
    }

    #advanceAfterFire(id: string, spec: ScheduleSpec, dueAt: number): void {
        if (spec.kind === "once") {
            this.#db.prepare("UPDATE schedules SET next_run_at = NULL WHERE id = ?").run(id);
            return;
        }

        const next = nextScheduleTime(spec, Math.max(this.#now(), dueAt));

        this.#db.prepare("UPDATE schedules SET next_run_at = ? WHERE id = ?").run(next, id);
    }

    #continueOrComplete(ctx: TaskContext<ScheduleTaskInput>, id: string): void {
        const row = this.#findRow(id);

        if (row !== undefined && row.paused === 0 && row.next_run_at !== null) {
            ctx.sleepUntil(row.next_run_at, "run");
            return;
        }

        ctx.complete({ status: "completed" });
    }
}
