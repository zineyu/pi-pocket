import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import type { z } from "zod";
import {
    AppError,
    CreateSessionSchema,
    PatchSessionSchema,
    PatchSettingsSchema,
} from "@pi-pocket/shared";
import { resolveFeatures } from "../features/registry.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { SettingsService } from "../services/settings.ts";
import type { WsHub } from "./ws.ts";

export interface ApiDeps {
    readonly version: string;
    readonly settings: SettingsService;
    readonly sessions: SessionsService;
    readonly ws: WsHub;
}

function validateJson<T extends z.ZodType>(schema: T) {
    return zValidator("json", schema, (result) => {
        if (!result.success) {
            throw result.error;
        }
    });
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
            const id = c.req.param("id");

            if (!id) {
                throw new AppError("invalid", "Session id is required");
            }

            return c.json(deps.sessions.update(id, c.req.valid("json")));
        })
        .delete("/sessions/:id", (c) => {
            const id = c.req.param("id");

            if (!id) {
                throw new AppError("invalid", "Session id is required");
            }

            deps.sessions.remove(id);

            return c.json({ ok: true });
        });
}

export type ApiRoutes = ReturnType<typeof createApiRoutes>;
