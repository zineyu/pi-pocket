import { existsSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { AppError } from "@pi-pocket/shared";
import { openDatabase, type PocketDatabase } from "./db/index.ts";
import { handleError } from "./http/errors.ts";
import { csrfProtection } from "./http/middleware.ts";
import { createApiRoutes } from "./http/routes.ts";
import { WsHub, type WsHubOptions } from "./http/ws.ts";
import { SessionsService } from "./services/sessions.ts";
import { SettingsService } from "./services/settings.ts";

const CONTENT_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
};

export interface PocketServerOptions {
    dbPath: string;
    staticDir?: string;
    version?: string;
    ws?: WsHubOptions;
}

export interface PocketServer {
    readonly app: Hono;
    readonly db: PocketDatabase;
    readonly ws: WsHub;
    readonly settings: SettingsService;
    readonly sessions: SessionsService;
    listen(port: number, host?: string): Promise<{ port: number; host: string; url: string }>;
    close(): Promise<void>;
}

export function createPocketServer(options: PocketServerOptions): PocketServer {
    const version = options.version ?? "0.1.0";
    const db = openDatabase(options.dbPath);
    const ws = new WsHub(db.sqlite, options.ws);
    const settings = new SettingsService(db.sqlite, (next) => {
        ws.emit("settings.updated", { settings: next });
    });
    const sessions = new SessionsService(db.sqlite, (type, payload) => {
        ws.emit(type, payload);
    });

    const app = new Hono();

    app.onError(handleError);
    app.use("/api/*", csrfProtection);
    app.route("/api", createApiRoutes({ version, settings, sessions, ws }));
    app.all("/api/*", () => {
        throw new AppError("not_found", "API route not found");
    });

    if (options.staticDir !== undefined) {
        const root = resolve(options.staticDir);

        app.get("*", (c) => {
            const reqPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
            const candidate = resolve(root, reqPath);
            const safe = candidate === root || candidate.startsWith(`${root}/`);
            const file =
                safe && existsSync(candidate) && statSync(candidate).isFile()
                    ? candidate
                    : join(root, "index.html");

            if (!existsSync(file)) {
                throw new AppError("not_found", "Static asset not found");
            }

            const mime = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";

            return new Response(readFileSync(file), {
                status: 200,
                headers: { "content-type": mime },
            });
        });
    }

    let httpServer: ReturnType<typeof serve> | null = null;

    return {
        app,
        db,
        ws,
        settings,
        sessions,
        listen(port, host = "127.0.0.1") {
            return new Promise((resolveListen, rejectListen) => {
                httpServer = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
                    const addr = info as AddressInfo;

                    resolveListen({
                        port: addr.port,
                        host: addr.address,
                        url: `http://${addr.address}:${addr.port}`,
                    });
                });
                httpServer.once("error", rejectListen);
                ws.attach(httpServer);
            });
        },
        async close() {
            ws.close();

            if (httpServer !== null) {
                const closing = httpServer;

                httpServer = null;
                await new Promise<void>((resolveClose) => {
                    closing.close(() => resolveClose());
                });
            }

            db.close();
        },
    };
}
