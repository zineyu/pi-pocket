import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import type { z } from "zod";
import {
    AppError,
    CreateSessionSchema,
    ForkSessionSchema,
    InterruptPromptSchema,
    PatchSessionSchema,
    PatchSettingsSchema,
    SubmitPromptSchema,
} from "@pi-pocket/shared";
import type { AttachmentService } from "../agent/attachments.ts";
import type { MessageStore } from "../agent/messages.ts";
import type { TurnQueue } from "../agent/queue.ts";
import { resolveFeatures } from "../features/registry.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { SettingsService } from "../services/settings.ts";
import type { WsHub } from "./ws.ts";

export interface ApiDeps {
    readonly version: string;
    readonly settings: SettingsService;
    readonly sessions: SessionsService;
    readonly ws: WsHub;
    readonly messages: MessageStore;
    readonly agent: TurnQueue;
    readonly attachments: AttachmentService;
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
            deps.sessions.remove(requiredParam(c.req.param("id"), "Session id"));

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
        .delete("/sessions/:id/queue/:queueId", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const queueId = Number(requiredParam(c.req.param("queueId"), "Queue id"));

            if (!Number.isInteger(queueId) || queueId <= 0) {
                throw new AppError("invalid", "Queue id must be a positive integer");
            }

            deps.agent.withdraw(sessionId, queueId);

            return c.json({ ok: true });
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
        });
}

export type ApiRoutes = ReturnType<typeof createApiRoutes>;
