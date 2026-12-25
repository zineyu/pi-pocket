import { Readable } from "node:stream";
import { Hono } from "hono";
import { z } from "zod";
import {
    AppError,
    FsPostSchema,
    RevertChangeSchema,
    SwitchBranchSchema,
    WorktreePostSchema,
} from "@pi-pocket/shared";
import { requiredParam, validateJson, validateQuery, type ApiDeps } from "./shared.ts";

export function createWorkspaceRoutes(deps: ApiDeps) {
    return new Hono()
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
        .get(
            "/sessions/:id/file",
            validateQuery(
                z.object({
                    path: z.string().optional(),
                    download: z.string().optional(),
                    raw: z.string().optional(),
                }),
            ),
            async (c) => {
                const sessionId = requiredParam(c.req.param("id"), "Session id");
                const { path = "", download, raw } = c.req.valid("query");

                if (path.trim() === "") {
                    throw new AppError("invalid", "path is required");
                }

                if (download === "1" || raw === "1") {
                    const opened = await deps.workspaceFiles.openDownload(sessionId, path);
                    const asciiName = opened.filename
                        .replace(/[^\x20-\x7e]/g, "_")
                        .replace(/"/g, "'");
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
            },
        )
        .get("/sessions/:id/changes", async (c) => {
            const sessionId = requiredParam(c.req.param("id"), "Session id");
            const session = deps.sessions.get(sessionId);

            return c.json(await deps.workspaceGit.changes(session.cwd));
        })
        .get(
            "/sessions/:id/changes/diff",
            validateQuery(
                z.object({
                    path: z.string().optional(),
                    staged: z.string().optional(),
                }),
            ),
            async (c) => {
                const sessionId = requiredParam(c.req.param("id"), "Session id");
                const session = deps.sessions.get(sessionId);
                const { path = "", staged } = c.req.valid("query");

                if (path.trim() === "") {
                    throw new AppError("invalid", "path is required");
                }

                return c.json(await deps.workspaceGit.diff(session.cwd, path, staged === "1"));
            },
        )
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
        });
}
