import { Hono } from "hono";
import {
    AppError,
    CreateSessionSchema,
    DecideApprovalSchema,
    ForkSessionSchema,
    InterruptPromptSchema,
    OwnerSignInSchema,
    PatchSessionSchema,
    PatchSettingsSchema,
    ReorderQueueSchema,
    SpawnSubagentSchema,
    StartBackgroundJobSchema,
    SubmitPromptSchema,
    UpdateQueueItemSchema,
} from "@pi-pocket/shared";
import { positiveIntParam, requiredParam, validateJson, type ApiDeps } from "./shared.ts";

export function createSessionsRoutes(deps: ApiDeps) {
    return new Hono()
        .get("/health", (c) => c.json({ ok: true, version: deps.version }))
        .post("/auth/owner", validateJson(OwnerSignInSchema), (c) => {
            const body = c.req.valid("json");

            if (!deps.owner.exchange(body.token)) {
                throw new AppError("unauthorized", "Sign-in link is invalid or already used");
            }

            c.header("set-cookie", "pocket_owner=1; Path=/; HttpOnly; SameSite=Lax");

            return c.json({ ok: true });
        })
        .post("/system/restart", (c) => {
            if (deps.requestRestart === undefined) {
                throw new AppError(
                    "unavailable",
                    "Restart is only available when running through the launcher",
                );
            }

            setTimeout(() => {
                void deps.requestRestart?.();
            }, 40);

            return c.json({ ok: true, restarting: true });
        })
        .get("/bootstrap", (c) => {
            const settings = deps.settings.get();

            return c.json({
                version: deps.version,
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
        .get("/sessions/:id/queue", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.agent.list(sessionId));
        })
        .post("/sessions/:id/queue/reorder", validateJson(ReorderQueueSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.agent.reorder(sessionId, c.req.valid("json").ids));
        })
        .patch("/sessions/:id/queue/:queueId", validateJson(UpdateQueueItemSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const queueId = positiveIntParam(c.req.param("queueId"), "Queue id");

            return c.json(await deps.agent.update(sessionId, queueId, c.req.valid("json")));
        })
        .delete("/sessions/:id/queue/:queueId", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const queueId = positiveIntParam(c.req.param("queueId"), "Queue id");

            await deps.agent.withdraw(sessionId, queueId);

            return c.json({ ok: true });
        })
        .get("/running", async (c) => c.json(await deps.tasks.listActive()))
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
        .post("/sessions/:id/fork", validateJson(ForkSessionSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.agent.forkSession(sessionId, c.req.valid("json")), 201);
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
        });
}
