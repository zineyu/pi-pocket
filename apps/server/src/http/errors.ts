import type { Context } from "hono";
import { ZodError } from "zod";
import { AppError, ERROR_HTTP_STATUS, type ErrorPayload } from "@pi-pocket/shared";

export function handleError(error: unknown, c: Context): Response {
    if (error instanceof AppError) {
        const body: ErrorPayload = {
            error: {
                code: error.code,
                message: error.message,
            },
        };

        return c.json(body, ERROR_HTTP_STATUS[error.code]);
    }

    if (error instanceof ZodError) {
        const message = error.issues
            .slice(0, 4)
            .map((issue) =>
                issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
            )
            .join("; ");
        const body: ErrorPayload = {
            error: {
                code: "invalid",
                message: message || "Invalid request payload",
            },
        };

        return c.json(body, 400);
    }

    console.error("Unhandled server error:", error);

    const body: ErrorPayload = {
        error: {
            code: "internal",
            message: "Internal server error",
        },
    };

    return c.json(body, 500);
}
