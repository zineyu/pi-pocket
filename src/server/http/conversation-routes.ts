/** `/api/c/:id`: one conversation's routes, for people the API has checked may see it. */
import { createHash, randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { basename, extname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ConversationId } from "@earendil-works/pi-durable";
import { artifactDownload } from "../artifact-download.ts";
import { readState, writeState } from "../artifact-state.ts";
import { deleteArtifact } from "../artifacts.ts";
import { outcome } from "../background.ts";
import { readJobSupervision } from "../job-supervision.ts";
import { openNoFollow } from "../no-follow.ts";
import type { Attachment, SubmitRequest } from "../commands.ts";
import { HttpError } from "../errors.ts";
import type { CommandRequest } from "../extension-commands.ts";
import { createUpload } from "../upload-references.ts";
import { prepareModelImage } from "../model-images.ts";
import { reveal } from "../reveal.ts";
import { actOnSurface } from "../surfaces/act.ts";
import { serveImage, TYPES } from "./assets.ts";
import { type ApiRequest, readJson, send } from "./io.ts";
import { ApiRouter } from "./router.ts";
import { MAX_UPLOAD, withUploadBytes } from "../upload-content.ts";

const ENTRY_IMAGE_TYPES = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
]);

const OK = { ok: true };

function safeName(name: string): string {
    const base = basename(name)
        .replace(/[^\w.\- ()]+/g, "_")
        .trim();

    return base === "" || base.startsWith(".") ? `upload${base}` : base.slice(0, 120);
}

/**
 * An upload's type: what the browser said, or the one its name gives when the browser said nothing
 * useful. A HEIC photo can arrive as `application/octet-stream` from a browser that does not know
 * it.
 */
export function uploadMime(name: string, header: string | undefined): string {
    const declared = String(header ?? "")
        .split(";")[0]!
        .trim();
    const mime =
        !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(declared) ||
        declared === "application/octet-stream"
            ? TYPES[extname(name).toLowerCase()]
            : declared;

    return (mime ?? "application/octet-stream").split(";")[0]!.trim();
}

type ConversationContext = ApiRequest & { id: ConversationId };

