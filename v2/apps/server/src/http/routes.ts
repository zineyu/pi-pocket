import { Readable } from "node:stream";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import type { z } from "zod";
import {
    AppError,
    AuthFlowActionBodySchema,
    CreateCustomProviderSchema,
    CreateScheduleSchema,
    CreateSessionSchema,
    CreateWatchSchema,
    CreateWebhookSchema,
    DecideApprovalSchema,
    ForkSessionSchema,
    FsPostSchema,
    InterruptPromptSchema,
    PatchSessionSchema,
    PatchSettingsSchema,
    RefreshUsageSchema,
    ReorderQueueSchema,
    RevertChangeSchema,
    SpawnSubagentSchema,
    StartBackgroundJobSchema,
    StartLoginSchema,
    SubmitPromptSchema,
    SwitchBranchSchema,
    UpdateQueueItemSchema,
    UpdateCustomProviderSchema,
    UpdateScheduleSchema,
    UpdateWatchSchema,
    UpdateWebhookSchema,
    WorktreePostSchema,
} from "@pi-pocket/shared";
import type { AttachmentService } from "../agent/attachments.ts";
import type { MessageStore } from "../agent/messages.ts";
import type { TurnQueue } from "../agent/queue.ts";
import type { SchedulesService } from "../automation/schedules.ts";
import type { WebhooksService } from "../automation/hooks.ts";
import type { WatchService } from "../automation/watches.ts";
import type { ApprovalService } from "../execution/approvals.ts";
import type { BackgroundService } from "../execution/background.ts";
import { resolveFeatures } from "../features/registry.ts";
import type { LimitGate } from "../models/limit-gate.ts";
import type { ProvidersService } from "../models/providers.ts";
import type { DurableRunner } from "../durable/runner.ts";
import { listRunningBoard } from "../orchestration/running-board.ts";
import type { SubagentsService } from "../orchestration/subagents.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { SettingsService } from "../services/settings.ts";
import type { WorkspaceFilesService } from "../workspace/files.ts";
import type { WorkspaceGitService } from "../workspace/git.ts";
import type { WorktreesService } from "../workspace/worktrees.ts";
import type { WsHub } from "./ws.ts";

export interface ApiDeps {
    readonly version: string;
    readonly settings: SettingsService;
    readonly sessions: SessionsService;
    readonly ws: WsHub;
    readonly messages: MessageStore;
    readonly agent: TurnQueue;
    readonly attachments: AttachmentService;
    readonly providers: ProvidersService;
    readonly limits: LimitGate;
    readonly durable: DurableRunner;
    readonly subagents: SubagentsService;
    readonly workspaceFiles: WorkspaceFilesService;
    readonly workspaceGit: WorkspaceGitService;
    readonly worktrees: WorktreesService;
    readonly approvals: ApprovalService;
    readonly background: BackgroundService;
    readonly schedules: SchedulesService;
    readonly webhooks: WebhooksService;
    readonly watches: WatchService;
}

function validateJson<T extends z.ZodType>(schema: T) {
    return zValidator("json", schema, (result) => {
        if (!result.success) {
            throw result.error;
        }
    });
}

function requiredParam(value: string | undefined, name: string): string {
    if (!value) {
        throw new AppError("invalid", `${name} is required`);
    }

    return value;
}

function requiredQueueId(value: string | undefined): number {
    const queueId = Number(requiredParam(value, "Queue id"));

    if (!Number.isInteger(queueId) || queueId <= 0) {
        throw new AppError("invalid", "Queue id must be a positive integer");
    }

    return queueId;
}

