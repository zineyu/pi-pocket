/** `/api/c/:id/browser`: the Browser panel. */
import type { ConversationId } from "@earendil-works/pi-durable";
import { arr, obj, opt, unknown } from "@earendil-works/pi-schema";
import { BrowserError } from "../browser/cdp.ts";
import { localServers } from "../browser/local-servers.ts";
import { normalizeUrl, REMOTE_FILES } from "../browser/urls.ts";
import { viewportFrom } from "../browser/viewport.ts";
import { HttpError } from "../kernel/errors.ts";
import { type ApiRequest, json } from "./io.ts";
import { ApiRouter } from "./router.ts";

type BrowserContext = ApiRequest & {
    id: ConversationId;
    key: number;
    /** Pi Pocket's own TCP port, left out of the local servers offered; none on a Unix socket. */
    port: number | undefined;
};

const ViewportBody = obj({ viewport: opt(unknown()) });
const NavigateBody = obj({ url: opt(unknown()), viewport: opt(unknown()) });
const InputBody = obj({ events: arr(unknown()) });

/** The browser's own failures (none installed, it crashed) are the person's to read, not a server error. */
function readable(error: unknown): never {
    if (error instanceof BrowserError) {
        throw new HttpError(409, error.message);
    }

    throw error;
}

function openPage(ctx: BrowserContext) {
    const page = ctx.app.browsers.page(ctx.key);

    if (page === undefined) {
        throw new HttpError(409, "Nothing is open in the browser.");
    }

    return page;
}

async function withOpenPage(
    ctx: BrowserContext,
    options: { restore?: boolean; viewport?: ReturnType<typeof viewportFrom> },
    run?: (
        page: NonNullable<ReturnType<BrowserContext["app"]["browsers"]["page"]>>,
    ) => Promise<unknown>,
) {
    await ctx.app.conversation(ctx.id);
    const viewport = "viewport" in options ? options.viewport : undefined;

    try {
        const page = await ctx.app.browsers.open(ctx.key, {
            wait: false,
            restore: options.restore ?? true,
            ...(viewport === undefined ? {} : { viewport }),
        });

        await run?.(page);

        return ctx.app.browsers.state(ctx.key);
    } catch (error) {
        readable(error);
    }
}

