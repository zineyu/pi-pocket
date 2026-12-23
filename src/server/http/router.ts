/**
 * Declarative HTTP routing backed by Hono's `SmartRouter` (`RegExpRouter` + `LinearRouter`).
 * Handlers receive the decoded route params (plus optional validated `body` and `query`) and may return a JSON value
 * (sent as 200 JSON) or write to `response` directly for streaming, images, and downloads.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { JsonSchema, Static } from "@earendil-works/pi-schema";
import { LinearRouter } from "hono/router/linear-router";
import { RegExpRouter } from "hono/router/reg-exp-router";
import { SmartRouter } from "hono/router/smart-router";
import { HttpError } from "../kernel/errors.ts";
import { compileParser } from "../kernel/validate.ts";
import { json, readJson } from "./io.ts";

export interface RouteSpec<
    TBody extends JsonSchema | undefined = JsonSchema | undefined,
    TQuery extends JsonSchema | undefined = JsonSchema | undefined,
> {
    body?: TBody;
    query?: TQuery;
}

export type RouteContext<TContext> = TContext & {
    params: Record<string, string>;
};

export type ValidatedRouteContext<
    TContext,
    TBody extends JsonSchema | undefined = undefined,
    TQuery extends JsonSchema | undefined = undefined,
> = RouteContext<TContext> &
    (TBody extends JsonSchema ? { body: Static<TBody> } : {}) &
    (TQuery extends JsonSchema ? { query: Static<TQuery> } : {});

export type RouteHandler<TContext> = (ctx: RouteContext<TContext>) => unknown;

export class ApiRouter<TContext extends { response: ServerResponse }> {
    readonly #router = new SmartRouter<RouteHandler<TContext>>({
        routers: [new RegExpRouter(), new LinearRouter()],
    });

    on(methods: string | readonly string[], path: string, handler: RouteHandler<TContext>): this;
    on<
        TBody extends JsonSchema | undefined = undefined,
        TQuery extends JsonSchema | undefined = undefined,
    >(
        methods: string | readonly string[],
        path: string,
        spec: RouteSpec<TBody, TQuery>,
        handler: (ctx: ValidatedRouteContext<TContext, TBody, TQuery>) => unknown,
    ): this;
    on(
        methods: string | readonly string[],
        path: string,
        specOrHandler: RouteSpec | RouteHandler<TContext>,
        maybeHandler?: (ctx: RouteContext<TContext>) => unknown,
    ): this {
        const handler =
            typeof specOrHandler === "function"
                ? specOrHandler
                : wrapValidated(specOrHandler, maybeHandler!);

        for (const method of typeof methods === "string" ? [methods] : methods) {
            this.#router.add(method, path, handler);
        }

        return this;
    }

    get(path: string, handler: RouteHandler<TContext>): this;
    get<
        TBody extends JsonSchema | undefined = undefined,
        TQuery extends JsonSchema | undefined = undefined,
    >(
        path: string,
        spec: RouteSpec<TBody, TQuery>,
        handler: (ctx: ValidatedRouteContext<TContext, TBody, TQuery>) => unknown,
    ): this;
    get(
        path: string,
        specOrHandler: RouteSpec | RouteHandler<TContext>,
        maybeHandler?: (ctx: RouteContext<TContext>) => unknown,
    ): this {
        return typeof specOrHandler === "function"
            ? this.on("GET", path, specOrHandler)
            : this.on("GET", path, specOrHandler, maybeHandler!);
    }

    post(path: string, handler: RouteHandler<TContext>): this;
    post<
        TBody extends JsonSchema | undefined = undefined,
        TQuery extends JsonSchema | undefined = undefined,
    >(
        path: string,
        spec: RouteSpec<TBody, TQuery>,
        handler: (ctx: ValidatedRouteContext<TContext, TBody, TQuery>) => unknown,
    ): this;
    post(
        path: string,
        specOrHandler: RouteSpec | RouteHandler<TContext>,
        maybeHandler?: (ctx: RouteContext<TContext>) => unknown,
    ): this {
        return typeof specOrHandler === "function"
            ? this.on("POST", path, specOrHandler)
            : this.on("POST", path, specOrHandler, maybeHandler!);
    }

    put(path: string, handler: RouteHandler<TContext>): this;
    put<
        TBody extends JsonSchema | undefined = undefined,
        TQuery extends JsonSchema | undefined = undefined,
    >(
        path: string,
        spec: RouteSpec<TBody, TQuery>,
        handler: (ctx: ValidatedRouteContext<TContext, TBody, TQuery>) => unknown,
    ): this;
    put(
        path: string,
        specOrHandler: RouteSpec | RouteHandler<TContext>,
        maybeHandler?: (ctx: RouteContext<TContext>) => unknown,
    ): this {
        return typeof specOrHandler === "function"
            ? this.on("PUT", path, specOrHandler)
            : this.on("PUT", path, specOrHandler, maybeHandler!);
    }

    delete(path: string, handler: RouteHandler<TContext>): this;
    delete<
        TBody extends JsonSchema | undefined = undefined,
        TQuery extends JsonSchema | undefined = undefined,
    >(
        path: string,
        spec: RouteSpec<TBody, TQuery>,
        handler: (ctx: ValidatedRouteContext<TContext, TBody, TQuery>) => unknown,
    ): this;
    delete(
        path: string,
        specOrHandler: RouteSpec | RouteHandler<TContext>,
        maybeHandler?: (ctx: RouteContext<TContext>) => unknown,
    ): this {
        return typeof specOrHandler === "function"
            ? this.on("DELETE", path, specOrHandler)
            : this.on("DELETE", path, specOrHandler, maybeHandler!);
    }

    all(path: string, handler: RouteHandler<TContext>): this;
    all<
        TBody extends JsonSchema | undefined = undefined,
        TQuery extends JsonSchema | undefined = undefined,
    >(
        path: string,
        spec: RouteSpec<TBody, TQuery>,
        handler: (ctx: ValidatedRouteContext<TContext, TBody, TQuery>) => unknown,
    ): this;
    all(
        path: string,
        specOrHandler: RouteSpec | RouteHandler<TContext>,
        maybeHandler?: (ctx: RouteContext<TContext>) => unknown,
    ): this {
        return typeof specOrHandler === "function"
            ? this.on("ALL", path, specOrHandler)
            : this.on("ALL", path, specOrHandler, maybeHandler!);
    }

    async dispatch(
        ctx: TContext,
        method: string,
        path: string,
        notFound = "Unknown API route",
    ): Promise<void> {
        const [matches, stash] = this.#router.match(method, path);
        const hit = matches[0];

        if (hit === undefined) {
            throw new HttpError(404, notFound);
        }

        const [handler, paramIndex] = hit;
        const params: Record<string, string> = {};

        for (const [key, value] of Object.entries(paramIndex)) {
            if (typeof value === "number") {
                if (stash !== undefined && stash[value] !== undefined) {
                    params[key] = stash[value];
                }
            } else if (typeof value === "string") {
                params[key] = value;
            }
        }

        const result = await handler({ ...ctx, params });

        if (result !== undefined && !ctx.response.headersSent && !ctx.response.writableEnded) {
            json(ctx.response, 200, result);
        }
    }
}

function wrapValidated<TContext>(
    spec: RouteSpec,
    handler: (ctx: RouteContext<TContext>) => unknown,
): RouteHandler<TContext> {
    const parseBody = spec.body === undefined ? undefined : compileParser(spec.body);
    const parseQuery =
        spec.query === undefined ? undefined : compileParser(spec.query, { coerce: true });

    return async (ctx) => {
        const next: Record<string, unknown> = { ...ctx };

        if (parseBody !== undefined) {
            const request = next.request as IncomingMessage;

            next.body = parseBody(await readJson<unknown>(request));
        }

        if (parseQuery !== undefined) {
            const url = next.url as URL;

            next.query = parseQuery(Object.fromEntries(url.searchParams.entries()));
        }

        return handler(next as RouteContext<TContext>);
    };
}
