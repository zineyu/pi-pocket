/**
 * Declarative HTTP routing backed by Hono's `SmartRouter` (`RegExpRouter` + `LinearRouter`).
 * Handlers receive the decoded route params and may return a JSON value (sent as 200 JSON) or write to `response`
 * directly for streaming, images, and downloads.
 */
import type { ServerResponse } from "node:http";
import { LinearRouter } from "hono/router/linear-router";
import { RegExpRouter } from "hono/router/reg-exp-router";
import { SmartRouter } from "hono/router/smart-router";
import { HttpError } from "../kernel/errors.ts";
import { json } from "./io.ts";

export type RouteContext<TContext> = TContext & {
    params: Record<string, string>;
};

export type RouteHandler<TContext> = (ctx: RouteContext<TContext>) => unknown;

export class ApiRouter<TContext extends { response: ServerResponse }> {
    readonly #router = new SmartRouter<RouteHandler<TContext>>({
        routers: [new RegExpRouter(), new LinearRouter()],
    });

    on(methods: string | readonly string[], path: string, handler: RouteHandler<TContext>): this {
        for (const method of typeof methods === "string" ? [methods] : methods) {
            this.#router.add(method, path, handler);
        }

        return this;
    }

    get(path: string, handler: RouteHandler<TContext>): this {
        return this.on("GET", path, handler);
    }

    post(path: string, handler: RouteHandler<TContext>): this {
        return this.on("POST", path, handler);
    }

    put(path: string, handler: RouteHandler<TContext>): this {
        return this.on("PUT", path, handler);
    }

    delete(path: string, handler: RouteHandler<TContext>): this {
        return this.on("DELETE", path, handler);
    }

    all(path: string, handler: RouteHandler<TContext>): this {
        return this.on("ALL", path, handler);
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
