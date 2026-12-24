import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Provider } from "@earendil-works/pi-ai";
import { AppError, type ServerEvent } from "@pi-pocket/shared";
import { AttachmentService } from "./agent/attachments.ts";
import { OwnerAccessService } from "./auth/owner.ts";
import { MemoryService } from "./features/memory.ts";
import { PipService } from "./features/pip.ts";
import { ArtifactsService } from "./artifacts/index.ts";
import { BrowserService, type BrowserCdp, type BrowserCdpFactory } from "./browser/index.ts";
import { SchedulesService } from "./automation/schedules.ts";
import { WebhooksService } from "./automation/hooks.ts";
import { WatchService } from "./automation/watches.ts";
import type { Gh } from "./automation/github.ts";
import { MessageStore } from "./agent/messages.ts";
import { TurnQueue } from "./agent/queue.ts";
import { PiBridge } from "./agent/pi-bridge.ts";
import { PiRuntime } from "./agent/pi-runtime.ts";
import { CompactionService } from "./context/compaction.ts";
import { RecallService } from "./context/recall.ts";
import { openDatabase, type PocketDatabase } from "./db/index.ts";
import { TaskService } from "./tasks/service.ts";
import { ApprovalService } from "./execution/approvals.ts";
import { BackgroundService } from "./execution/background.ts";
import { handleError } from "./http/errors.ts";
import { csrfProtection } from "./http/middleware.ts";
import { createApiRoutes } from "./http/routes.ts";
import { WsHub, type WsHubOptions } from "./http/ws.ts";
import { LimitGate } from "./models/limit-gate.ts";
import { ProvidersService } from "./models/providers.ts";
import { StallWatchService, type StallWatchOptions } from "./orchestration/stall-watch.ts";
import { SubagentsService } from "./orchestration/subagents.ts";
import { IdempotencyStore } from "./services/idempotency.ts";
import { InboxService } from "./services/inbox.ts";
import { SlidingWindowLimiter } from "./services/rate-limit.ts";
import { SessionsService } from "./services/sessions.ts";
import {
    RuntimeManager,
    createDefaultRuntimeAdapters,
    type RuntimeAdapter,
} from "./runtime/index.ts";
import { SettingsService } from "./services/settings.ts";
import { SurfacesService } from "./surfaces/index.ts";
import { WorkspaceFilesService } from "./workspace/files.ts";
import { WorkspaceGitService } from "./workspace/git.ts";
import { WorktreesService } from "./workspace/worktrees.ts";

const CONTENT_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".wasm": "application/wasm",
    ".webmanifest": "application/manifest+json",
};

export interface PocketServerOptions {
    dbPath: string;
    staticDir?: string;
    version?: string;
    ws?: WsHubOptions;
    onRestart?: () => void | Promise<void>;
    uploadsDir?: string;
    nativeProviders?: readonly Provider[];
    now?: () => number;
    externalRateLimitPerHour?: number;
    maxExternalPayloadBytes?: number;
    compaction?: {
        maxSourceChars?: number;
        maxFencedBlockChars?: number;
        maxAttempts?: number;
        retryBaseDelayMs?: number;
        maxOutputTokens?: number;
    };
    recall?: {
        defaultBudgetChars?: number;
    };
    stall?: StallWatchOptions;
    worktreesDir?: string;
    worktreeCleanupIntervalMs?: number;
    background?: {
        logsDir?: string;
        maxBytes?: number;
        killGraceMs?: number;
        watchIntervalMs?: number;
        outputTailBytes?: number;
    };
    gh?: Gh;
    automation?: {
        gh?: Gh;
        watchPollIntervalMs?: number;
        pollIntervalMs?: number;
        webhookMaxBodyBytes?: number;
    };
    browser?: {
        cdp?: BrowserCdp | BrowserCdpFactory;
        cdpFactory?: BrowserCdpFactory;
        findExecutable?: () => string | undefined;
        profileRoot?: string;
        frameIntervalMs?: number;
        trustedUrls?: boolean;
    };
    artifacts?: {
        stateRateLimit?: number;
        stateWindowMs?: number;
    };
    surfaces?: {
        actionRateLimit?: number;
        actionWindowMs?: number;
    };
    runtime?: {
        installDir?: string;
        idleTimeoutMs?: number;
        fetchImpl?: typeof fetch;
        adapters?: readonly RuntimeAdapter[];
        afterSwap?: (target: string) => void;
        verifyStaging?: (staging: string) => void;
    };
}