const browserRouter = new ApiRouter<BrowserContext>()
    .get("/", ({ app, key }) => app.browsers.state(key))
    .get("/frame", async ({ app, key, response, url }) => {
        const page = app.browsers.page(key);

        if (page === undefined) {
            response.writeHead(204, { "cache-control": "no-store", "x-closed": "1" });
            response.end();

            return;
        }

        const gone = new AbortController();

        response.on("close", () => gone.abort());
        const frame = await page.frame(
            Number(url.searchParams.get("after") ?? 0) || 0,
            gone.signal,
        );

        if (response.destroyed) {
            return;
        }

        if (frame === undefined) {
            response.writeHead(204, { "cache-control": "no-store" });
            response.end();

            return;
        }

        response.writeHead(200, {
            "content-type": "image/jpeg",
            "content-length": String(frame.data.length),
            "cache-control": "no-store",
            "x-seq": String(frame.seq),
            "x-width": String(frame.width),
            "x-height": String(frame.height),
        });
        response.end(frame.data);
    })
    .get("/console", ({ app, key }) => ({ entries: app.browsers.page(key)?.logs() ?? [] }))
    .get("/servers", async ({ port }) => ({
        servers: await localServers(port === undefined ? [] : [port]),
    }))
    .post("/input", { body: InputBody }, async (ctx) => {
        await ctx.app.conversation(ctx.id);
        await openPage(ctx).input(ctx.body.events.slice(0, 200)).catch(readable);

        return { ok: true };
    })
    .post("/stop", async (ctx) => {
        await ctx.app.conversation(ctx.id);
        await openPage(ctx).stop().catch(readable);

        return ctx.app.browsers.state(ctx.key);
    })
    .post("/clear", async (ctx) => {
        await ctx.app.conversation(ctx.id);
        openPage(ctx).clearLogs();

        return ctx.app.browsers.state(ctx.key);
    })
    .post("/open", { body: ViewportBody }, (ctx) =>
        withOpenPage(ctx, { viewport: viewportFrom(ctx.body.viewport) }),
    )
    .post("/navigate", { body: NavigateBody }, async (ctx) => {
        const cwd = ctx.app.cwdOf(ctx.id);
        const target = normalizeUrl(String(ctx.body.url ?? ""), { trusted: true, cwd });

        if (target === undefined) {
            throw new HttpError(
                400,
                "That is not an address: try localhost:5173, example.com, or a file path.",
            );
        }

        if (target.startsWith("file:") && ctx.app.workspaceScheme(cwd) !== undefined) {
            throw new HttpError(400, REMOTE_FILES);
        }

        let navError: string | undefined;
        const state = await withOpenPage(
            ctx,
            { restore: false, viewport: viewportFrom(ctx.body.viewport) },
            async (page) => {
                navError = (await page.navigate(target, { wait: false })).error;
            },
        );

        return { ...state, ...(navError === undefined ? {} : { error: navError }) };
    })
    .post("/back", { body: ViewportBody }, (ctx) =>
        withOpenPage(ctx, { viewport: viewportFrom(ctx.body.viewport) }, (p) =>
            p.go(-1, { wait: false }),
        ),
    )
    .post("/forward", { body: ViewportBody }, (ctx) =>
        withOpenPage(ctx, { viewport: viewportFrom(ctx.body.viewport) }, (p) =>
            p.go(1, { wait: false }),
        ),
    )
    .post("/reload", { body: ViewportBody }, (ctx) =>
        withOpenPage(ctx, { viewport: viewportFrom(ctx.body.viewport) }, (p) =>
            p.reload({ wait: false }),
        ),
    )
    .post("/viewport", { body: ViewportBody }, (ctx) => {
        const viewport = viewportFrom(ctx.body.viewport);

        if (viewport === undefined) {
            throw new HttpError(400, "Say mobile, tablet, desktop, or a size such as 1024x768.");
        }

        return withOpenPage(ctx, { viewport }, (p) => p.setViewport(viewport));
    });

/**
 * The Browser panel: the conversation's page as frames, its console, and what people do to it. Everyone who can see
 * the conversation watches; using the page takes what steering Pi takes, as the browser reaches what this machine
 * reaches. The addresses people open show in the chat. Only the owner opens files on this machine from the address
 * bar (Pi opens them with its own tool), and only the owner gets the list of servers running here.
 */
export async function browserRoutes(
    api: ApiRequest,
    id: ConversationId,
    action: string | undefined,
    /** Pi Pocket's own TCP port, left out of the local servers offered; none on a Unix socket. */
    port: number | undefined,
): Promise<void> {
    const { app, request, response } = api;
    const method = request.method ?? "GET";

    if (!app.browserOn()) {
        throw new HttpError(404, "The browser is off. The owner turns it on in Extensions.");
    }

    if (app.isIsolatedConversation(id)) {
        const problem = "The host browser is not available in an isolated sandbox.";

        if (method === "GET") {
            if (action === undefined) {
                return json(response, 200, { available: false, open: false, problem });
            }

            if (action === "frame") {
                response.writeHead(204, { "cache-control": "no-store", "x-closed": "1" });
                response.end();

                return;
            }

            if (action === "console") {
                return json(response, 200, { entries: [] });
            }

            if (action === "servers") {
                return json(response, 200, { servers: [] });
            }
        }

        throw new HttpError(403, problem);
    }

    const path = action === undefined ? "/" : `/${action}`;

    await browserRouter.dispatch(
        { ...api, id, key: Number(id), port },
        method,
        path,
        "Unknown browser route",
    );
}