const convRouter = new ApiRouter<ConversationContext>()
    .post("/submit", async ({ app, id, request, user }) => {
        const body = await readJson<SubmitRequest>(request);

        if (typeof body.text !== "string" || typeof body.requestId !== "string") {
            throw new HttpError(400, "text and requestId are required");
        }

        if (body.attachments !== undefined && !Array.isArray(body.attachments)) {
            throw new HttpError(400, "attachments must be a list");
        }

        return app.commands.submit(id, user, body);
    })
    .post("/extension-commands", async ({ app, id, request, response, user }) => {
        const body = await readJson<CommandRequest>(request);
        const gone = new AbortController();

        // The browser stopped waiting: so does this request. The run goes on, and a retry finds it.
        response.on("close", () => gone.abort());

        return app.extensionCommands.run(id, user, body, gone.signal);
    })
    .post("/extension-commands/:task/stop", async ({ app, id, user, params }) => {
        await app.extensionCommands.stop(id, user, Number(params.task));

        return OK;
    })
    .post("/abort", async ({ app, id, user }) => {
        await app.commands.abort(id, user);

        return OK;
    })
    .post("/limit/retry", async ({ app, id, user }) => ({
        ok: await app.commands.retryLimit(id, user),
    }))
    .post("/dismiss", async ({ app, id, request, user }) => {
        const body = await readJson<{ at?: unknown }>(request);

        return app.commands.dismissSubagent(id, user, body.at);
    })
    .post("/hidden", async ({ app, id, request, user }) => {
        const body = await readJson<{ hidden?: unknown; at?: unknown }>(request);

        return app.commands.hideSubagent(id, user, body.hidden, body.at);
    })
    .post("/withdraw", async ({ app, id, request, user }) => {
        const body = await readJson<{ submissionId?: number }>(request);

        return { result: await app.commands.withdraw(id, user, Number(body.submissionId)) };
    })
    .post("/edit-queued", async ({ app, id, request, user }) => {
        const body = await readJson<{ submissionId?: number }>(request);

        return app.commands.editQueued(id, user, Number(body.submissionId));
    })
    .post("/held", async ({ app, id, request, user }) => {
        const body = await readJson<{ action?: unknown; key?: unknown }>(request);
        const key = String(body.key ?? "");

        if (body.action === "send") {
            return { sent: await app.commands.sendHeld(id, user) };
        }

        if (body.action === "drop") {
            await app.commands.dropHeld(id, user, key);

            return OK;
        }

        if (body.action === "edit") {
            return app.commands.editHeld(id, user, key);
        }

        throw new HttpError(400, "Say send, drop, or edit.");
    })
    .post("/move", async ({ app, id, request, user }) => {
        const body = await readJson<{ submissionId?: number; mode?: string }>(request);

        await app.commands.moveQueued(id, user, Number(body.submissionId), String(body.mode));

        return OK;
    })
    .post("/configure", async ({ app, id, request, user }) => {
        await app.commands.configure(id, user, await readJson(request));

        return OK;
    })
    .post("/reset", async ({ app, id, request, user }) => {
        const body = await readJson<{ note?: unknown }>(request);

        await app.commands.reset(id, user, body.note);

        return OK;
    })
    .post("/instructions", async ({ app, id, request, user }) => {
        const body = await readJson<{ text?: unknown }>(request);

        await app.commands.setInstructions(id, user, body.text);

        return OK;
    })
    .post("/plan", async ({ app, id, request, user }) => {
        const body = await readJson<{ on?: unknown; approve?: unknown }>(request);

        if (body.approve === true) {
            return app.commands.approvePlan(id, user);
        }

        await app.commands.setPlan(id, user, body.on);

        return OK;
    })
    .post("/schedules", async ({ app, id, request, user }) =>
        app.commands.schedule(id, user, await readJson(request)),
    )
    .put("/schedules/:sid", async ({ app, id, request, user, params }) =>
        app.commands.updateSchedule(id, user, params.sid!, await readJson(request)),
    )
    .post("/schedules/:sid/pause", async ({ app, id, request, user, params }) => {
        const body = await readJson<{ paused?: unknown }>(request);

        return app.commands.pauseSchedule(id, user, params.sid!, body.paused);
    })
    .post("/schedules/:sid/cancel", async ({ app, id, user, params }) => {
        await app.commands.cancelSchedule(id, user, params.sid!);

        return OK;
    })
    .post("/watch", async ({ app, id, request, user }) => {
        const body = await readJson<{ pr?: unknown; stop?: unknown }>(request);

        if (body.stop === true) {
            await app.commands.unwatchPr(id, user);

            return OK;
        }

        return app.commands.watchPr(id, user, body.pr);
    })
    .get("/memory", ({ app, id, url, user }) =>
        app.memory.view(id, user, url.searchParams.get("pending") === "all"),
    )
    .post("/memory", async ({ app, id, request, url, user }) => {
        if (url.searchParams.get("pending") === "all") {
            throw new HttpError(400, "The pending queue only approves or discards lessons.");
        }

        return app.memory.remember(id, user, await readJson(request));
    })
    .post("/memory/:lesson", async ({ app, id, request, url, user, params }) =>
        app.memory.edit(
            id,
            user,
            params.lesson!,
            { text: (await readJson<{ text?: unknown }>(request)).text },
            undefined,
            url.searchParams.get("pending") === "all",
        ),
    )
    .post("/memory/:lesson/:action", async ({ app, id, request, url, user, params }) => {
        const action = params.action;
        const pendingMemory = url.searchParams.get("pending") === "all";

        if (action === "approve") {
            const seen = await readJson<{ text?: unknown; forget?: unknown }>(request);

            return app.memory.edit(
                id,
                user,
                params.lesson!,
                action,
                {
                    text: typeof seen.text === "string" ? seen.text : undefined,
                    forget: seen.forget === true,
                },
                pendingMemory,
            );
        }

        if (action === "remove" || action === "discard") {
            return app.memory.edit(id, user, params.lesson!, action, undefined, pendingMemory);
        }

        throw new HttpError(404, "Unknown API route");
    })
    .post("/goal", async ({ app, id, request, user }) => {
        const body = await readJson<{ command?: unknown; clear?: unknown }>(request);

        if (body.clear === true) {
            await app.commands.clearGoal(id, user);
        } else {
            await app.commands.setGoal(id, user, body.command);
        }

        return OK;
    })
    .post("/worktree", async ({ app, id, request, user }) => {
        const body = await readJson<{ remove?: unknown; force?: unknown }>(request);

        if (body.remove !== true) {
            throw new HttpError(400, "Only removing a worktree is asked for here");
        }

        await app.commands.removeWorktree(id, user, body.force);

        return OK;
    })
    .get("/trust", ({ app, id, user }) => app.projectTrust(id, user))
    .post("/trust", async ({ app, id, request, user }) => {
        const body = await readJson<{ choice?: unknown }>(request);

        if (
            body.choice !== "trust" &&
            body.choice !== "trust-parent" &&
            body.choice !== "distrust"
        ) {
            throw new HttpError(400, "choice must be trust, trust-parent, or distrust");
        }

        return app.setProjectTrust(id, user, body.choice);
    })
    .post("/fork", async ({ app, id, request, user }) =>
        app.commands.fork(id, user, await readJson(request)),
    )
    .post("/resend", async ({ app, id, request, user }) =>
        app.commands.resend(id, user, await readJson(request)),
    )
    .post("/compact", async ({ app, id, request, user }) => {
        const body = await readJson<{ instructions?: unknown }>(request);

        if (
            body.instructions !== undefined &&
            body.instructions !== null &&
            typeof body.instructions !== "string"
        ) {
            throw new HttpError(400, "instructions must be text");
        }

        await app.commands.compact(
            id,
            user,
            (body.instructions as string | null | undefined)?.trim() || undefined,
        );

        return OK;
    })
    .get("/image/:entry", async ({ app, id, response, params }) => {
        const image = await app.transcripts.entryImage(id, Number(params.entry), 0);

        if (image === undefined || !ENTRY_IMAGE_TYPES.has(image.mimeType)) {
            throw new HttpError(404, "No such image");
        }

        send(response, 200, image.data, image.mimeType, {
            "cache-control": "private, max-age=31536000, immutable",
        });
    })
    .get("/image/:entry/:index", async ({ app, id, response, params }) => {
        const image = await app.transcripts.entryImage(
            id,
            Number(params.entry),
            Number(params.index),
        );

        if (image === undefined || !ENTRY_IMAGE_TYPES.has(image.mimeType)) {
            throw new HttpError(404, "No such image");
        }

        send(response, 200, image.data, image.mimeType, {
            "cache-control": "private, max-age=31536000, immutable",
        });
    })
    .post("/reveal", async ({ app, id, request, user }) => {
        app.requireSee(user, id);

        const body = await readJson<{ path?: unknown }>(request);

        if (typeof body.path !== "string" || body.path.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        await reveal(app.workspace.conversationPath(id, body.path));

        return OK;
    })
    .get("/file", ({ app, id, request, response, url, user }) => {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        return serveImage(request, response, app.workspace.conversationFile(user, id, requested));
    })
    .get("/download", async ({ app, id, response, url, user }) => {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        const file = app.workspace.readableFile(user, id, requested);
        const name = basename(typeof file === "string" ? file : file.path);
        const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
        const headers = (size: number) => ({
            "content-type": "application/octet-stream",
            "content-length": size,
            "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
        });

        if (typeof file !== "string") {
            return withUploadBytes(file, async (bytes) => {
                response.writeHead(200, headers(bytes.length));
                await pipeline(Readable.from([bytes]), response);
            });
        }

        let handle: FileHandle;

        try {
            handle = await openNoFollow(file);
        } catch {
            throw new HttpError(404, "File not found");
        }

        try {
            const stats = await handle.stat();

            if (!stats.isFile()) {
                throw new HttpError(404, "File not found");
            }

            response.writeHead(200, headers(stats.size));
            await pipeline(handle.createReadStream({ autoClose: false }), response);
        } finally {
            await handle.close();
        }
    })
    .get("/entry/:entry", async ({ app, id, params }) => {
        const entry = await app.transcripts.fullEntry(id, Number(params.entry));

        if (entry === undefined) {
            throw new HttpError(404, "No such entry");
        }

        return entry;
    })
    .get("/export", async ({ app, id, response, user }) => {
        const { filename, markdown } = await app.transcripts.exportMarkdown(id, user);

        send(response, 200, markdown, "text/markdown; charset=utf-8", {
            "content-disposition": `attachment; filename="${filename}"`,
        });
    })
    .get("/changes", ({ app, id, user }) => app.workspace.changes(id, user))
    .get("/changes/diff", async ({ app, id, response, url, user }) => {
        send(
            response,
            200,
            await app.workspace.changeDiff(id, user, url.searchParams.get("path") ?? ""),
            "text/plain; charset=utf-8",
        );
    })
    .post("/changes/revert", async ({ app, id, request, user }) => {
        const body = await readJson<{ path?: unknown }>(request);

        if (typeof body.path !== "string" || body.path === "") {
            throw new HttpError(400, "path is required");
        }

        await app.workspace.revertChange(id, user, body.path);

        return OK;
    })
    .get("/artifact-state/:name", ({ app, id, url, user, params }) =>
        readState(app, id, user, params.name!, url.searchParams.get("schema")),
    )
    .post("/artifact-state/:name", async ({ app, id, request, user, params }) =>
        writeState(app, id, user, params.name!, await readJson(request)),
    )
    .post("/surfaces/:sid/act", async ({ app, id, request, user, params }) =>
        actOnSurface(app, id, user, params.sid!, await readJson(request)),
    )
    .on(
        ["GET", "HEAD"],
        "/artifacts/:name/download",
        async ({ app, id, response, url, params }) => {
            const raw = url.searchParams.get("version");
            const version = raw === null || raw === "latest" ? undefined : Number(raw);

            if (
                version !== undefined &&
                (!/^[1-9][0-9]*$/.test(raw!) || !Number.isSafeInteger(version))
            ) {
                throw new HttpError(400, "Version must be a positive integer.");
            }

            const file = await artifactDownload(app, id, params.name!, version);

            send(response, 200, file.bytes, file.contentType, {
                "content-disposition": file.disposition,
                "x-content-type-options": "nosniff",
                "cache-control": "no-store",
            });
        },
    )
    .delete("/artifacts/:name", ({ app, id, user, params }) =>
        deleteArtifact(app, id, user, params.name!),
    )
    .get("/shares", async ({ app, id, user }) => ({
        shares: await app.shares.list(id, user),
        base: app.access?.url ?? null,
    }))
    .post("/shares", async ({ app, id, request, user }) =>
        app.shares.create(id, user, await readJson(request)),
    )
    .post("/shares/:token", async ({ app, id, user, params }) => {
        await app.shares.revoke(user, id, params.token!);

        return OK;
    })
    .get("/files", async ({ app, id, request, response, url, user }) => {
        const listing = await app.workspace.fileList(id, user);

        if (url.searchParams.get("since") === listing.version) {
            return { version: listing.version, same: true };
        }

        if (!/\bgzip\b/.test(String(request.headers["accept-encoding"] ?? ""))) {
            send(response, 200, listing.json, "application/json");

            return;
        }

        send(response, 200, await listing.gzipped(), "application/json", {
            "content-encoding": "gzip",
            vary: "accept-encoding",
        });
    })
    .get("/prompts", ({ app, id }) => {
        const templates = app.promptTemplates(id).map(({ name, description, argumentHint }) => ({
            name,
            description,
            ...(argumentHint === undefined ? {} : { argumentHint }),
        }));
        const skills = app.skillCommands(id).map(({ name, description }) => ({
            name: `skill:${name}`,
            description,
            argumentHint: "[what to do]",
            skill: true,
        }));

        return [...templates, ...skills];
    })
    .get("/view", ({ app, id, url, user }) => {
        const requested = url.searchParams.get("path") ?? "";

        if (requested.trim() === "") {
            throw new HttpError(400, "path is required");
        }

        return app.workspace.viewFile(id, user, requested);
    })
    .get("/branches", ({ app, id, user }) => app.workspace.branches(id, user))
    .post("/branch", async ({ app, id, request, user }) =>
        app.workspace.switchBranch(id, user, (await readJson(request)) ?? {}),
    )
    .post("/shell", async ({ app, id, request, user }) =>
        app.shell.start(id, user, await readJson(request)),
    )
    .post("/shell/:task/stop", async ({ app, id, user, params }) => {
        await app.shell.stop(id, user, Number(params.task));

        return OK;
    })
    .get("/background", async ({ app, id, user }) => {
        app.requireSee(user, id);

        return {
            tasks: (await app.background.list(id)).map((item) => ({
                id: item.id,
                taskId: item.taskId,
                command: app.hidden.replace(item.command, id),
                cwd: item.cwd,
                status: item.status,
                queued: item.queued === true,
                outcome: outcome(item),
                code: item.code ?? null,
                notify: item.notify,
                startedAt: item.startedAt,
                endedAt: item.endedAt ?? null,
                source: /^([a-z][a-z0-9-]*):/.exec(item.key ?? "")?.[1] ?? null,
            })),
        };
    })
    .get("/background/jobs", ({ app, id, url, user }) =>
        readJobSupervision(app, id, user, url.searchParams.get("after") ?? undefined),
    )
    .get("/background/:task/output", async ({ app, id, url, user, params }) => {
        app.requireSee(user, id);
        const from = Number(url.searchParams.get("from"));
        const chars = Number(url.searchParams.get("chars"));
        const read = await app.background.output(id, params.task!, {
            ...(url.searchParams.has("from") && Number.isFinite(from) ? { from } : {}),
            ...(Number.isFinite(chars) && chars > 0 ? { chars } : {}),
        });

        if (read === undefined) {
            throw new HttpError(404, "No such background task here.");
        }

        return {
            text: read.text,
            from: read.from,
            to: read.to,
            skipped: read.skipped,
            item: {
                id: read.item.id,
                status: read.item.status,
                outcome: outcome(read.item),
                code: read.item.code ?? null,
                startedAt: read.item.startedAt,
                endedAt: read.item.endedAt ?? null,
            },
        };
    })
    .post("/background/:task/stop", async ({ app, id, user, params }) => {
        app.requireSee(user, id);
        const item = await app.background.byTask(id, params.task!);

        if (item === undefined) {
            throw new HttpError(404, "No such background task here.");
        }

        await app.background.stop(id, item.id, "person");

        return OK;
    })
    .get("/history", ({ app, id, url }) => {
        const aroundRaw = url.searchParams.get("around");

        if (aroundRaw !== null) {
            const around = Number(aroundRaw);

            if (!Number.isSafeInteger(around) || around < 1) {
                throw new HttpError(400, "around must be a positive entry id");
            }

            const until = url.searchParams.get("until");

            return app.transcripts.historyAround(
                id,
                around,
                until === null ? undefined : Number(until),
            );
        }

        return app.transcripts.history(
            id,
            Number(url.searchParams.get("before") ?? Number.MAX_SAFE_INTEGER),
        );
    })
    .get("/context", async ({ app, id, url }) => {
        const number = (name: string) => {
            const value = url.searchParams.get(name);

            return value === null ? undefined : Number(value);
        };

        const before = number("before");
        const rows = number("rows");
        const from = number("from");

        if (
            before === undefined ||
            ![before, rows ?? 1, from ?? 1].every(
                (value) => Number.isSafeInteger(value) && value > 0,
            )
        ) {
            throw new HttpError(
                400,
                "before (an entry id), and rows or from, if given, must be positive whole numbers",
            );
        }

        const room = await app.room(id);

        try {
            return room.entriesBefore(before, { rows, from });
        } finally {
            app.releaseRoom(room);
        }
    })
    .get("/messages", async ({ app, id, url }) => {
        const before = url.searchParams.get("before");
        const limit = Number(url.searchParams.get("limit") ?? 50);

        if (
            (before !== null && !(Number.isSafeInteger(Number(before)) && Number(before) > 0)) ||
            !(Number.isSafeInteger(limit) && limit > 0 && limit <= 200)
        ) {
            throw new HttpError(
                400,
                "before is an entry id, and limit a whole number from 1 to 200, if given",
            );
        }

        const room = await app.room(id);

        try {
            const page = room.userMessages(before === null ? undefined : Number(before), limit);

            if (page === null) {
                throw new HttpError(409, "That page is gone: the session's context changed.");
            }

            return page;
        } finally {
            app.releaseRoom(room);
        }
    })
    .post("/upload", async ({ app, id, request, url, user }) => {
        if (Number(request.headers["content-length"] ?? 0) > MAX_UPLOAD) {
            throw new HttpError(413, "Files can be up to 50 MB");
        }

        await app.conversation(id);
        app.workspace.requireLocal(id);
        const name = safeName(url.searchParams.get("name") ?? "upload");
        const upload = await createUpload(
            app,
            id,
            `${Date.now().toString(36)}-${randomUUID()}-${name}`,
        );
        const received = createHash("sha256");
        let size = 0;
        let attachment: Attachment;
        let sha256: string;

        try {
            for await (const chunk of request) {
                size += chunk.length;

                if (size > MAX_UPLOAD) {
                    throw new HttpError(413, "Files can be up to 50 MB");
                }

                received.update(chunk);
                await upload.handle.writeFile(chunk);
            }

            sha256 = received.digest("hex");
            attachment = await upload.accept(
                user.id,
                { name, mime: uploadMime(name, request.headers["content-type"]), size },
                sha256,
            );
        } catch (error) {
            if (error instanceof HttpError || request.complete) {
                throw error;
            }

            throw new HttpError(400, "The upload stopped before it finished");
        } finally {
            await upload.close();
        }

        prepareModelImage({
            path: attachment.path,
            mime: attachment.mime,
            content: { size, sha256 },
        });

        return attachment;
    });

export async function conversationRoutes(
    api: ApiRequest,
    id: ConversationId,
    parts: string[],
): Promise<void> {
    const subParts = parts.slice(2);
    const path = subParts.length === 0 ? "/" : `/${subParts.join("/")}`;

    await convRouter.dispatch({ ...api, id }, api.request.method ?? "GET", path);
}