export interface PocketServer {
    readonly app: Hono;
    readonly db: PocketDatabase;
    readonly ws: WsHub;
    readonly settings: SettingsService;
    readonly sessions: SessionsService;
    readonly messages: MessageStore;
    readonly attachments: AttachmentService;
    readonly tasks: TaskService;
    readonly agent: TurnQueue;
    readonly inbox: InboxService;
    readonly recall: RecallService;
    readonly compaction: CompactionService;
    readonly subagents: SubagentsService;
    readonly stallWatch: StallWatchService;
    readonly workspaceFiles: WorkspaceFilesService;
    readonly workspaceGit: WorkspaceGitService;
    readonly worktrees: WorktreesService;
    readonly approvals: ApprovalService;
    readonly background: BackgroundService;
    readonly schedules: SchedulesService;
    readonly webhooks: WebhooksService;
    readonly watches: WatchService;
    readonly artifacts: ArtifactsService;
    readonly surfaces: SurfacesService;
    readonly browser: BrowserService;
    readonly runtime: RuntimeManager;
    readonly memory: MemoryService;
    readonly pip: PipService;
    readonly owner: OwnerAccessService;
    readonly providers: ProvidersService;
    readonly limits: LimitGate;
    listen(port: number, host?: string): Promise<{ port: number; host: string; url: string }>;
    close(): Promise<void>;
}

