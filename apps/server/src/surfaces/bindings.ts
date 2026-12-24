import {
    AppError,
    evaluate,
    evaluateComputed,
    pointer,
    readPath,
    type Scope,
} from "@pi-pocket/shared";
import type { SurfaceParts } from "./validate.ts";

export interface SurfaceBinding {
    readonly control: string;
    check(value: unknown): unknown;
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const UNSEEN =
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionValues(options: unknown): string[] {
    if (!Array.isArray(options)) {
        return [];
    }

    return options.map((option) =>
        typeof option === "string"
            ? option
            : isRecord(option) && typeof option.value === "string"
              ? option.value
              : String((option as { value?: unknown })?.value ?? ""),
    );
}

function oneOf(options: unknown, value: unknown): string {
    const allowed = optionValues(options);

    if (typeof value !== "string" || !allowed.includes(value)) {
        throw new AppError("invalid", "That is not one of the choices");
    }

    return value;
}

function textValue(component: Record<string, unknown>, value: unknown): string {
    const max = typeof component.max === "number" ? component.max : 10_000;

    if (typeof value !== "string") {
        throw new AppError("invalid", "A text is needed");
    }

    const cleaned = value.replace(UNSEEN, "");

    if (cleaned.length > max) {
        throw new AppError("invalid", `Keep it to ${max} characters`);
    }

    if (component.multiline !== true && /[\r\n]/.test(cleaned)) {
        throw new AppError("invalid", "One line only");
    }

    return cleaned;
}

export function bindingFor(parts: SurfaceParts, path: string): SurfaceBinding | undefined {
    const found = pointer(path);

    if (found === undefined || path.startsWith("/$")) {
        return undefined;
    }

    for (const [id, component] of Object.entries(parts.components)) {
        if (component.type === "TextField" && component.bind === path) {
            return { control: id, check: (value) => textValue(component, value) };
        }

        if (component.type === "CheckBox" && component.bind === path) {
            return {
                control: id,
                check: (value) => {
                    if (typeof value !== "boolean") {
                        throw new AppError("invalid", "True or false is needed");
                    }

                    return value;
                },
            };
        }

        if (component.type === "ChoicePicker" && component.bind === path) {
            return {
                control: id,
                check: (value) => {
                    if (component.multiple === true) {
                        if (!Array.isArray(value) || new Set(value).size !== value.length) {
                            throw new AppError("invalid", "A list of choices is needed");
                        }

                        return value.map((each) => oneOf(component.options, each));
                    }

                    return oneOf(component.options, value);
                },
            };
        }

        if (component.type === "Table" && typeof component.rows === "string") {
            const rows = pointer(component.rows);

            if (rows === undefined) {
                continue;
            }

            if (found.length === rows.length + 2 && rows.every((part, at) => found[at] === part)) {
                const index = found[rows.length]!;
                const name = found[rows.length + 1]!;
                const list = readPath(component.rows, { data: parts.data });

                if (
                    !Array.isArray(list) ||
                    !/^(0|[1-9]\d*)$/.test(index) ||
                    !isRecord(list[Number(index)])
                ) {
                    continue;
                }

                if (component.select === name) {
                    return {
                        control: id,
                        check: (value) => {
                            if (typeof value !== "boolean") {
                                throw new AppError("invalid", "True or false is needed");
                            }

                            return value;
                        },
                    };
                }

                const columns = Array.isArray(component.columns)
                    ? (component.columns as Array<Record<string, unknown>>)
                    : [];
                const column = columns.find((each) => each.bind === name);

                if (column !== undefined) {
                    return {
                        control: id,
                        check: (value) =>
                            column.options === undefined
                                ? textValue({ max: 500 }, value)
                                : oneOf(column.options, value),
                    };
                }
            }
        }
    }

    return undefined;
}

export function setDataPath(data: Record<string, unknown>, path: string, value: unknown): boolean {
    const parts = pointer(path);

    if (parts === undefined || parts.length === 0) {
        return false;
    }

    if (parts.some((part) => FORBIDDEN.has(part))) {
        return false;
    }

    let at: unknown = data;

    for (const part of parts.slice(0, -1)) {
        if (Array.isArray(at)) {
            at = /^(0|[1-9]\d*)$/.test(part) ? at[Number(part)] : undefined;
        } else if (isRecord(at) && Object.hasOwn(at, part)) {
            at = at[part];
        } else {
            return false;
        }
    }

    const last = parts[parts.length - 1]!;

    if (Array.isArray(at)) {
        if (!/^(0|[1-9]\d*)$/.test(last)) {
            return false;
        }

        const index = Number(last);

        if (index < 0 || index >= at.length) {
            return false;
        }

        at[index] = value;

        return true;
    }

    if (!isRecord(at) || FORBIDDEN.has(last)) {
        return false;
    }

    at[last] = value;

    return true;
}

export function controlDisabled(parts: SurfaceParts, controlId: string): boolean {
    const component = parts.components[controlId];

    if (component === undefined || component.disabled === undefined) {
        return false;
    }

    const scope: Scope = {
        data: parts.data,
        computed: evaluateComputed(parts.computed, parts.data),
    };

    return Boolean(evaluate(component.disabled, scope));
}
