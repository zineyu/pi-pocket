/**
 * The HTTP server's one request handler: the API (`http/api.ts`), artifacts, the sign-in pages, extensions' browser
 * modules and public pages, and the web app's own files. Each part lives in `http/`; this file routes a request to it and turns what it
 * throws into an answer.
 */
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, normalize, sep } from "node:path";
import { Auth } from "../kernel/auth.ts";
import { helloUser } from "../kernel/config.ts";
import { describe, HttpError } from "../kernel/errors.ts";
import { createApi } from "./api.ts";
import { httpStatusFor } from "./errors.ts";
import { artifact, artifactErrorPage } from "./artifact-routes.ts";
import { appleTouchIcon, iconAddress, iconRoute, manifestFor } from "./icon-routes.ts";
import { extensionFile } from "./extension-routes.ts";
import { hookRoute } from "./hook-routes.ts";
import {
    KATEX_CSS,
    KATEX_FONT,
    katexFont,
    serveApp,
    serveFile,
    SHARED,
    VENDOR,
    WEB,
} from "./assets.ts";
import { type HttpOptions, json } from "./io.ts";
import { login, sharePage } from "./sign-in.ts";
import { themeFile } from "./theme-routes.ts";

/** The version of the app bridge the web app speaks (`web/host.js`). */
const BRIDGE_VERSION = 1;

/**
 * Who is signed in, and this server's build, for the app page (`serveApp`): the same `user` a hello sends, so the tab
 * can check a session the device kept (`usable`) before `/api/me` answers. Absent when signed out or caching is off.
 */
function pageFacts(
    request: IncomingMessage,
    auth: Auth,
    app: HttpOptions["app"],
): { user: ReturnType<typeof helloUser>; build: string } | undefined {
    const user = auth.user(request);

    return user === undefined || process.env.PI_POCKET_SESSION_CACHE === "off"
        ? undefined
        : { user: helloUser(user), build: app.build };
}

export function createHandler(options: HttpOptions) {
    const { app } = options;
    const auth = new Auth(app.config, app.pushStore);
    const api = createApi(options, auth);

    return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
        const url = new URL(request.url ?? "/", "http://pocket.local");

        try {
            let path: string;

            try {
                path = decodeURIComponent(url.pathname);
            } catch {
                throw new HttpError(400, "Bad path");
            }

            const parts = path.split("/").filter((part) => part !== "");

            response.setHeader("x-content-type-options", "nosniff");

            // What an embedder (an app that shows Pi Pocket) asks before it signs in: that this is
            // Pi Pocket, and which version of the app bridge its page speaks (`web/host.js`). No
            // version of Pi Pocket, ever.
            if (path === "/api/pocket/info" && request.method === "GET") {
                return json(response, 200, { name: "pi-pocket", bridge: BRIDGE_VERSION });
            }

            if (parts[0] === "api") {
                return await api(request, response, url, parts.slice(1));
            }

            // Webhooks: posts from other services, let in by the hook's secret, not by a sign-in.
            if (parts[0] === "hook" && parts[1] !== undefined) {
                return await hookRoute(app, request, response, parts[1], parts[2]);
            }

            if (parts[0] === "a") {
                return await artifact(
                    app,
                    response,
                    parts.slice(1),
                    auth.user(request),
                    url.searchParams,
                );
            }

            // An extension module's browser module, for the people it is for (`extension-web.ts`).
            if (parts[0] === "x" && parts[1] !== undefined) {
                return extensionFile(app, request, response, parts.slice(1), auth.user(request));
            }

            // A theme's files, for everyone signed in (`themes.ts`): not the folders under web/themes/ as they are.
            if (parts[0] === "themes") {
                return themeFile(app, request, response, parts.slice(1), auth.user(request));
            }

            if (
                parts[0] === "shared" &&
                parts[1] !== undefined &&
                parts.length === 2 &&
                /^[A-Za-z0-9._-]+\.js$/.test(parts[1])
            ) {
                return await serveFile(
                    request,
                    response,
                    join(SHARED, parts[1]),
                    "text/javascript; charset=utf-8",
                );
            }

            if (parts[0] === "vendor" && parts[1] !== undefined && VENDOR[parts[1]] !== undefined) {
                return await serveFile(
                    request,
                    response,
                    VENDOR[parts[1]]!,
                    "text/javascript; charset=utf-8",
                );
            }

            // The app icon in chosen colors, for the home screen (`web/app-icon.js`): a fetch by the phone, no sign-in.
            if (parts.length === 1 && parts[0] === "app-icon.png") {
                return iconRoute(request, response, url);
            }

            // The icon a phone fetches itself, in the owner's colors (`icon-store.ts`).
            if (
                parts.length === 1 &&
                parts[0] === "apple-touch-icon.png" &&
                (request.method === "GET" || request.method === "HEAD") &&
                appleTouchIcon(request, response, app.dataDir)
            ) {
                return;
            }

            // The manifest, with the icons of the colors this browser chose when it has chosen (`http/icon-route.ts`).
            if (
                parts.length === 1 &&
                parts[0] === "manifest.webmanifest" &&
                request.method === "GET"
            ) {
                const body = manifestFor(
                    request,
                    readFileSync(join(WEB, "manifest.webmanifest"), "utf8"),
                    app.dataDir,
                );

                if (body !== null) {
                    response.writeHead(200, {
                        "content-type": "application/manifest+json",
                        "cache-control": "no-cache",
                    });

                    return void response.end(body);
                }
            }

            if (parts[0] === "vendor" && parts[1] === "katex.css" && parts.length === 2) {
                return await serveFile(request, response, KATEX_CSS, "text/css; charset=utf-8");
            }

            // Only the names the stylesheet asks for: nothing else under the package is reachable.
            if (
                parts[0] === "vendor" &&
                parts[1] === "fonts" &&
                parts.length === 3 &&
                KATEX_FONT.test(parts[2]!)
            ) {
                return await serveFile(request, response, katexFont(parts[2]!), "font/woff2");
            }

            if (parts[0] === "login" && (request.method === "GET" || request.method === "POST")) {
                return await login(auth, request, response, url);
            }

            // Shares from other apps go to the service worker (web/sw.js). One that reaches the server came before the
            // worker was installed on this device; nothing here knows where it should go.
            if (parts[0] === "share" && request.method === "POST") {
                return sharePage(response);
            }

            // The web app: index.html for app routes, files from web/ otherwise. Who is signed in, and this
            // server's build, go in the page (`serveApp`): the tab checks a session the device kept before `/api/me`.
            if (parts.length === 0 || parts[0] === "s") {
                return serveApp(
                    response,
                    iconAddress(request, app.dataDir),
                    pageFacts(request, auth, app),
                );
            }

            const file = normalize(join(WEB, ...parts));

            if (!file.startsWith(WEB + sep)) {
                throw new HttpError(404, "Not found");
            }

            if (file === join(WEB, "index.html")) {
                return serveApp(
                    response,
                    iconAddress(request, app.dataDir),
                    pageFacts(request, auth, app),
                );
            }

            return await serveFile(request, response, file);
        } catch (error) {
            const status = httpStatusFor(error);

            if (status === 500) {
                console.error(error);
            }

            if (response.headersSent) {
                response.end();

                return;
            }

            const first = url.pathname.split("/")[1];

            if (first === "a" && artifactErrorPage(request, response, status, describe(error))) {
                return;
            }

            json(response, status, {
                error: describe(error),
            });
        }
    };
}
