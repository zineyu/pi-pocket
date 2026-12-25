import { Hono } from "hono";
import {
    CreateMemorySchema,
    PipAskSchema,
    RuntimeInstallRequestSchema,
    UpdateMemorySchema,
} from "@pi-pocket/shared";
import { requiredParam, validateJson, type ApiDeps } from "./shared.ts";

export function createFeaturesRoutes(deps: ApiDeps) {
    return new Hono()
        .get("/runtimes", (c) => c.json(deps.runtime.list()))
        .get("/runtimes/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Runtime id");

            return c.json(deps.runtime.get(id));
        })
        .post("/runtimes/:id/install", validateJson(RuntimeInstallRequestSchema), async (c) => {
            const id = requiredParam(c.req.param("id"), "Runtime id");
            const body = c.req.valid("json");

            return c.json(await deps.runtime.install(id, body));
        })
        .delete("/runtimes/:id", async (c) => {
            const id = requiredParam(c.req.param("id"), "Runtime id");

            return c.json(await deps.runtime.remove(id));
        })
        .post("/runtimes/:id/unload", async (c) => {
            const id = requiredParam(c.req.param("id"), "Runtime id");

            await deps.runtime.unload(id);

            return c.json(deps.runtime.get(id));
        })
        .get("/memory", (c) => {
            const scope = c.req.query("scope");
            const status = c.req.query("status");
            const scopeKey = c.req.query("scopeKey");
            const sessionId = c.req.query("sessionId");
            const cwd = c.req.query("cwd");

            return c.json(
                deps.memory.list({
                    ...(scope === "project" || scope === "global" || scope === "session"
                        ? { scope }
                        : {}),
                    ...(status === "approved" || status === "pending" ? { status } : {}),
                    ...(scopeKey === undefined ? {} : { scopeKey }),
                    ...(sessionId === undefined ? {} : { sessionId }),
                    ...(cwd === undefined ? {} : { cwd }),
                }),
            );
        })
        .get("/memory/pending", (c) => c.json(deps.memory.pending()))
        .post("/memory", validateJson(CreateMemorySchema), (c) => {
            const body = c.req.valid("json");
            const sessionId = c.req.query("sessionId");

            return c.json(
                deps.memory.create(sessionId === undefined ? body : { ...body, sessionId }),
                201,
            );
        })
        .post("/sessions/:id/memory", validateJson(CreateMemorySchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.memory.create(sessionId, c.req.valid("json")), 201);
        })
        .get("/sessions/:id/memory", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.memory.contextFor(sessionId));
        })
        .get("/sessions/:id/memory/context", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json({ text: deps.memory.promptContext(sessionId) });
        })
        .get("/memory/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Memory id");

            return c.json(deps.memory.get(id));
        })
        .patch("/memory/:id", validateJson(UpdateMemorySchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Memory id");

            return c.json(deps.memory.update(id, c.req.valid("json")));
        })
        .delete("/memory/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Memory id");

            deps.memory.remove(id);

            return c.json({ ok: true });
        })
        .post("/memory/:id/approve", (c) => {
            const id = requiredParam(c.req.param("id"), "Memory id");

            return c.json(deps.memory.approve(id));
        })
        .post("/memory/:id/reject", (c) => {
            const id = requiredParam(c.req.param("id"), "Memory id");

            deps.memory.reject(id);

            return c.json({ ok: true });
        })
        .get("/pip/session", (c) => {
            const userId = c.req.query("userId") || "local";

            return c.json(deps.pip.sessionFor(userId));
        })
        .post("/pip/ask", validateJson(PipAskSchema), async (c) => {
            return c.json(await deps.pip.ask(c.req.valid("json")));
        })
        .post("/pip/compact", async (c) => {
            const body = (await c.req.json().catch(() => ({}))) as { userId?: unknown };
            const userId =
                typeof body.userId === "string" && body.userId.trim().length > 0
                    ? body.userId.trim()
                    : c.req.query("userId") || "local";

            return c.json(await deps.pip.compact(userId));
        })
        .get("/pip/overview", (c) => {
            const userId = c.req.query("userId") || "local";

            return c.json(deps.pip.overview(userId));
        });
}
