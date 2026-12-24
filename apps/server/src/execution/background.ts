import { randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import type { Context } from "@earendil-works/chord/context";
import { defineTask, type Task, type TaskRuntime } from "@earendil-works/pi-durable";
import { mkdir, open, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    StartBackgroundJobSchema,
    type BackgroundJob,
    type BackgroundJobStatus,
    type BackgroundOutput,
    type ServerEvent,
    type StartBackgroundJob,
} from "@pi-pocket/shared";
import type { TaskService } from "../tasks/service.ts";
import type { WsHub } from "../http/ws.ts";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";
import {
    decodeUtf8Tail,
    startProcess,
    type ManagedProcess,
    type RunProcessResult,
} from "./run-process.ts";

const REPORT_TASK_KIND = "execution.background-report";
const WATCH_TASK_KIND = "execution.background-watch";
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 3_000;
const DEFAULT_WATCH_INTERVAL_MS = 5_000;
const REPORT_TAIL_CHARS = 4_000;

interface BackgroundJobRow {
    id: string;
    session_id: string;
    task_id: string | null;
    command: string;
    cwd: string;
    status: string;
    exit_code: number | null;
    log_path: string;
    started_at: number;
    ended_at: number | null;
}

interface ReportTaskInput {
    readonly jobId: string;
}

interface WatchTaskInput {
    readonly intervalMs: number;
}

interface RunningEntry {
    readonly handle: ManagedProcess;
    readonly log: WriteStream;
    readonly done: Promise<void>;
}

export interface BackgroundServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly inbox: InboxService;
    readonly tasks: TaskService;
    readonly logsDir: string;
    readonly ws?: WsHub;
    readonly maxBytes?: number;
    readonly killGraceMs?: number;
    readonly watchIntervalMs?: number;
    readonly outputTailBytes?: number;
    readonly now?: () => number;
}

function rowToJob(row: BackgroundJobRow): BackgroundJob {
    return {
        id: row.id,
        sessionId: row.session_id,
        taskId: row.task_id,
        command: row.command,
        cwd: row.cwd,
        status: row.status as BackgroundJobStatus,
        exitCode: row.exit_code,
        logPath: row.log_path,
        startedAt: row.started_at,
        endedAt: row.ended_at,
    };
}

async function closeLog(stream: WriteStream): Promise<void> {
    if (stream.destroyed || stream.writableEnded) {
        return;
    }

    await new Promise<void>((resolveClose) => {
        stream.once("error", () => resolveClose());
        stream.end(() => resolveClose());
    });
}

