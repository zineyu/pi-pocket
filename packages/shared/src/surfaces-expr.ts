export const MAX_DEPTH = 6;
export const MAX_ITEMS = 500;

const CALLS = new Set([
    "sum",
    "count",
    "pick",
    "bytes",
    "formatString",
    "pluralize",
    "eq",
    "gt",
    "not",
    "and",
    "or",
]);

export const FUNCTIONS = [...CALLS];

const UNITS = ["B", "kB", "MB", "GB", "TB", "PB"];

export type Scope = {
    data: unknown;
    computed?: Record<string, unknown>;
    row?: unknown;
};

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isExpr(value: unknown): value is Record<string, unknown> {
    return isObject(value) && ("@path" in value || "@call" in value);
}

export function pointer(path: unknown): string[] | undefined {
    if (typeof path !== "string") {
        return undefined;
    }

    if (path === "" || path === "/") {
        return [];
    }

    return path
        .replace(/^\//, "")
        .split("/")
        .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function readPath(path: unknown, scope: Scope): unknown {
    const parts = pointer(path);

    if (parts === undefined) {
        return undefined;
    }

    let at: unknown;
    let rest = parts;

    if (typeof path === "string" && path.startsWith("/$/")) {
        at = scope.computed ?? {};
        rest = parts.slice(1);
    } else if (typeof path === "string" && path.startsWith("/")) {
        at = scope.data;
    } else {
        at = scope.row;
    }

    for (const part of rest) {
        if (Array.isArray(at)) {
            at = /^(0|[1-9]\d*)$/.test(part) ? at[Number(part)] : undefined;
        } else if (isObject(at) && Object.hasOwn(at, part)) {
            at = at[part];
        } else {
            return undefined;
        }
    }

    return at;
}

function listOf(value: unknown, scope: Scope): unknown[] {
    const path = isObject(value) && "@path" in value ? value["@path"] : value;
    const list = typeof path === "string" ? readPath(path, scope) : undefined;

    return Array.isArray(list) ? list.slice(0, MAX_ITEMS) : [];
}

function field(row: unknown, name: unknown): unknown {
    if (typeof name !== "string" || name === "") {
        return row;
    }

    let at: unknown = row;

    for (const part of name.split(".")) {
        if (isObject(at) && Object.hasOwn(at, part)) {
            at = at[part];
        } else {
            return undefined;
        }
    }

    return at;
}

function passes(row: unknown, where: unknown): boolean {
    if (typeof where !== "string" || where === "") {
        return true;
    }

    const negated = where.startsWith("!");

    return negated ? !field(row, where.slice(1)) : Boolean(field(row, where));
}

function numberOf(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function bytes(value: unknown): string {
    let size = Math.max(0, numberOf(value));
    let at = 0;

    while (size >= 1000 && at < UNITS.length - 1) {
        size /= 1000;
        at += 1;
    }

    return at === 0
        ? `${Math.round(size)} B`
        : `${(Math.round(size * 10) / 10).toFixed(1)} ${UNITS[at]}`;
}

export function textOf(value: unknown): string {
    if (value === undefined || value === null) {
        return "";
    }

    return typeof value === "string"
        ? value
        : typeof value === "object"
          ? JSON.stringify(value)
          : String(value);
}

function call(name: string, args: Record<string, unknown>, scope: Scope, depth: number): unknown {
    const arg = (key: string): unknown => evaluate(args[key], scope, depth + 1);

    switch (name) {
        case "sum": {
            return listOf(args.list, scope)
                .filter((row) => passes(row, args.where))
                .reduce<number>((total, row) => total + numberOf(field(row, args.field)), 0);
        }

        case "count": {
            return listOf(args.list, scope).filter((row) => passes(row, args.where)).length;
        }

        case "pick": {
            return listOf(args.list, scope)
                .filter((row) => passes(row, args.where))
                .map((row) => field(row, args.field))
                .filter((value) => value !== undefined);
        }

        case "bytes": {
            return bytes(arg("value"));
        }

        case "formatString": {
            const template = textOf(arg("value"));

            return template.replace(/\$\{([^}]*)\}/g, (_, path: string) =>
                textOf(readPath(path.trim(), scope)),
            );
        }

        case "pluralize": {
            const count = numberOf(arg("count"));

            return textOf(count === 1 ? arg("one") : arg("other"));
        }

        case "eq": {
            return JSON.stringify(arg("a")) === JSON.stringify(arg("b"));
        }

        case "gt": {
            return numberOf(arg("a")) > numberOf(arg("b"));
        }

        case "not": {
            return !arg("value");
        }

        case "and":
        case "or": {
            const values = Array.isArray(args.values) ? args.values : [args.a, args.b];
            const results = values.map((each) => Boolean(evaluate(each, scope, depth + 1)));

            return name === "and" ? results.every(Boolean) : results.some(Boolean);
        }

        default: {
            return undefined;
        }
    }
}

export function evaluate(value: unknown, scope: Scope, depth = 0): unknown {
    if (!isExpr(value)) {
        return value;
    }

    if (depth >= MAX_DEPTH) {
        return undefined;
    }

    if ("@path" in value) {
        return readPath(value["@path"], scope);
    }

    const name = value["@call"];

    if (typeof name !== "string" || !CALLS.has(name)) {
        return undefined;
    }

    return call(name, isObject(value.args) ? value.args : {}, scope, depth);
}

export function evaluateComputed(
    computed: Record<string, unknown> | undefined,
    data: unknown,
): Record<string, unknown> {
    const scope: Scope = { data, computed: Object.create(null) as Record<string, unknown> };

    for (const [name, expr] of Object.entries(computed ?? {})) {
        scope.computed![name] = evaluate(expr, scope);
    }

    return scope.computed!;
}

export function checkExpr(value: unknown, depth = 0): string | undefined {
    if (Array.isArray(value)) {
        return value
            .map((each) => checkExpr(each, depth + 1))
            .find((problem) => problem !== undefined);
    }

    if (!isExpr(value)) {
        return undefined;
    }

    if (depth >= MAX_DEPTH) {
        return "an expression nests too deep";
    }

    if ("@path" in value) {
        return typeof value["@path"] === "string" && pointer(value["@path"]) !== undefined
            ? undefined
            : "@path needs a path string";
    }

    if (typeof value["@call"] !== "string" || !CALLS.has(value["@call"])) {
        return `unknown function ${JSON.stringify(value["@call"])}`;
    }

    const args = value.args ?? {};

    if (!isObject(args)) {
        return "args must be an object";
    }

    for (const each of Object.values(args)) {
        const problem = checkExpr(each, depth + 1);

        if (problem !== undefined) {
            return problem;
        }
    }

    for (const key of ["list"]) {
        if (key in args && !isExpr(args[key]) && typeof args[key] !== "string") {
            return `${key} must be a path`;
        }
    }

    return undefined;
}
