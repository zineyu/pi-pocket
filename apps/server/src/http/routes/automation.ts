import { Hono } from "hono";
import {
    CreateScheduleSchema,
    CreateWatchSchema,
    CreateWebhookSchema,
    UpdateScheduleSchema,
    UpdateWatchSchema,
    UpdateWebhookSchema,
} from "@pi-pocket/shared";
import { requiredParam, validateJson, type ApiDeps } from "./shared.ts";

export function createAutomationRoutes(deps: ApiDeps) {
    return new Hono()
        .get("/sessions/:id/schedules", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.schedules.list(sessionId));
        })
        .post("/sessions/:id/schedules", validateJson(CreateScheduleSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.schedules.create(sessionId, c.req.valid("json")), 201);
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
        .get("/sessions/:id/watches", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.watches.list(sessionId));
        })
        .post("/sessions/:id/watches", validateJson(CreateWatchSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.watches.create(sessionId, c.req.valid("json")), 201);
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