export async function createPocketServer(options: PocketServerOptions): Promise<PocketServer> {
    const version = options.version ?? "0.1.0";
    const db = openDatabase(options.dbPath);
    const ws = new WsHub(db.sqlite, options.ws);
    const limits = new LimitGate(db.sqlite, {
        now: options.now,
        waitHours: () => settings.get().limitWaitHours,
    });
    const settings = new SettingsService(db.sqlite, (next) => {
        if (next.limitWaitHours === 0) {
            limits.releaseAll();
        }

        ws.emit("settings.updated", { settings: next });
    });
    const providers = new ProvidersService({
        db: db.sqlite,
        nativeProviders: options.nativeProviders,
        now: options.now,
        limits,
    });
    const sessions = new SessionsService(db.sqlite, (type, payload) => {
        ws.emit(type, payload);
    });
    const ownsUploadsDir = options.uploadsDir === undefined && options.dbPath === ":memory:";
    const uploadsDir = resolve(
        options.uploadsDir ??
            (options.dbPath === ":memory:"
                ? mkdtempSync(join(tmpdir(), "pi-pocket-uploads-"))
                : join(dirname(resolve(options.dbPath)), "uploads")),
    );
    const messages = new MessageStore(db.sqlite, sessions, (type, payload) => {
        ws.emit(type, payload);
    });
    const attachments = new AttachmentService(db.sqlite, uploadsDir);
    const owner = new OwnerAccessService(db.sqlite);
    const idempotency = new IdempotencyStore(db.sqlite);
    const memory = new MemoryService({ db: db.sqlite, sessions, now: options.now });
    const recall = new RecallService({
        db: db.sqlite,
        defaultBudgetChars: options.recall?.defaultBudgetChars,
    });
    const modelRuntime = await providers.runtime();
    const piRuntime = await PiRuntime.open({
        db: db.sqlite,
        modelRuntime,
        sessions,
        settings,
        memory,
        recall,
        limits,
        providers,
        now: options.now,
    });
    const tasks = new TaskService({
        runtime: piRuntime,
        onChange(taskList) {
            ws.broadcast({
                seq: ws.latestSeq(),
                type: "running.updated",
                tasks: taskList,
            } as ServerEvent);
        },
    });

    await tasks.init();

    const bridge = new PiBridge({
        db: db.sqlite,
        runtime: piRuntime,
        messages,
        sessions,
        ws,
    });

    messages.attach(piRuntime, bridge);
    const agent = new TurnQueue({
        ws,
        sessions,
        attachments,
        runtime: piRuntime,
        bridge,
    });
    const rateLimiter = new SlidingWindowLimiter(db.sqlite, { now: options.now });
    const inbox = new InboxService({
        sessions,
        agent,
        idempotency,
        limiter: rateLimiter,
        externalRateLimitPerHour: options.externalRateLimitPerHour,
        maxExternalPayloadBytes: options.maxExternalPayloadBytes,
    });
    const compaction = new CompactionService({
        db: db.sqlite,
        runtime: piRuntime,
        bridge,
        tasks,
        sessions,
        messages,
        settings,
        providers,
        now: options.now,
        ...options.compaction,
    });
    const subagents = new SubagentsService({
        db: db.sqlite,
        tasks,
        sessions,
        messages,
        inbox,
        agent,
        bridge,
        settings,
    });
    const stallWatch = new StallWatchService(
        { tasks, runtime: piRuntime, bridge, sessions, inbox },
        options.stall,
    );
    const ownsWorktreesDir = options.worktreesDir === undefined && options.dbPath === ":memory:";
    const worktreesDir = resolve(
        options.worktreesDir ??
            (options.dbPath === ":memory:"
                ? mkdtempSync(join(tmpdir(), "pi-pocket-worktrees-"))
                : join(dirname(resolve(options.dbPath)), "worktrees")),
    );
    const workspaceFiles = new WorkspaceFilesService({
        db: db.sqlite,
        sessions,
        now: options.now,
    });
    const workspaceGit = new WorkspaceGitService();
    const worktrees = new WorktreesService({
        db: db.sqlite,
        tasks,
        sessions,
        worktreesDir,
        cleanupIntervalMs: options.worktreeCleanupIntervalMs,
        now: options.now,
    });
    const approvals = new ApprovalService({ db: db.sqlite, ws, now: options.now });
    const ownsBackgroundLogs =
        options.background?.logsDir === undefined && options.dbPath === ":memory:";
    const backgroundLogsDir = resolve(
        options.background?.logsDir ??
            (options.dbPath === ":memory:"
                ? mkdtempSync(join(tmpdir(), "pi-pocket-background-"))
                : join(dirname(resolve(options.dbPath)), "background")),
    );
    const background = new BackgroundService({
        db: db.sqlite,
        sessions,
        inbox,
        tasks,
        logsDir: backgroundLogsDir,
        ws,
        maxBytes: options.background?.maxBytes,
        killGraceMs: options.background?.killGraceMs,
        watchIntervalMs: options.background?.watchIntervalMs,
        outputTailBytes: options.background?.outputTailBytes,
        now: options.now,
    });
    const schedules = new SchedulesService({
        db: db.sqlite,
        sessions,
        tasks,
        inbox,
        queue: agent,
        compaction,
        now: options.now,
    });
    const webhooks = new WebhooksService({
        db: db.sqlite,
        sessions,
        inbox,
        now: options.now,
        maxBodyBytes: options.automation?.webhookMaxBodyBytes,
    });
    const watches = new WatchService({
        db: db.sqlite,
        sessions,
        inbox,
        tasks,
        gh: options.automation?.gh ?? options.gh,
        now: options.now,
        pollIntervalMs:
            options.automation?.watchPollIntervalMs ?? options.automation?.pollIntervalMs,
    });
    const artifacts = new ArtifactsService({
        db: db.sqlite,
        sessions,
        limiter: rateLimiter,
        now: options.now,
        stateRateLimit: options.artifacts?.stateRateLimit,
        stateWindowMs: options.artifacts?.stateWindowMs,
    });
    const surfaces = new SurfacesService({
        db: db.sqlite,
        sessions,
        limiter: rateLimiter,
        ws,
        now: options.now,
        actionRateLimit: options.surfaces?.actionRateLimit,
        actionWindowMs: options.surfaces?.actionWindowMs,
    });
    const browser = new BrowserService({
        sessions,
        ws,
        cdp: options.browser?.cdp,
        cdpFactory: options.browser?.cdpFactory,
        findExecutable: options.browser?.findExecutable,
        profileRoot: options.browser?.profileRoot,
        frameIntervalMs: options.browser?.frameIntervalMs,
        trustedUrls: options.browser?.trustedUrls,
        now: options.now,
    });
    const ownsRuntimeDir =
        options.runtime?.installDir === undefined && options.dbPath === ":memory:";
    const runtimeInstallDir = resolve(
        options.runtime?.installDir ??
            (options.dbPath === ":memory:"
                ? mkdtempSync(join(tmpdir(), "pi-pocket-runtimes-"))
                : join(dirname(resolve(options.dbPath)), "runtimes")),
    );
    const runtime = new RuntimeManager({
        db: db.sqlite,
        installDir: runtimeInstallDir,
        ws,
        now: options.now,
        fetchImpl: options.runtime?.fetchImpl,
        idleTimeoutMs: options.runtime?.idleTimeoutMs,
        adapters: options.runtime?.adapters ?? createDefaultRuntimeAdapters(),
        afterSwap: options.runtime?.afterSwap,
        verifyStaging: options.runtime?.verifyStaging,
    });
    const pip = new PipService({
        sessions,
        inbox,
        compaction,
        schedules,
        watches,
        now: options.now,
    });

    await Promise.all([stallWatch.init(), worktrees.init(), background.init()]);
    tasks.start();
    for (let attempt = 0; attempt < 50; attempt += 1) {
        const active = await tasks.listActive();

        if (!active.some((task) => task.status === "queued" || task.status === "running")) {
            break;
        }

        await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }

    const app = new Hono();

    app.onError(handleError);
    app.use("/api/*", csrfProtection);
    app.route(
        "/api",
        createApiRoutes({
            version,
            settings,
            sessions,
            ws,
            messages,
            agent,
            attachments,
            tasks,
            subagents,
            workspaceFiles,
            workspaceGit,
            worktrees,
            approvals,
            background,
            schedules,
            webhooks,
            watches,
            artifacts,
            surfaces,
            browser,
            runtime,
            memory,
            pip,
            owner,
            requestRestart: options.onRestart,
            providers,
            limits,
        }),
    );
    app.post("/hooks/:id/:token", async (c) => {
        const id = c.req.param("id");
        const token = c.req.param("token");
        const result = await webhooks.handleRequest(id, token, c.req.raw);

        return c.json(result, result.status === "rate_limited" ? 429 : 200);
    });
    app.all("/api/*", () => {
        throw new AppError("not_found", "API route not found");
    });

    app.get("/login", (c) => {
        const token = c.req.query("token");

        if (token === undefined || token.length === 0) {
            return new Response(null, { status: 302, headers: { location: "/" } });
        }

        if (!owner.exchange(token)) {
            throw new AppError("unauthorized", "Sign-in link is invalid or already used");
        }

        return new Response(null, {
            status: 302,
            headers: {
                location: "/",
                "set-cookie": "pocket_owner=1; Path=/; HttpOnly; SameSite=Lax",
            },
        });
    });

    if (options.staticDir !== undefined) {
        const root = resolve(options.staticDir);
        const indexFile = join(root, "index.html");

        app.get("*", (c) => {
            const reqPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
            const candidate = resolve(root, reqPath);
            const safe = candidate === root || candidate.startsWith(`${root}/`);
            const exists = safe && existsSync(candidate) && statSync(candidate).isFile();
            const file = exists ? candidate : indexFile;

            if (!existsSync(file)) {
                throw new AppError("not_found", "Static asset not found");
            }

            const mime = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
            const servedIndex = file === indexFile || !exists;
            const cacheControl = servedIndex
                ? "no-store"
                : reqPath.startsWith("assets/")
                  ? "public, max-age=31536000, immutable"
                  : "no-cache";

            return new Response(readFileSync(file), {
                status: 200,
                headers: {
                    "content-type": mime,
                    "cache-control": cacheControl,
                    "x-content-type-options": "nosniff",
                },
            });
        });
    }

    let httpServer: ReturnType<typeof serve> | null = null;

    return {
        app,
        db,
        ws,
        settings,
        sessions,
        messages,
        attachments,
        tasks,
        agent,
        inbox,
        recall,
        compaction,
        subagents,
        stallWatch,
        workspaceFiles,
        workspaceGit,
        worktrees,
        approvals,
        background,
        schedules,
        webhooks,
        watches,
        artifacts,
        surfaces,
        browser,
        runtime,
        memory,
        pip,
        owner,
        providers,
        limits,
        listen(port, host = "127.0.0.1") {
            return new Promise((resolveListen, rejectListen) => {
                httpServer = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
                    const addr = info as AddressInfo;

                    resolveListen({
                        port: addr.port,
                        host: addr.address,
                        url: `http://${addr.address}:${addr.port}`,
                    });
                });
                httpServer.once("error", rejectListen);
                ws.attach(httpServer);
            });
        },
        async close() {
            await runtime.shutdown();
            await browser.closeAll();
            await background.shutdown();
            await tasks.stop();
            await piRuntime.close();
            ws.close();

            if (httpServer !== null) {
                const closing = httpServer;

                httpServer = null;
                await new Promise<void>((resolveClose) => {
                    closing.close(() => resolveClose());
                });
            }

            db.close();

            if (ownsUploadsDir) {
                rmSync(uploadsDir, { recursive: true, force: true });
            }

            if (ownsWorktreesDir) {
                rmSync(worktreesDir, { recursive: true, force: true });
            }

            if (ownsBackgroundLogs) {
                rmSync(backgroundLogsDir, { recursive: true, force: true });
            }

            if (ownsRuntimeDir) {
                rmSync(runtimeInstallDir, { recursive: true, force: true });
            }
        },
    };
}
