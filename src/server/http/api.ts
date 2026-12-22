/**
 * `/api`: the routes the web app calls. Each needs a signed-in person, and each but a GET needs the `X-Pocket` header,
 * which a form on another site cannot send. A conversation's routes are in `conversation-routes.ts`.
 */
import { readdirSync, statSync } from "node:fs";
import { access } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import QRCode from "qrcode";
import { MAX_PEEKS } from "../app.ts";
import { MAX_SEEN_ITEMS } from "../seen.ts";
import {
    type Auth,
    COOKIE,
    clearAuthCookie,
    origin,
    parseCookies,
    SIGN_IN_LINK_MS,
} from "../auth.ts";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import { desktopTheme, wallpaperFile } from "../omarchy.ts";
import { runningBoard, runningNow } from "../running.ts";
import { serveImage } from "./assets.ts";
import { browserRoutes } from "./browser-routes.ts";
import { conversationRoutes } from "./conversation-routes.ts";
import { createEventStreams, keptPart } from "./events.ts";
import { extensionRoute } from "./extension-routes.ts";
import { isIconColors, storeIconColors } from "../icon-store.ts";
import { type ApiRequest, conversationId, type HttpOptions, json, readJson } from "./io.ts";
import { pushRoutes } from "./push-routes.ts";
import { ApiRouter } from "./router.ts";

/** This machine's non-internal IPv4 addresses, for invite links other devices on its networks can open. */
function lanAddresses(): string[] {
    return Object.values(networkInterfaces())
        .flat()
        .filter((net) => net !== undefined && net.family === "IPv4" && !net.internal)
        .map((net) => net!.address);
}

/**
 * The machine's drive roots on Windows (`C:\`, `R:\`, …), for the folder picker. Probed off the
 * main thread with a bounded timeout so an unreachable mapped network drive can never freeze the
 * server, and refreshed in the background at most once a minute. Empty on other platforms.
 */
const DRIVE_PROBE_TIMEOUT_MS = 1_500;
const DRIVE_CACHE_TTL_MS = 60_000;
let cachedDrives: { at: number; roots: string[] } | undefined;
let refreshingDrives: Promise<string[]> | undefined;

async function defaultDriveExists(path: string): Promise<boolean> {
    try {
        await access(path);

        return true;
    } catch {
        return false;
    }
}

export async function probeWindowsDrives(
    platform: NodeJS.Platform = process.platform,
    exists: (path: string) => Promise<boolean> | boolean = defaultDriveExists,
    timeoutMs: number = DRIVE_PROBE_TIMEOUT_MS,
): Promise<string[]> {
    if (platform !== "win32") {
        return [];
    }

    const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((letter) => `${letter}:\\`);
    const checks = await Promise.all(
        letters.map(async (root) => {
            let timer: ReturnType<typeof setTimeout> | undefined;

            try {
                const probe = Promise.resolve()
                    .then(() => exists(root))
                    .catch(() => false);
                const timed = new Promise<boolean>((resolve) => {
                    timer = setTimeout(() => resolve(false), timeoutMs);
                    timer.unref?.();
                });

                return (await Promise.race([probe, timed])) ? root : undefined;
            } finally {
                if (timer !== undefined) {
                    clearTimeout(timer);
                }
            }
        }),
    );

    return checks.filter((root): root is string => root !== undefined);
}

function refreshWindowsDrives(): Promise<string[]> {
    if (refreshingDrives === undefined) {
        const pending = probeWindowsDrives().then((roots) => {
            cachedDrives = { at: Date.now(), roots };

            return roots;
        });

        refreshingDrives = pending;
        pending
            .catch(() => {})
            .finally(() => {
                if (refreshingDrives === pending) {
                    refreshingDrives = undefined;
                }
            });
    }

    return refreshingDrives;
}

async function windowsDrives(): Promise<string[]> {
    if (process.platform !== "win32") {
        return [];
    }

    if (cachedDrives === undefined) {
        return refreshWindowsDrives();
    }

    if (Date.now() - cachedDrives.at > DRIVE_CACHE_TTL_MS) {
        void refreshWindowsDrives();
    }

    return cachedDrives.roots;
}

type ApiContext = ApiRequest & { parts: string[] };

const OK = { ok: true };

