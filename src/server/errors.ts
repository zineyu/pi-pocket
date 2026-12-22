/** Errors the server reports to clients, and helpers for checking what clients send. */

/** Semantic error codes shared by core domains and mapped to HTTP status codes in `src/server/http/errors.ts`. */
export type AppErrorCode =
    | "invalid"
    | "unauthorized"
    | "forbidden"
    | "not_found"
    | "method_not_allowed"
    | "timeout"
    | "conflict"
    | "gone"
    | "too_large"
    | "unsupported_media"
    | "rate_limited"
    | "internal"
    | "not_implemented"
    | "bad_gateway"
    | "unavailable";

/** A transport-agnostic application error carrying a semantic code and client-safe message. */
export class AppError extends Error {
    readonly code: AppErrorCode;

    constructor(code: AppErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}

/** An error with the HTTP status the client gets. Anything else becomes a 500. */
export class HttpError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/** A refusal whose fix is the agent's: choose a model from the owner's list that suits the work. */
export class ChooseModelError extends AppError {
    readonly choose = true;
}

/** A request field that must be text when present: a wrong type is invalid input for the client, not a TypeError. */
export function optionalText(value: unknown, name: string): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "string") {
        throw new AppError("invalid", `${name} must be text`);
    }

    return value;
}

export function optionalFlag(value: unknown, name: string): boolean | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "boolean") {
        throw new AppError("invalid", `${name} must be true or false`);
    }

    return value;
}

/** The message of anything thrown. */
export function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