/** Bounded background shell runner with SQLite job records, live WS output, and durable watchdog/report tasks. */
export class BackgroundService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #inbox: InboxService;
    readonly #tasks: TaskService;
    readonly #logsDir: string;
    readonly #ws: WsHub | undefined;
    readonly #maxBytes: number;
    readonly #killGraceMs: number;
    readonly #watchIntervalMs: number;
    readonly #outputTailBytes: number;
    readonly #now: () => number;
    readonly #running = new Map<string, RunningEntry>();
    readonly #reportDefinition: Task<ReportTaskInput, { phase: "deliver" }, unknown, object>;
    readonly #watchDefinition: Task<WatchTaskInput, { phase: "scan" }, unknown, object>;
    readonly #reportJobs = new Set<string>();
    #watchTaskId = "0";
    #shuttingDown = false;

    constructor(options: BackgroundServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#inbox = options.inbox;
        this.#tasks = options.tasks;
        this.#logsDir = resolve(options.logsDir);
        this.#ws = options.ws;
        this.#maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_BYTES);
        this.#killGraceMs = Math.max(0, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
        this.#watchIntervalMs = Math.max(1, options.watchIntervalMs ?? DEFAULT_WATCH_INTERVAL_MS);
        this.#outputTailBytes = Math.max(1, options.outputTailBytes ?? this.#maxBytes);
        this.#now = options.now ?? Date.now;

        this.#reportDefinition = defineTask<ReportTaskInput, { phase: "deliver" }, unknown, object>(
            {
                name: REPORT_TASK_KIND,
                version: 1,
                initial: () => ({ phase: "deliver" }),
                phases: {
                    deliver: async (task, runtime, context) =>
                        this.#deliverReport(task.input.jobId, runtime, context),
                },
                abort: async (_task, runtime, context) => {
                    await runtime.commit(
                        () => ({ status: "terminal", outcome: { status: "aborted" } }),
                        context,
                    );
                },
            },
        );
        this.#tasks.registerTask(this.#reportDefinition, ({ input }) => {
            const row = this.#findRow(input.jobId);

            return {
                label: "Background report",
                detail: input.jobId,
                ...(row ? { sessionId: row.session_id } : {}),
            };
        });

        this.#watchDefinition = defineTask<WatchTaskInput, { phase: "scan" }, unknown, object>({
            name: WATCH_TASK_KIND,
            version: 1,
            initial: () => ({ phase: "scan" }),
            phases: {
                scan: async (_task, runtime, context) => {
                    await this.watch();
                    await runtime.commit(
                        () => ({
                            status: "sleeping",
                            until: this.#now() + this.#watchIntervalMs,
                            checkpoint: { phase: "scan" },
                        }),
                        context,
                    );
                },
            },
            abort: async (_task, runtime, context) => {
                await runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "aborted" } }),
                    context,
                );
            },
        });
        this.#tasks.registerTask(this.#watchDefinition, ({ input }) => ({
            label: "Background watchdog",
            detail: `every ${Math.round(input.intervalMs / 1000)}s`,
        }));
    }

    async init(): Promise<void> {
        const existing = await this.#tasks.findActive(WATCH_TASK_KIND);

        if (existing !== undefined) {
            this.#watchTaskId = String(existing.record.id);

            return;
        }

        const taskId = await this.#tasks.createTask(this.#watchDefinition, {
            intervalMs: this.#watchIntervalMs,
        });

        this.#watchTaskId = String(taskId);
    }

    get logsDir(): string {
        return this.#logsDir;
    }

    get watchTaskId(): string {
        return this.#watchTaskId;
    }

    async start(sessionId: string, input: StartBackgroundJob): Promise<BackgroundJob> {
        const parsed = StartBackgroundJobSchema.safeParse(input);

        if (!parsed.success) {
            const message = parsed.error.issues.map((issue) => issue.message).join("; ");

            throw new AppError("invalid", message || "Invalid background job request");
        }

        const session = this.#sessions.get(sessionId);
        const cwd =
            parsed.data.cwd === undefined
                ? resolve(session.cwd)
                : isAbsolute(parsed.data.cwd)
                  ? resolve(parsed.data.cwd)
                  : resolve(session.cwd, parsed.data.cwd);

        let cwdStat;

        try {
            cwdStat = await stat(cwd);
        } catch {
            throw new AppError("not_found", `Working directory not found: ${cwd}`);
        }

        if (!cwdStat.isDirectory()) {
            throw new AppError("invalid", `Working directory is not a directory: ${cwd}`);
        }

        await mkdir(this.#logsDir, { recursive: true });

        const id = randomUUID();
        const logPath = join(this.#logsDir, `${id}.log`);
        const startedAt = this.#now();

        this.#db
            .prepare(
                `INSERT INTO background_jobs
                    (id, session_id, task_id, command, cwd, status, exit_code, log_path, started_at, ended_at)
                 VALUES (?, ?, ?, ?, ?, 'running', NULL, ?, ?, NULL)`,
            )
            .run(id, sessionId, null, parsed.data.command, cwd, logPath, startedAt);

        const job = this.#get(sessionId, id);
        const log = createWriteStream(logPath, { flags: "a" });
        let logClosed = false;

        log.on("error", () => {
            // Do not crash the server if the log filesystem becomes unavailable.
        });

        const writeChunk = (chunk: Buffer): void => {
            if (logClosed || log.destroyed) {
                return;
            }

            try {
                log.write(chunk);
            } catch {
                // Logging is best-effort.
            }
        };

        const handle = startProcess(parsed.data.command, [], {
            cwd,
            shell: true,
            maxBytes: this.#maxBytes,
            killGraceMs: this.#killGraceMs,
            onOutput: (_stream, chunk) => {
                writeChunk(chunk);
                this.#broadcast({
                    type: "background.output",
                    sessionId,
                    jobId: id,
                    chunk: chunk.toString("utf8"),
                });
            },
        });

        const done = handle.done
            .then(async (result: RunProcessResult) => {
                await closeLog(log);
                logClosed = true;
                this.#running.delete(id);

                const status: BackgroundJobStatus = result.aborted
                    ? "stopped"
                    : result.timedOut
                      ? "timed_out"
                      : result.code === 0
                        ? "completed"
                        : "failed";

                this.#finish(id, status, result.code ?? null);

                if (!this.#shuttingDown) {
                    await this.#enqueueReport(id);
                }
            })
            .catch(async () => {
                await closeLog(log);
                logClosed = true;
                this.#running.delete(id);
                this.#finish(id, "failed", null);

                if (!this.#shuttingDown) {
                    await this.#enqueueReport(id);
                }
            });

        this.#running.set(id, { handle, log, done });
        this.#broadcast({ type: "background.updated", job });

        return job;
    }

    list(sessionId: string): BackgroundJob[] {
        this.#sessions.get(sessionId);
        const rows = this.#db
            .prepare(
                "SELECT * FROM background_jobs WHERE session_id = ? ORDER BY started_at DESC, id DESC",
            )
            .all(sessionId) as unknown as BackgroundJobRow[];

        return rows.map(rowToJob);
    }

    get(sessionId: string, jobId: string): BackgroundJob {
        this.#sessions.get(sessionId);

        return this.#get(sessionId, jobId);
    }

    async output(
        sessionId: string,
        jobId: string,
        options: { tailBytes?: number } = {},
    ): Promise<BackgroundOutput> {
        const job = this.get(sessionId, jobId);
        const tailBytes = Math.min(
            this.#maxBytes,
            Math.max(1, options.tailBytes ?? this.#outputTailBytes),
        );
        const { text, clipped } = await this.#readTail(job.logPath, tailBytes);

        return { job, output: text, clipped };
    }

    async stop(sessionId: string, jobId: string): Promise<BackgroundJob> {
        const job = this.get(sessionId, jobId);

        if (job.status !== "running") {
            return job;
        }

        const entry = this.#running.get(jobId);

        if (entry === undefined) {
            this.#finish(jobId, "stopped", null);

            if (!this.#shuttingDown) {
                await this.#enqueueReport(jobId);
            }

            return this.#get(sessionId, jobId);
        }

        entry.handle.stop(false);
        await entry.done;

        return this.#get(sessionId, jobId);
    }

    async watch(): Promise<number> {
        const rows = this.#db
            .prepare("SELECT * FROM background_jobs WHERE status = 'running'")
            .all() as unknown as BackgroundJobRow[];
        let recovered = 0;

        for (const row of rows) {
            if (this.#running.has(row.id)) {
                continue;
            }

            this.#finish(row.id, "failed", null);
            recovered += 1;

            if (!this.#shuttingDown) {
                await this.#enqueueReport(row.id);
            }
        }

        return recovered;
    }

    async shutdown(): Promise<void> {
        this.#shuttingDown = true;
        const entries = [...this.#running.values()];

        for (const entry of entries) {
            entry.handle.stop(true);
        }

        await Promise.allSettled(entries.map((entry) => entry.done));
        this.#running.clear();
    }

    #findRow(jobId: string): BackgroundJobRow | undefined {
        return this.#db.prepare("SELECT * FROM background_jobs WHERE id = ?").get(jobId) as
            BackgroundJobRow | undefined;
    }

    #get(sessionId: string, jobId: string): BackgroundJob {
        const row = this.#db
            .prepare("SELECT * FROM background_jobs WHERE id = ? AND session_id = ?")
            .get(jobId, sessionId) as BackgroundJobRow | undefined;

        if (!row) {
            throw new AppError("not_found", `Background job ${jobId} not found`);
        }

        return rowToJob(row);
    }

    #finish(jobId: string, status: BackgroundJobStatus, exitCode: number | null): void {
        this.#db
            .prepare(
                `UPDATE background_jobs
                 SET status = ?, exit_code = ?, ended_at = ?
                 WHERE id = ? AND status = 'running'`,
            )
            .run(status, exitCode, this.#now(), jobId);

        const row = this.#findRow(jobId);

        if (row) {
            this.#broadcast({ type: "background.updated", job: rowToJob(row) });
        }
    }

    async #enqueueReport(jobId: string): Promise<void> {
        if (this.#shuttingDown || this.#reportJobs.has(jobId)) {
            return;
        }

        const row = this.#findRow(jobId);

        if (row === undefined) {
            return;
        }

        if (row.task_id !== null && (await this.#tasks.getTask(row.task_id)) !== undefined) {
            return;
        }

        this.#reportJobs.add(jobId);

        try {
            const taskId = await this.#tasks.createTask(this.#reportDefinition, { jobId });

            this.#db
                .prepare("UPDATE background_jobs SET task_id = ? WHERE id = ?")
                .run(String(taskId), jobId);
        } catch {
            // A watchdog replay may race with report task creation.
        } finally {
            this.#reportJobs.delete(jobId);
        }
    }

    async #deliverReport(
        jobId: string,
        runtime: TaskRuntime<ReportTaskInput, { phase: "deliver" }, unknown, object>,
        context: Context,
    ): Promise<void> {
        const row = this.#findRow(jobId);

        if (!row) {
            await runtime.commit(
                () => ({
                    status: "terminal",
                    outcome: { status: "completed", result: { status: "missing" } },
                }),
                context,
            );

            return;
        }

        const job = rowToJob(row);
        const tailLimit = Math.min(this.#outputTailBytes, REPORT_TAIL_CHARS);
        const { text, clipped } = await this.#readTail(job.logPath, tailLimit);
        const lines = [
            `Background job ${job.id} ${job.status} (exit ${job.exitCode ?? "none"}).`,
            `Command: ${job.command}`,
            `CWD: ${job.cwd}`,
            "",
            text.length > 0 ? text : "(no output)",
        ];

        if (clipped) {
            lines.push("", "(output tail clipped)");
        }

        const result = await this.#inbox.deliver(job.sessionId, {
            trust: "internal",
            idempotencyKey: `background-output:${job.id}`,
            content: lines.join("\n"),
            tag: "background-output",
            attrs: { "job-id": job.id, status: job.status },
            mode: "followUp",
        });

        if (result.status === "held") {
            await runtime.commit(
                () => ({
                    status: "sleeping",
                    until: Date.now() + 1000,
                    checkpoint: { phase: "deliver" },
                }),
                context,
            );

            return;
        }

        await runtime.commit(
            () => ({
                status: "terminal",
                outcome: { status: "completed", result: { status: result.status } },
            }),
            context,
        );
    }

    async #readTail(
        logPath: string,
        maxBytes: number,
    ): Promise<{ text: string; clipped: boolean }> {
        let info;

        try {
            info = await stat(logPath);
        } catch {
            return { text: "", clipped: false };
        }

        if (info.size <= maxBytes) {
            const buffer = await readFile(logPath);

            return { text: buffer.toString("utf8"), clipped: false };
        }

        const handle = await open(logPath, "r");

        try {
            const buffer = Buffer.alloc(maxBytes);
            const start = info.size - maxBytes;
            const { bytesRead } = await handle.read(buffer, 0, maxBytes, start);

            return {
                text: decodeUtf8Tail(buffer.subarray(0, bytesRead)),
                clipped: true,
            };
        } finally {
            await handle.close();
        }
    }

    #broadcast(
        event:
            | { type: "background.updated"; job: BackgroundJob }
            | {
                  type: "background.output";
                  sessionId: string;
                  jobId: string;
                  chunk: string;
              },
    ): void {
        if (this.#ws === undefined) {
            return;
        }

        this.#ws.broadcast({
            seq: this.#ws.latestSeq(),
            ...event,
        } as ServerEvent);
    }
}
