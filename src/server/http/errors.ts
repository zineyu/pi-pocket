/** Maps transport-agnostic `AppError` codes and legacy `HttpError` instances to HTTP status codes. */
import { AppError, type AppErrorCode, HttpError } from "../kernel/errors.ts";

export const APP_ERROR_STATUS: Readonly<Record<AppErrorCode, number>> = {
    invalid: 400,
    unauthorized: 401,
    forbidden: 403,
    not_found: 404,
    method_not_allowed: 405,
    timeout: 408,
    conflict: 409,
    gone: 410,
    too_large: 413,
    unsupported_media: 415,
    rate_limited: 429,
    internal: 500,
    not_implemented: 501,
    bad_gateway: 502,
    unavailable: 503,
};

/** Returns the HTTP status and message for a client-facing core error (`HttpError` or `AppError`), or `undefined`. */
export function httpErrorOf(error: unknown): { status: number; message: string } | undefined {
    if (error instanceof HttpError) {
        return { status: error.status, message: error.message };
    }

    if (error instanceof AppError) {
        return { status: APP_ERROR_STATUS[error.code], message: error.message };
    }

    return undefined;
}

/** Returns the HTTP status code for any thrown value, defaulting to 500 for unexpected errors. */
export function httpStatusFor(error: unknown): number {
    return httpErrorOf(error)?.status ?? 500;
}
