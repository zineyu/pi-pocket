import { Hono } from "hono";
import {
    BrowserKeySchema,
    BrowserNavigateSchema,
    BrowserOpenSchema,
    BrowserPointerSchema,
    CreateArtifactSchema,
    CreateArtifactVersionSchema,
    CreateSurfaceSchema,
    PutArtifactStateSchema,
    SurfaceActSchema,
    UpdateSurfaceSchema,
} from "@pi-pocket/shared";
import { positiveIntParam, requiredParam, validateJson, type ApiDeps } from "./shared.ts";

function artifactDownloadResponse(file: {
    mime: string;
    filename: string;
    content: Uint8Array;
}): Response {
    const safeName = file.filename.replace(/["\\\r\n]/g, "_") || "artifact";
    const headers = new Headers({
        "content-type": file.mime,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-disposition": `inline; filename="${safeName}"`,
        "content-security-policy":
            "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    });

    return new Response(file.content as unknown as BodyInit, {
        status: 200,
        headers,
    });
}

export function createOutputsRoutes(deps: ApiDeps) {
    return new Hono()
        .get("/artifacts", (c) =>
            c.json(deps.artifacts.list(c.req.query("sessionId") || undefined)),
        )
        .get("/sessions/:id/artifacts", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.artifacts.list(sessionId));
        })
        .post("/sessions/:id/artifacts", validateJson(CreateArtifactSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const body = c.req.valid("json");

            return c.json(
                deps.artifacts.create(sessionId, {
                    name: body.name,
                    ...(body.mime === undefined ? {} : { mime: body.mime }),
                    content: body.content,
                }),
                201,
            );
        })
        .get("/artifacts/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Artifact id");

            return c.json(deps.artifacts.get(id));
        })
        .get("/artifacts/:id/versions", (c) => {
            const id = requiredParam(c.req.param("id"), "Artifact id");

            return c.json(deps.artifacts.versions(id));
        })
        .post("/artifacts/:id/versions", validateJson(CreateArtifactVersionSchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Artifact id");

            return c.json(deps.artifacts.addVersion(id, c.req.valid("json")), 201);
        })
        .get("/artifacts/:id/download", (c) => {
            const id = requiredParam(c.req.param("id"), "Artifact id");
            const rawVersion = c.req.query("version");

            const version =
                rawVersion === undefined
                    ? undefined
                    : positiveIntParam(rawVersion, "Artifact version");

            return artifactDownloadResponse(deps.artifacts.download(id, version));
        })
        .delete("/artifacts/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Artifact id");

            deps.artifacts.remove(id);

            return c.json({ ok: true });
        })
        .get("/artifacts/:id/state", (c) => {
            const id = requiredParam(c.req.param("id"), "Artifact id");
            const userId = c.req.query("userId") || "local";
            const state = deps.artifacts.getState(id, userId);

            return c.json(
                state ?? {
                    artifactId: id,
                    userId,
                    schemaKey: null,
                    value: null,
                    updatedAt: 0,
                },
            );
        })
        .put("/artifacts/:id/state", validateJson(PutArtifactStateSchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Artifact id");
            const body = c.req.valid("json");
            const userId = body.userId ?? c.req.query("userId") ?? "local";

            return c.json(deps.artifacts.putState(id, userId, body));
        })
        .get("/sessions/:id/surfaces", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.surfaces.list(sessionId));
        })
        .post("/sessions/:id/surfaces", validateJson(CreateSurfaceSchema), (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.surfaces.create(sessionId, c.req.valid("json")), 201);
        })
        .get("/surfaces/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Surface id");

            return c.json(deps.surfaces.get(id));
        })
        .patch("/surfaces/:id", validateJson(UpdateSurfaceSchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Surface id");

            return c.json(deps.surfaces.update(id, c.req.valid("json")));
        })
        .delete("/surfaces/:id", (c) => {
            const id = requiredParam(c.req.param("id"), "Surface id");

            deps.surfaces.remove(id);

            return c.json({ ok: true });
        })
        .post("/surfaces/:id/act", validateJson(SurfaceActSchema), (c) => {
            const id = requiredParam(c.req.param("id"), "Surface id");
            const body = c.req.valid("json");

            return c.json(
                deps.surfaces.act(id, body, {
                    ...(body.userId === undefined ? {} : { userId: body.userId }),
                }),
            );
        })
        .get("/sessions/:id/browser", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(deps.browser.state(sessionId));
        })
        .post("/sessions/:id/browser/open", validateJson(BrowserOpenSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.browser.open(sessionId, c.req.valid("json")));
        })
        .post("/sessions/:id/browser/navigate", validateJson(BrowserNavigateSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.browser.navigate(sessionId, c.req.valid("json").url));
        })
        .post("/sessions/:id/browser/click", validateJson(BrowserPointerSchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const body = c.req.valid("json");

            return c.json(
                await deps.browser.pointer(sessionId, {
                    ...body,
                    action: body.action ?? "click",
                }),
            );
        })
        .post("/sessions/:id/browser/key", validateJson(BrowserKeySchema), async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.browser.key(sessionId, c.req.valid("json")));
        })
        .post("/sessions/:id/browser/close", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            return c.json(await deps.browser.close(sessionId));
        })
        .get("/sessions/:id/browser/console", (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");

            deps.browser.state(sessionId);

            return c.json(deps.browser.console(sessionId));
        })
        .get("/browser/local-servers", async (c) => c.json(await deps.browser.localServers()));
}
