/** Shared schema validation helpers built on `@earendil-works/pi-schema`. */
import {
    CoercingValidator,
    compile,
    type JsonSchema,
    type Static,
    Validator,
    type ValidationError,
} from "@earendil-works/pi-schema";
import { AppError } from "./errors.ts";

const strictValidators = new WeakMap<object, Validator>();
const coercingValidators = new WeakMap<object, CoercingValidator>();

function validatorFor(schema: JsonSchema, coerce: boolean): Validator | CoercingValidator {
    if (typeof schema !== "object" || schema === null) {
        return coerce ? compile(schema, { coerce: true }) : compile(schema);
    }

    const cache = coerce ? coercingValidators : strictValidators;
    const cached = cache.get(schema);

    if (cached !== undefined) {
        return cached;
    }

    const compiled = coerce ? compile(schema, { coerce: true }) : compile(schema);

    cache.set(schema, compiled);

    return compiled;
}

function pointerToField(path: string): string {
    if (path === "") {
        return "";
    }

    return path
        .slice(1)
        .split("/")
        .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
        .join(".");
}

/** Format validation errors into a concise client-safe message (at most 4 unique entries). */
export function formatValidationErrors(errors: readonly ValidationError[]): string {
    const messages: string[] = [];
    const seen = new Set<string>();

    for (const error of errors) {
        const field = pointerToField(error.path);
        const text = field === "" ? error.message : `${field}: ${error.message}`;

        if (!seen.has(text)) {
            seen.add(text);
            messages.push(text);
        }

        if (messages.length >= 4) {
            break;
        }
    }

    return messages.length === 0 ? "Invalid input" : messages.join("; ");
}

export interface ParseOptions {
    /** Coerce loosely typed values (such as URL query strings) before checking. */
    coerce?: boolean;
    /** Optional prefix added to error messages. */
    label?: string;
}

/** Validate `value` against `schema`, throwing `AppError("invalid", ...)` on failure. */
export function parseWith<S extends JsonSchema>(
    schema: S,
    value: unknown,
    options: ParseOptions = {},
): Static<S> {
    const coerce = options.coerce === true;
    const validator = validatorFor(schema, coerce);
    const result = coerce
        ? (validator as CoercingValidator).parse(value)
        : validator.validate(value);

    if (!result.ok) {
        const message = formatValidationErrors(result.errors);

        throw new AppError("invalid", options.label ? `${options.label}: ${message}` : message);
    }

    return result.value as Static<S>;
}

/** Pre-compile `schema` once into a reusable validator throwing `AppError("invalid", ...)`. */
export function compileParser<S extends JsonSchema>(
    schema: S,
    options: ParseOptions = {},
): (value: unknown) => Static<S> {
    const coerce = options.coerce === true;
    const validator = coerce ? compile(schema, { coerce: true }) : compile(schema);

    return (value: unknown): Static<S> => {
        const result = coerce
            ? (validator as CoercingValidator).parse(value)
            : validator.validate(value);

        if (!result.ok) {
            const message = formatValidationErrors(result.errors);

            throw new AppError("invalid", options.label ? `${options.label}: ${message}` : message);
        }

        return result.value as Static<S>;
    };
}

/** Parse a whole-number parameter strictly, throwing `AppError("invalid", ...)` if missing, malformed, or out of range. */
export function parseIntParam(
    raw: string | undefined,
    name: string,
    options?: { min?: number; max?: number },
): number {
    if (raw === undefined || !/^-?\d+$/.test(raw)) {
        throw new AppError("invalid", `${name} must be a whole number`);
    }

    const value = Number(raw);

    if (!Number.isSafeInteger(value)) {
        throw new AppError("invalid", `${name} must be a whole number`);
    }

    if (options?.min !== undefined && value < options.min) {
        throw new AppError("invalid", `${name} must be at least ${options.min}`);
    }

    if (options?.max !== undefined && value > options.max) {
        throw new AppError("invalid", `${name} must be at most ${options.max}`);
    }

    return value;
}