export function createApiRoutes(deps: ApiDeps) {
    return new Hono()
        .get("/health", (c) => c.json({ ok: true, version: deps.version }))
        .get("/bootstrap", (c) => {
            const settings = deps.settings.get();

            return c.json({
                version: deps.version,
                features: resolveFeatures(settings.features),
                settings,
                sessions: deps.sessions.list(),
                latestSeq: deps.ws.latestSeq(),
            });
        })
        .get("/settings", (c) => c.json(deps.settings.get()))
        .patch("/settings", validateJson(PatchSettingsSchema), (c) => {
            return c.json(deps.settings.patch(c.req.valid("json")));
        })
        .get("/sessions", (c) => c.json(deps.sessions.list()))
        .post("/sessions", validateJson(CreateSessionSchema), (c) => {
            return c.json(deps.sessions.create(c.req.valid("json")), 201);
        })
        .patch("/sessions/:id", validateJson(PatchSessionSchema), (c) => {
            return c.json(
                deps.sessions.update(
                    requiredParam(c.req.param("id"), "Session id"),
                    c.req.valid("json"),
                ),
            );
        })
        .delete("/sessions/:id", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            deps.approvals.abortSession(sessionId);
            deps.sessions.remove(sessionId);

            return c.json({ ok: true });
        })
        .get("/sessions/:id/messages", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            deps.sessions.get(sessionId);

            return c.json(deps.messages.list(sessionId));
        })
        .post("/sessions/:id/submit", validateJson(SubmitPromptSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.agent.submit(sessionId, c.req.valid("json")));
        })
        .post("/sessions/:id/stop", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.agent.stop(sessionId));
        })
        .post("/sessions/:id/interrupt", validateJson(InterruptPromptSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.agent.interrupt(sessionId, c.req.valid("json")));
        })
        .get("/sessions/:id/queue", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.agent.list(sessionId));
        })
        .post("/sessions/:id/queue/reorder", validateJson(ReorderQueueSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.agent.reorder(sessionId, c.req.valid("json").ids));
        })
        .patch("/sessions/:id/queue/:queueId", validateJson(UpdateQueueItemSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const queueId = requiredQueueId(c.req.param("queueId"));

            return c.json(deps.agent.update(sessionId, queueId, c.req.valid("json")));
        })
        .delete("/sessions/:id/queue/:queueId", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const queueId = requiredQueueId(c.req.param("queueId"));

            deps.agent.withdraw(sessionId, queueId);

            return c.json({ ok: true });
        })
        .get("/running", (c) => c.json(listRunningBoard(deps.durable)))
        .get("/approvals", (c) => {
            const sessionId = c.req.query("sessionId");

            return c.json(deps.approvals.list(sessionId || undefined));
        })
        .get("/approvals/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Approval id");

            return c.json(deps.approvals.get(id));
        })
        .post("/approvals/:id", validateJson(DecideApprovalSchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Approval id");

            return c.json(deps.approvals.decide(id, c.req.valid("json")));
        })
        .get("/fs", async (c) => {
            return c.json(
                await deps.workspaceFiles.browseFs(
                    c.req.query("path") ?? undefined,
                    c.req.query("hidden") === "1",
                ),
            );
        })
        .post("/fs", validateJson(FsPostSchema), async (c) => {
            const body = c.req.valid("json");
            const starred =
                body.starred ??
                body.favorite ??
                (body.label !== undefined && body.create !== true ? true : undefined);

            if (starred !== undefined) {
                return c.json({
                    favorites: deps.workspaceFiles.setFavorite({
                        path: body.path,
                        starred,
                        ...(body.label === undefined ? {} : { label: body.label }),
                    }),
                });
            }

            return c.json({ path: await deps.workspaceFiles.createFolder(body.path) });
        })
        .get("/sessions/:id/files", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(
                await deps.workspaceFiles.listFiles(sessionId, {
                    refresh: c.req.query("refresh") === "1",
                }),
            );
        })
        .get("/sessions/:id/file", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const path = c.req.query("path") ?? "";

            if (path.trim() === "") {
                throw new AppError("invalid", "path is required");
            }

            if (c.req.query("download") === "1" || c.req.query("raw") === "1") {
                const opened = await deps.workspaceFiles.openDownload(sessionId, path);
                const asciiName = opened.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
                const stream = opened.handle.createReadStream({ autoClose: true });
                const headers: Record<string, string> = {
                    "content-type": opened.mime,
                    "content-disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(opened.filename)}`,
                    "cache-control": "no-store",
                    "x-content-type-options": "nosniff",
                };

                return c.body(Readable.toWeb(stream) as ReadableStream, 200, headers);
            }

            return c.json(await deps.workspaceFiles.previewFile(sessionId, path));
        })
        .get("/sessions/:id/changes", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const session = deps.sessions.get(sessionId);

            return c.json(await deps.workspaceGit.changes(session.cwd));
        })
        .get("/sessions/:id/changes/diff", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const session = deps.sessions.get(sessionId);
            const path = c.req.query("path") ?? "";

            if (path.trim() === "") {
                throw new AppError("invalid", "path is required");
            }

            return c.json(
                await deps.workspaceGit.diff(session.cwd, path, c.req.query("staged") === "1"),
            );
        })
        .post("/sessions/:id/changes/revert", validateJson(RevertChangeSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const session = deps.sessions.get(sessionId);

            await deps.workspaceGit.revert(session.cwd, c.req.valid("json").path);

            return c.json({ ok: true });
        })
        .get("/sessions/:id/branches", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const session = deps.sessions.get(sessionId);

            return c.json(await deps.workspaceGit.branches(session.cwd));
        })
        .post("/sessions/:id/branch", validateJson(SwitchBranchSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const session = deps.sessions.get(sessionId);

            return c.json(await deps.workspaceGit.switchBranch(session.cwd, c.req.valid("json")));
        })
        .get("/sessions/:id/worktrees", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.worktrees.list(sessionId));
        })
        .post("/sessions/:id/worktree", validateJson(WorktreePostSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const body = c.req.valid("json");

            if (body.remove === true || body.action === "remove") {
                return c.json(await deps.worktrees.remove(sessionId, body));
            }

            return c.json(await deps.worktrees.create(sessionId, body), 201);
        })
        .get("/subagents", (c) => {
            const parentSessionId = c.req.query("parentSessionId");

            return c.json(deps.subagents.list(parentSessionId || undefined));
        })
        .post("/sessions/:id/subagents", validateJson(SpawnSubagentSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.subagents.spawn(sessionId, c.req.valid("json")), 201);
        })
        .post("/sessions/:id/subagents/:childId/stop", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const childId = requiredParam(c.req.param("childId"), "Child session id");

            return c.json(await deps.subagents.stop(sessionId, childId));
        })
        .get("/sessions/:id/background", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.background.list(sessionId));
        })
        .post("/sessions/:id/background", validateJson(StartBackgroundJobSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.background.start(sessionId, c.req.valid("json")), 201);
        })
        .get("/sessions/:id/background/:jobId/output", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const jobId = requiredParam(c.req.param("jobId"), "Background job id");
            const rawTail = c.req.query("tailBytes") ?? c.req.query("chars");
            const tailBytes =
                rawTail !== undefined && /^[1-9][0-9]*$/.test(rawTail)
                    ? Number(rawTail)
                    : undefined;

            return c.json(
                await deps.background.output(sessionId, jobId, {
                    ...(tailBytes === undefined ? {} : { tailBytes }),
                }),
            );
        })
        .post("/sessions/:id/background/:jobId/stop", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const jobId = requiredParam(c.req.param("jobId"), "Background job id");

            return c.json(await deps.background.stop(sessionId, jobId));
        })
        .post("/sessions/:id/fork", validateJson(ForkSessionSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.messages.forkSession(sessionId, c.req.valid("json")), 201);
        })
        .post("/sessions/:id/attachments", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            deps.sessions.get(sessionId);

            const rawLength = c.req.header("content-length");
            const contentLength = rawLength === undefined ? undefined : Number(rawLength);
            const attachment = await deps.attachments.save(sessionId, {
                filename: c.req.query("name") ?? c.req.header("x-filename") ?? "attachment",
                mime: c.req.header("content-type"),
                stream: c.req.raw.body,
                contentLength:
                    contentLength !== undefined && Number.isFinite(contentLength)
                        ? contentLength
                        : undefined,
            });

            return c.json(attachment, 201);
        })
        .get("/providers", async (c) => c.json(await deps.providers.list()))
        .post("/providers/:id/login", validateJson(StartLoginSchema), async (c) => {
            const providerId = requiredParam(c.req.param("id"), "Provider id");

            return c.json(await deps.providers.startLogin(providerId, c.req.valid("json").type));
        })
        .post("/auth/flows/:flowId/:action", validateJson(AuthFlowActionBodySchema), (c) => {
            const flowId = requiredParam(c.req.param("flowId"), "Flow id");
            const action = requiredParam(c.req.param("action"), "Flow action");
            const body = c.req.valid("json");

            if (action === "poll") {
                return c.json(deps.providers.pollLogin(flowId));
            }

            if (action === "cancel") {
                return c.json(deps.providers.cancelLogin(flowId));
            }

            if (action === "respond") {
                return c.json(deps.providers.respondLogin(flowId, body));
            }

            throw new AppError("not_found", `Unknown auth flow action: ${action}`);
        })
        .get("/providers/login/:flowId", (c) => {
            const flowId = requiredParam(c.req.param("flowId"), "Flow id");

            return c.json(deps.providers.pollLogin(flowId));
        })
        .post("/providers/login/:flowId/respond", validateJson(AuthFlowActionBodySchema), (c) => {
            const flowId = requiredParam(c.req.param("flowId"), "Flow id");

            return c.json(deps.providers.respondLogin(flowId, c.req.valid("json")));
        })
        .post("/providers/login/:flowId/cancel", (c) => {
            const flowId = requiredParam(c.req.param("flowId"), "Flow id");

            return c.json(deps.providers.cancelLogin(flowId));
        })
        .post("/providers/:id/logout", async (c) => {
            const providerId = requiredParam(c.req.param("id"), "Provider id");

            await deps.providers.logout(providerId);

            return c.json({ ok: true });
        })
        .get("/custom-providers", (c) => c.json(deps.providers.listCustom()))
        .post("/custom-providers", validateJson(CreateCustomProviderSchema), async (c) => {
            return c.json(await deps.providers.createCustom(c.req.valid("json")), 201);
        })
        .put("/custom-providers/:id", validateJson(UpdateCustomProviderSchema), async (c) => {
            const id = requiredParam(c.req.param("id"), "Provider id");

            return c.json(await deps.providers.updateCustom(id, c.req.valid("json")));
        })
        .delete("/custom-providers/:id", async (c) => {
            const id = requiredParam(c.req.param("id"), "Provider id");

            await deps.providers.deleteCustom(id);

            return c.json({ ok: true });
        })
        .get("/usage", async (c) => c.json(await deps.providers.usage()))
        .post("/usage/refresh", validateJson(RefreshUsageSchema), async (c) => {
            void c.req.valid("json");

            return c.json(await deps.providers.refreshUsage());
        })
        .get("/schedules", (c) =>
            c.json(deps.schedules.list(c.req.query("sessionId") || undefined)),
        )
        .get("/sessions/:id/schedules", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.schedules.list(sessionId));
        })
        .post("/sessions/:id/schedules", validateJson(CreateScheduleSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.schedules.create(sessionId, c.req.valid("json")), 201);
        })
        .patch("/schedules/:id", validateJson(UpdateScheduleSchema), async (c) => {
            const id = requiredParam(c.req.param("id"), "Schedule id");

            return c.json(await deps.schedules.update(id, c.req.valid("json")));
        })
        .post("/schedules/:id/pause", async (c) => {
            const id = requiredParam(c.req.param("id"), "Schedule id");

            return c.json(await deps.schedules.pause(id, true));
        })
        .post("/schedules/:id/resume", async (c) => {
            const id = requiredParam(c.req.param("id"), "Schedule id");

            return c.json(await deps.schedules.resume(id));
        })
        .delete("/schedules/:id", async (c) => {
            const id = requiredParam(c.req.param("id"), "Schedule id");

            await deps.schedules.cancel(id);

            return c.json({ ok: true });
        })
        .get("/webhooks", (c) => c.json(deps.webhooks.list(c.req.query("sessionId") || undefined)))
        .get("/sessions/:id/webhooks", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.webhooks.list(sessionId));
        })
        .post("/sessions/:id/webhooks", validateJson(CreateWebhookSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.webhooks.create(sessionId, c.req.valid("json")), 201);
        })
        .patch("/webhooks/:id", validateJson(UpdateWebhookSchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Webhook id");

            return c.json(deps.webhooks.update(id, c.req.valid("json")));
        })
        .delete("/webhooks/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Webhook id");

            deps.webhooks.remove(id);

            return c.json({ ok: true });
        })
        .post("/webhooks/:id/rotate-secret", (c) => {
            const id = requiredParam(c.req.param("id"), "Webhook id");

            return c.json(deps.webhooks.rotateSecret(id));
        })
        .post("/webhooks/:id/rotate", (c) => {
            const id = requiredParam(c.req.param("id"), "Webhook id");

            return c.json(deps.webhooks.rotateSecret(id));
        })
        .get("/watches", (c) => c.json(deps.watches.list(c.req.query("sessionId") || undefined)))
        .get("/sessions/:id/watches", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.watches.list(sessionId));
        })
        .post("/sessions/:id/watches", validateJson(CreateWatchSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.watches.create(sessionId, c.req.valid("json")), 201);
        })
        .patch("/watches/:id", validateJson(UpdateWatchSchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Watch id");

            return c.json(deps.watches.update(id, c.req.valid("json")));
        })
        .delete("/watches/:id", async (c) => {
            const id = requiredParam(c.req.param("id"), "Watch id");

            await deps.watches.remove(id);

            return c.json({ ok: true });
        })
        .post("/watches/:id/poll", async (c) => {
            const id = requiredParam(c.req.param("id"), "Watch id");

            return c.json(await deps.watches.pollWatch(id));
        });
}

export type ApiRoutes = ReturnType<typeof createApiRoutes>;