/** The `/api` routes. Each HTTP handler makes its own, and its event streams live as long as it does. */
export function createApi(options: HttpOptions, auth: Auth) {
    const { app } = options;
    const { events, poll } = createEventStreams(app);
    const router = new ApiRouter<ApiContext>();

    router
        .get("/events", ({ request, response, url, user }) => events(request, response, url, user))
        .get("/poll", ({ request, response, url, user }) => poll(request, response, url, user))
        .get("/me", ({ user }) => app.hello(user))
        .post("/me", async ({ request, user }) => {
            const body = await readJson<{ name?: string }>(request);
            const name = String(body.name ?? "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 40);

            if (name === "") {
                throw new HttpError(400, "Name is empty");
            }

            app.rename(user, name);

            return OK;
        })
        .get("/folder-favorites", ({ user }) => app.folderFavorites.list(user))
        .post("/folder-favorites", async ({ request, user }) => {
            await app.folderFavorites.set(user, await readJson(request));

            return OK;
        })
        .post("/logout", ({ request, response, user }) => {
            auth.endBrowserPush(user, request);
            clearAuthCookie(response);

            return OK;
        })
        .post("/visibility", async ({ request, user }) => {
            const body = await readJson<{ tab?: unknown; visible?: unknown }>(request);

            app.setVisible(user, String(body.tab ?? ""), body.visible !== false);

            return OK;
        })
        .post("/peeks", async ({ request, user }) => {
            const body = await readJson<{ connection?: unknown; ids?: unknown; seq?: unknown }>(
                request,
            );

            if (!Array.isArray(body.ids)) {
                throw new HttpError(400, "ids must be a list of session ids");
            }

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            app.setPeeks(
                user,
                String(body.connection ?? ""),
                body.ids.slice(0, MAX_PEEKS).map((id) => conversationId(String(id))),
                body.seq as number | undefined,
            );

            return OK;
        })
        .post("/seen", async ({ request, user }) => {
            const body = await readJson<{ items?: unknown }>(request);

            if (!Array.isArray(body.items) || body.items.length > MAX_SEEN_ITEMS) {
                throw new HttpError(
                    400,
                    `items must be a list of at most ${MAX_SEEN_ITEMS} looks, each with a session id and a time`,
                );
            }

            const looks = body.items.flatMap((item: unknown) => {
                const { id, at } = (item ?? {}) as { id?: unknown; at?: unknown };

                return Number.isSafeInteger(id) &&
                    (id as number) >= 0 &&
                    Number.isSafeInteger(at) &&
                    (at as number) >= 0
                    ? [{ id: id as number, at: at as number }]
                    : [];
            });

            app.seen.add(user, looks);

            return OK;
        })
        .post("/switch", async ({ request, user }) => {
            const body = await readJson<{
                connection?: unknown;
                c?: unknown;
                have?: unknown;
                seq?: unknown;
            }>(request);

            if (!Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            const switched = app.switchTo(
                user,
                String(body.connection ?? ""),
                body.c === null || body.c === undefined
                    ? undefined
                    : conversationId(String(body.c)),
                keptPart(typeof body.have === "string" ? body.have : null),
                body.seq as number,
            );

            if (!switched) {
                throw new HttpError(409, "This connection is not open");
            }

            return OK;
        })
        .get("/subagents", ({ user }) => app.subagents(user))
        .post("/subagents", async ({ request, user }) => {
            const body = await readJson<{ connection?: unknown; on?: unknown; seq?: unknown }>(
                request,
            );

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            app.setBoard(
                user,
                String(body.connection ?? ""),
                body.on === true,
                body.seq as number | undefined,
            );

            return OK;
        })
        .post("/pip", async ({ request, user }) => {
            const body = await readJson<{ connection?: unknown; on?: unknown; seq?: unknown }>(
                request,
            );

            if (body.seq !== undefined && !Number.isSafeInteger(body.seq)) {
                throw new HttpError(400, "seq must be a whole number");
            }

            await app.setPip(
                user,
                String(body.connection ?? ""),
                body.on === true,
                body.seq as number | undefined,
            );

            return { pip: app.pip.state(user) };
        })
        .post("/pip/ask", async ({ request, user }) => {
            const body = await readJson<{ text?: unknown; requestId?: unknown }>(request);

            return app.assistantTurns.ask(user, body.text, body.requestId);
        })
        .get("/pip/turns/:turn", async ({ response, url, user, params }) => {
            const turn = /^\d{1,16}$/.test(params.turn!) ? Number(params.turn) : NaN;
            const have = Number(url.searchParams.get("have") ?? 0);
            const gone = new AbortController();

            if (!Number.isSafeInteger(turn) || turn <= 0) {
                throw new HttpError(404, "No such turn");
            }

            response.on("close", () => gone.abort());

            const snapshot = await app.assistantTurns.wait(
                user,
                turn,
                Number.isSafeInteger(have) && have > 0 ? have : 0,
                (url.searchParams.get("v") ?? "").slice(0, 32),
                url.searchParams.get("visible") === "1",
                gone.signal,
            );

            return response.destroyed || response.writableEnded ? undefined : snapshot;
        })
        .get("/hooks", ({ user }) => app.commands.hooks(user))
        .post("/hooks", async ({ request, user }) =>
            app.commands.addHook(user, await readJson(request)),
        )
        .post("/hooks/:id/rotate", ({ user, params }) => app.hooks.rotate(user, params.id!))
        .post("/hooks/:id/remove", async ({ user, params }) => {
            await app.commands.removeHook(user, params.id!);

            return OK;
        })
        .post("/hooks/:id", async ({ request, user, params }) => {
            const body = await readJson<{ instructions?: unknown }>(request);

            return app.hooks.update(user, params.id!, body.instructions);
        })
        .post("/repo-watches/:id/remove", async ({ user, params }) => {
            await app.repoWatches.remove(user, params.id!);

            return OK;
        })
        .post("/repo-watches/:id/anyone", async ({ request, user, params }) => {
            const body = await readJson<{ anyone?: unknown }>(request);

            if (typeof body.anyone !== "boolean") {
                throw new HttpError(400, "anyone must be true or false");
            }

            await app.repoWatches.setAnyone(user, params.id!, body.anyone);

            return OK;
        })
        .all("/push", (ctx) => pushRoutes(ctx, undefined))
        .all("/push/:action", (ctx) => pushRoutes(ctx, ctx.params.action))
        .get("/theme", async () => {
            const theme = await desktopTheme();

            return { theme: theme === null ? null : { ...theme, wallpaper: theme.wallpaper } };
        })
        .get("/theme/wallpaper", async ({ request, response }) => {
            const file = await wallpaperFile();

            if (file === undefined) {
                throw new HttpError(404, "No wallpaper");
            }

            return serveImage(request, response, file);
        })
        .put("/app-icon", async ({ request }) => {
            const { colors } = await readJson<{ colors?: unknown }>(request);

            if (!isIconColors(colors)) {
                throw new HttpError(400, "Colors are five hex colors joined by dots");
            }

            storeIconColors(app.dataDir, colors);

            return OK;
        })
        .get("/themes", () => ({ themes: app.themes.list(true) }))
        .put("/themes/default", async ({ request, user }) => {
            await app.setThemeDefault(
                user,
                (await readJson<{ default?: unknown }>(request)).default,
            );

            return OK;
        })
        .post("/themes/duplicate", async ({ request }) => {
            const body = await readJson<{ from?: unknown; name?: unknown; colors?: unknown }>(
                request,
            );

            if (typeof body.from !== "string") {
                throw new HttpError(400, "Say which theme or colors to copy");
            }

            return { id: await app.themes.duplicate(body.from, body.name, body.colors === true) };
        })
        .put("/themes/:id/fonts", async ({ request, params }) => {
            app.themes.setFonts(
                params.id!,
                await readJson<{ sans?: unknown; mono?: unknown; ligatures?: unknown }>(request),
            );

            return OK;
        })
        .get("/themes/:id/edit", ({ params }) => app.themes.edit(params.id!))
        .delete("/themes/:id", ({ params }) => {
            app.themes.remove(params.id!);

            return OK;
        })
        .get("/running/board", ({ user }) => runningBoard(app, user))
        .get("/running", ({ user }) => runningNow(app, user))
        .get("/usage", () => app.usageSnapshot())
        .post("/usage/refresh", async ({ request }) => {
            const body = await readJson<{ provider?: unknown }>(request);
            const provider =
                typeof body.provider === "string" && body.provider.trim() !== ""
                    ? body.provider.trim()
                    : undefined;

            return app.refreshUsage(provider);
        })
        .get("/spend", () => app.spend.summary())
        .post("/spend", async ({ request, user }) => {
            const body = await readJson<{ session?: unknown; budget?: unknown }>(request);

            if (body.session === undefined) {
                throw new HttpError(400, "Say which session");
            }

            await app.spend.setSessionBudget(
                user,
                conversationId(String(body.session)),
                body.budget,
            );

            return app.spend.summary();
        })
        .get("/sessions", () => app.sessions())
        .post("/sessions", async ({ request, user }) =>
            app.commands.createSession(
                user,
                await readJson<{ cwd?: string; title?: string; worktree?: unknown }>(request),
            ),
        )
        .post("/sessions/:id", async ({ request, user, params }) => {
            const { repeating } = await app.commands.updateSession(
                conversationId(params.id!),
                user,
                await readJson<{ title?: string; archived?: boolean }>(request),
            );

            return { ok: true, repeating };
        })
        .get("/artifacts", ({ user }) => app.artifactOverview(user))
        .get("/pi-sessions", ({ url, user }) =>
            app.piSessions.list(user, url.searchParams.get("q") ?? ""),
        )
        .get("/pi-sessions/preview", ({ url, user }) =>
            app.piSessions.preview(user, url.searchParams.get("path") ?? ""),
        )
        .post("/pi-sessions/continue", async ({ request, user }) => {
            const body = await readJson<{ path?: unknown }>(request);

            if (typeof body.path !== "string") {
                throw new HttpError(400, "path is required");
            }

            return app.commands.continuePiSession(user, body.path);
        })
        .all("/c/:id/browser", (ctx) => {
            const id = conversationId(ctx.params.id!);

            app.requireSee(ctx.user, id);

            return browserRoutes(
                ctx,
                id,
                undefined,
                "port" in options.listen ? options.listen.port : undefined,
            );
        })
        .all("/c/:id/browser/:action", (ctx) => {
            const id = conversationId(ctx.params.id!);

            app.requireSee(ctx.user, id);

            return browserRoutes(
                ctx,
                id,
                ctx.params.action,
                "port" in options.listen ? options.listen.port : undefined,
            );
        })
        .all("/c/:id/*", (ctx) => {
            const id = conversationId(ctx.params.id!);

            app.requireSee(ctx.user, id);

            return conversationRoutes(ctx, id, ctx.parts);
        })
        .post("/approvals/*", async ({ request, user, parts }) => {
            if (parts[1] === undefined) {
                throw new HttpError(404, "Unknown API route");
            }

            const body = await readJson<{
                allow?: boolean;
                values?: unknown;
                source?: unknown;
                device?: unknown;
            }>(request);

            if (body.source === "push") {
                auth.requirePushDevice(user, request, body.device);
            } else if (body.source !== "app" && parseCookies(request.headers.cookie)[COOKIE]) {
                // Older workers send only { allow }. Never mistake one for an in-app decision.
                throw new HttpError(409, "Reload Pi Pocket to answer this approval.");
            }

            if (
                !(await app.answerApproval(
                    parts.slice(1).join("/"),
                    body.allow === true,
                    user,
                    body.values,
                ))
            ) {
                throw new HttpError(404, "That approval is no longer pending");
            }

            return OK;
        })
        .get("/fs", async ({ url }) => {
            const requested = url.searchParams.get("path") || "~";
            const path = app.workspace.checkDirectory(requested);
            const showHidden = url.searchParams.get("hidden") === "1";
            const dirs: { name: string; path: string }[] = [];
            let entries;

            try {
                entries = readdirSync(path, { withFileTypes: true });
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;

                if (code === "EACCES" || code === "EPERM") {
                    throw new HttpError(403, `Pi Pocket cannot read ${path}.`);
                }

                throw error;
            }

            for (const entry of entries) {
                if (!showHidden && entry.name.startsWith(".")) {
                    continue;
                }

                let isDir = entry.isDirectory();

                if (entry.isSymbolicLink()) {
                    try {
                        isDir = statSync(join(path, entry.name)).isDirectory();
                    } catch {
                        isDir = false;
                    }
                }

                if (isDir) {
                    dirs.push({ name: entry.name, path: join(path, entry.name) });
                }
            }

            dirs.sort((a, b) => a.name.localeCompare(b.name));
            const local = app
                .sessions()
                .map((session) => session.cwd)
                .filter((cwd) => app.workspaceScheme(cwd) === undefined);

            return {
                path,
                parent: dirname(path) === path ? null : dirname(path),
                home: homedir(),
                dirs: dirs.slice(0, 1000),
                recent: [...new Set(local)].slice(0, 8),
                drives: await windowsDrives(),
            };
        })
        .post("/fs", async ({ request, user }) => {
            const body = await readJson<{ path?: unknown }>(request);

            if (typeof body.path !== "string") {
                throw new HttpError(400, "Name the folder to make.");
            }

            return { path: app.workspace.makeFolder(user, body.path) };
        })
        .post("/settings", async ({ request, user }) => {
            const body = await readJson<{
                defaultModel?: unknown;
                pipCompactAt?: unknown;
                subagentModels?: unknown;
                limitWaitHours?: unknown;
                classifierModel?: unknown;
            }>(request);

            // One at a time: a second that fails must not leave the first changed.
            if (
                [
                    body.defaultModel,
                    body.pipCompactAt,
                    body.subagentModels,
                    body.limitWaitHours,
                    body.classifierModel,
                ].filter((value) => value !== undefined).length > 1
            ) {
                throw new HttpError(400, "Change one setting at a time.");
            }

            if (body.subagentModels !== undefined) {
                await app.setSubagentModels(user, body.subagentModels);
            }

            if (body.classifierModel !== undefined) {
                await app.setClassifierModel(user, body.classifierModel);
            }

            if (body.pipCompactAt !== undefined) {
                await app.setPipCompactAt(user, body.pipCompactAt);
            }

            if (body.limitWaitHours !== undefined) {
                await app.setLimitWaitHours(user, body.limitWaitHours);
            }

            if (body.defaultModel !== undefined) {
                await app.setDefaultModel(user, body.defaultModel);
            }

            return OK;
        })
        .get("/classifier-models", ({ user }) => app.classifierModels(user))
        .get("/classifier/local", ({ user }) => app.localClassifierStatus(user))
        .post("/classifier/local/setup", ({ user }) => app.setupLocalClassifier(user))
        .delete("/classifier/local", ({ user }) => app.removeLocalClassifier(user))
        .post("/subagent-models", async ({ request, user }) => {
            const body = await readJson<{ model?: unknown; allowed?: unknown }>(request);

            return {
                subagentModels: await app.allowSubagentModel(user, body.model, body.allowed),
            };
        })
        .post("/model-auto-compact", async ({ request, user }) => {
            const body = await readJson<{ model?: unknown; tokens?: unknown }>(request);

            return {
                modelAutoCompactAt: await app.setModelAutoCompactAt(user, body.model, body.tokens),
            };
        })
        .all("/x/*", (ctx) => {
            if (ctx.parts[1] === undefined) {
                throw new HttpError(404, "Unknown API route");
            }

            return extensionRoute(ctx, ctx.parts.slice(1));
        })
        .post("/guard/model", async ({ user }) => {
            await app.setupGuardModel(user);

            return app.extensions(user);
        })
        .get("/extension-settings/:name", ({ user, params }) =>
            app.extensionSettings(user, params.name!),
        )
        .put("/extension-settings/:name", async ({ request, user, params }) =>
            app.setExtensionSettings(user, params.name!, await readJson(request)),
        )
        .get("/extensions", ({ user }) => app.extensions(user))
        .post("/extensions/:name/reload", async ({ user, params }) => {
            await app.reloadExtension(params.name!);

            return app.extensions(user);
        })
        .post("/extensions/:name", async ({ request, user, params }) => {
            const body = await readJson<{ enabled?: unknown }>(request);

            if (typeof body.enabled !== "boolean") {
                throw new HttpError(400, "enabled must be true or false");
            }

            await app.setExtensionEnabled(user, params.name!, body.enabled);

            return app.extensions(user);
        })
        .post("/models/refresh", () => app.providers.modelRefresh.refresh())
        .get("/custom-providers", () => app.customProviders.list())
        .post("/custom-providers/discover", async ({ request }) => ({
            models: await app.customProviders.discover(await readJson(request)),
        }))
        .post("/custom-providers", async ({ request }) =>
            app.customProviders.create(await readJson(request)),
        )
        .put("/custom-providers/:id", async ({ request, params }) =>
            app.customProviders.update(params.id!, await readJson(request)),
        )
        .delete("/custom-providers/:id", async ({ params }) => {
            await app.customProviders.remove(params.id!);

            return OK;
        })
        .get("/providers", async () => {
            await app.providers.checkAll(3_000);

            return app.providers.list(true);
        })
        .post("/providers/:id/login", async ({ request, user, params }) => {
            const body = await readJson<{ type?: string }>(request);

            return {
                flowId: app.providers.startLogin(
                    user,
                    params.id!,
                    body.type === "oauth" ? "oauth" : "api_key",
                ),
            };
        })
        .post("/providers/:id/logout", async ({ params }) => {
            await app.providers.logout(params.id!);

            return OK;
        })
        .post("/auth/:flow/cancel", ({ user, params }) => {
            app.providers.cancelLogin(user, params.flow!);

            return OK;
        })
        .post("/auth/:flow/:prompt", async ({ request, user, params }) => {
            const body = await readJson<{ value?: string; cancel?: boolean }>(request);

            app.providers.answerLogin(
                user,
                params.flow!,
                params.prompt!,
                body.cancel === true ? undefined : String(body.value ?? ""),
            );

            return OK;
        })
        .post("/invite/cancel", async ({ request }) => {
            const body = (await readJson(request)) as { code?: unknown };

            if (typeof body.code !== "string") {
                throw new HttpError(400, "Say which invite.");
            }

            auth.cancelInvite(body.code);

            return OK;
        })
        .post("/invite", async ({ request }) => {
            const invite = auth.createInvite();
            const here = origin(request);
            const loopback = /^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(
                here,
            );
            const { listen } = options;
            const lan =
                "port" in listen && loopback && (listen.host === "0.0.0.0" || listen.host === "::")
                    ? lanAddresses().map((address) => `http://${address}:${listen.port}`)
                    : [];
            const tunnel = loopback ? app.access?.url : undefined;
            const base = tunnel ?? lan[0] ?? here;
            const link = `${base}/join/${invite.code}`;
            const svg = await QRCode.toString(link, {
                type: "svg",
                margin: 1,
                color: { dark: "#000000", light: "#ffffff" },
            }).catch((error: unknown) => {
                auth.cancelInvite(invite.code);

                throw error;
            });

            return {
                ...invite,
                url: link,
                svg,
                alternatives: (tunnel === undefined ? lan.slice(1) : lan).map(
                    (address) => `${address}/join/${invite.code}`,
                ),
                local: loopback && lan.length === 0 && tunnel === undefined,
                ...(app.access === undefined ? {} : { access: app.access }),
            };
        })
        .post("/sign-in-link", () => ({
            path: `/login?once=${auth.createSignInLink()}`,
            expiresInMs: SIGN_IN_LINK_MS,
        }))
        .post("/restart", ({ response }) => {
            if (!app.supervised) {
                throw new HttpError(
                    409,
                    "Start Pi Pocket with bin/pi-pocket.js to restart from the app.",
                );
            }

            json(response, 200, OK);
            setTimeout(() => options.restart(), 100);
        });

    const requireUser = (request: IncomingMessage): User => {
        const user = auth.user(request);

        if (user === undefined) {
            throw new HttpError(401, "Sign in first");
        }

        return user;
    };

    return async (
        request: IncomingMessage,
        response: ServerResponse,
        url: URL,
        parts: string[],
    ): Promise<void> => {
        const method = request.method ?? "GET";
        const user = requireUser(request);

        if (method !== "GET" && request.headers["x-pocket"] !== "1") {
            throw new HttpError(403, "Missing X-Pocket header");
        }

        const path = parts.length === 0 ? "/" : `/${parts.join("/")}`;

        await router.dispatch({ app, request, response, url, user, parts }, method, path);
    };
}
