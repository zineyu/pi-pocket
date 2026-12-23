import { z } from "zod";

export const ERROR_CODES = [
    "invalid",
    "unauthorized",
    "forbidden",
    "not_found",
    "conflict",
    "rate_limited",
    "too_large",
    "unavailable",
    "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_HTTP_STATUS: Record<
    ErrorCode,
    400 | 401 | 403 | 404 | 409 | 413 | 429 | 500 | 503
> = {
    invalid: 400,
    unauthorized: 401,
    forbidden: 403,
    not_found: 404,
    conflict: 409,
    too_large: 413,
    rate_limited: 429,
    unavailable: 503,
    internal: 500,
};

export const ErrorPayloadSchema = z.object({
    error: z.object({
        code: z.enum(ERROR_CODES),
        message: z.string(),
    }),
});

export type ErrorPayload = z.infer<typeof ErrorPayloadSchema>;

/** Single typed error class shared across HTTP, WS, and domain services. */
export class AppError extends Error {
    readonly code: ErrorCode;

    constructor(code: ErrorCode, message: string) {
        super(message);
        this.name = "AppError";
        this.code = code;
    }
}

export function describeError(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }

    return String(error);
}
