import { createMiddleware } from "hono/factory";
import { AppError } from "@pi-pocket/shared";

const SAFE_METHODS = new Set(["GET", "HEAD"]);

/** Reject state-changing API requests that do not carry the app's `X-Pocket` header. */
export const csrfProtection = createMiddleware(async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && c.req.header("x-pocket") !== "1") {
        throw new AppError("forbidden", "Missing X-Pocket header");
    }

    await next();
});
