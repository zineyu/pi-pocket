import { AppError, checkExpr, isExpr, pointer } from "@pi-pocket/shared";

export const MAX_SURFACE_COMPONENTS = 100;
export const MAX_SURFACE_BYTES = 256 * 1024;

export interface SurfaceParts {
    root: string;
    components: Record<string, Record<string, unknown>>;
    data: Record<string, unknown>;
    computed?: Record<string, unknown>;
}

const ID = /^[A-Za-z0-9_-]{1,40}$/;
const KEY = /^[A-Za-z0-9_.-]{1,40}$/;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

const PROPS: Record<string, readonly string[]> = {
    Column: ["children", "gap"],
    Row: ["children", "gap", "wrap"],
    Card: ["children", "title"],
    Text: ["text", "style"],
    Divider: [],
    Image: ["url", "alt"],
    Button: ["label", "style", "action", "disabled", "who"],
    TextField: ["label", "bind", "max", "pattern", "placeholder", "multiline", "disabled", "who"],
    CheckBox: ["label", "bind", "disabled", "who"],
    ChoicePicker: ["label", "bind", "options", "multiple", "disabled", "who"],
    Table: ["rows", "columns", "select", "who"],
    Status: ["label", "state", "detail", "progress"],
};

const PARENTS = new Set(["Column", "Row", "Card"]);
const GAPS = new Set(["s", "m", "l"]);
const TEXT_STYLES = new Set(["body", "title", "caption", "mono"]);
const BUTTON_STYLES = new Set(["default", "primary", "danger"]);
const STATES = new Set(["idle", "running", "ok", "warn", "error"]);

function fail(where: string, message: string): never {
    throw new AppError("invalid", `${where}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clean(value: unknown, where: string, depth = 0): unknown {
    if (depth > 12) {
        fail(where, "nests too deep");
    }

    if (typeof value === "string") {
        return value.replace(
            /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,
            "",
        );
    }

    if (value === null || typeof value === "boolean") {
        return value;
    }

    if (typeof value === "number") {
        if (!Number.isFinite(value)) {
            fail(where, "holds a number that is not finite");
        }

        return value;
    }

    if (Array.isArray(value)) {
        if (value.length > 500) {
            fail(where, "holds more than 500 items");
        }

        return value.map((each, at) => clean(each, `${where}[${at}]`, depth + 1));
    }

    if (isRecord(value)) {
        const out: Record<string, unknown> = {};

        for (const [key, each] of Object.entries(value)) {
            const cleanKey = key.replace(
                /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g,
                "",
            );

            if (FORBIDDEN.has(cleanKey)) {
                fail(where, `has the key ${JSON.stringify(key)}, which is not allowed`);
            }

            if (each !== undefined) {
                out[cleanKey] = clean(each, `${where}.${key}`, depth + 1);
            }
        }

        return out;
    }

    fail(where, "is not JSON");
}

function checkExpressions(value: unknown, where: string, depth = 0): void {
    if (isExpr(value)) {
        const problem = checkExpr(value);

        if (problem !== undefined) {
            fail(where, problem);
        }

        return;
    }

    if (depth > 20) {
        return;
    }

    if (Array.isArray(value)) {
        value.forEach((each, at) => checkExpressions(each, `${where}[${at}]`, depth + 1));
        return;
    }

    if (isRecord(value)) {
        for (const [key, each] of Object.entries(value)) {
            checkExpressions(each, `${where}.${key}`, depth + 1);
        }
    }
}

function dataPath(value: unknown, where: string): string {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length > 200 ||
        !value.startsWith("/") ||
        value.startsWith("/$") ||
        pointer(value) === undefined
    ) {
        fail(where, 'must be a data path such as "/rows"');
    }

    return value;
}

function checkAction(value: unknown, where: string): void {
    if (!isRecord(value)) {
        fail(where, "must be { event: {...} } or { open: { url } }");
    }

    const keys = Object.keys(value);

    if (keys.length !== 1 || (keys[0] !== "event" && keys[0] !== "open")) {
        fail(where, "must hold exactly one of event or open");
    }

    if (keys[0] === "open") {
        const open = value.open;

        if (
            !isRecord(open) ||
            Object.keys(open).some((key) => key !== "url") ||
            typeof open.url !== "string" ||
            !/^https:\/\//i.test(open.url)
        ) {
            fail(`${where}.open.url`, "must be an https URL");
        }

        return;
    }

    const event = value.event;

    if (!isRecord(event)) {
        fail(`${where}.event`, "must be an object");
    }

    if (typeof event.name !== "string" || !/^[A-Za-z0-9_.-]{1,40}$/.test(event.name)) {
        fail(`${where}.event.name`, "must be 1 to 40 letters, digits, and . _ -");
    }

    for (const key of Object.keys(event)) {
        if (!["name", "context", "resolves", "confirm"].includes(key)) {
            fail(`${where}.event`, `has the prop ${key}, which is not allowed`);
        }
    }

    if (event.resolves !== undefined && typeof event.resolves !== "boolean") {
        fail(`${where}.event.resolves`, "must be true or false");
    }

    if (event.confirm !== undefined && typeof event.confirm !== "string") {
        fail(`${where}.event.confirm`, "must be a string");
    }

    if (event.context !== undefined) {
        if (!isRecord(event.context) || Object.keys(event.context).length > 20) {
            fail(`${where}.event.context`, "must be an object of at most 20 expressions");
        }

        for (const [key, expr] of Object.entries(event.context)) {
            if (!KEY.test(key)) {
                fail(`${where}.event.context`, `invalid context name ${key}`);
            }

            const problem = checkExpr(expr);

            if (problem !== undefined) {
                fail(`${where}.event.context.${key}`, problem);
            }
        }
    }
}

function checkComponent(
    id: string,
    component: Record<string, unknown>,
    components: Record<string, Record<string, unknown>>,
): void {
    const where = `component ${id}`;
    const type = component.type;

    if (typeof type !== "string" || PROPS[type] === undefined) {
        fail(where, `has an unknown type ${JSON.stringify(type)}`);
    }

    const allowed = PROPS[type]!;

    for (const key of Object.keys(component)) {
        if (key !== "type" && !allowed.includes(key)) {
            fail(
                where,
                `has the prop ${key}, which ${type} does not take (it takes ${allowed.join(", ") || "none"})`,
            );
        }
    }

    if (PARENTS.has(type)) {
        if (component.children !== undefined) {
            if (
                !Array.isArray(component.children) ||
                component.children.some((child) => typeof child !== "string")
            ) {
                fail(`${where}.children`, "must be a list of component ids");
            }

            for (const child of component.children as string[]) {
                if (!Object.hasOwn(components, child)) {
                    fail(`${where}.children`, `${child} is not a component`);
                }
            }
        }

        if (component.gap !== undefined && !GAPS.has(String(component.gap))) {
            fail(`${where}.gap`, "must be one of s, m, l");
        }

        if (component.wrap !== undefined && typeof component.wrap !== "boolean") {
            fail(`${where}.wrap`, "must be true or false");
        }
    }

    switch (type) {
        case "Text": {
            if (component.text === undefined) {
                fail(where, "needs text");
            }

            if (typeof component.text !== "string" && !isExpr(component.text)) {
                fail(`${where}.text`, "must be a string or an expression");
            }

            if (component.style !== undefined && !TEXT_STYLES.has(String(component.style))) {
                fail(`${where}.style`, "must be one of body, title, caption, mono");
            }

            break;
        }

        case "Image": {
            if (typeof component.url !== "string" || component.url.length === 0) {
                fail(`${where}.url`, "must be a URL string");
            }

            if (component.alt !== undefined && typeof component.alt !== "string") {
                fail(`${where}.alt`, "must be a string");
            }

            break;
        }

        case "Button": {
            if (typeof component.label !== "string" || component.label.length === 0) {
                fail(`${where}.label`, "must be a non-empty string");
            }

            if (component.action === undefined) {
                fail(where, "needs action");
            }

            checkAction(component.action, `${where}.action`);

            if (component.style !== undefined && !BUTTON_STYLES.has(String(component.style))) {
                fail(`${where}.style`, "must be one of default, primary, danger");
            }

            break;
        }

        case "TextField": {
            if (typeof component.label !== "string") {
                fail(`${where}.label`, "must be a string");
            }

            dataPath(component.bind, `${where}.bind`);
            break;
        }

        case "CheckBox": {
            if (typeof component.label !== "string") {
                fail(`${where}.label`, "must be a string");
            }

            dataPath(component.bind, `${where}.bind`);
            break;
        }

        case "ChoicePicker": {
            if (typeof component.label !== "string") {
                fail(`${where}.label`, "must be a string");
            }

            dataPath(component.bind, `${where}.bind`);

            if (!Array.isArray(component.options) || component.options.length === 0) {
                fail(`${where}.options`, "must be a non-empty list of options");
            }

            break;
        }

        case "Table": {
            dataPath(component.rows, `${where}.rows`);

            if (!Array.isArray(component.columns) || component.columns.length === 0) {
                fail(`${where}.columns`, "must be a non-empty list of columns");
            }

            for (const column of component.columns as unknown[]) {
                if (!isRecord(column) || typeof column.label !== "string") {
                    fail(`${where}.columns`, "each column must have a label");
                }
            }

            break;
        }

        case "Status": {
            if (typeof component.label !== "string") {
                fail(`${where}.label`, "must be a string");
            }

            if (component.state === undefined) {
                fail(where, "needs state");
            }

            if (
                typeof component.state === "string" &&
                !STATES.has(component.state) &&
                !isExpr(component.state)
            ) {
                fail(`${where}.state`, "must be idle, running, ok, warn, or error");
            }

            break;
        }

        default:
            break;
    }

    checkExpressions(component, where);
}

/** Validate and clean a complete surface layout/data pair. */
export function validateSurfaceParts(input: SurfaceParts): SurfaceParts {
    const rawComponents = input.components;
    const rawData = input.data;

    if (!isRecord(rawComponents)) {
        fail("components", "must be an object");
    }

    if (!isRecord(rawData)) {
        fail("data", "must be an object");
    }

    const components = clean(rawComponents, "components") as Record<
        string,
        Record<string, unknown>
    >;
    const data = clean(rawData, "data") as Record<string, unknown>;
    const ids = Object.keys(components);

    if (ids.length === 0 || ids.length > MAX_SURFACE_COMPONENTS) {
        fail("components", "a surface holds 1 to 100 components");
    }

    for (const id of ids) {
        if (!ID.test(id) || FORBIDDEN.has(id)) {
            fail(`component ${id}`, "an id must be 1 to 40 letters, digits, _ and -");
        }

        const component = components[id];

        if (!isRecord(component)) {
            fail(`component ${id}`, "must be an object");
        }
    }

    if (typeof input.root !== "string" || !Object.hasOwn(components, input.root)) {
        fail("root", "must be the id of a component");
    }

    for (const id of ids) {
        const component = components[id]!;

        if (typeof component.type === "string" && PARENTS.has(component.type)) {
            const children = Array.isArray(component.children)
                ? (component.children as string[])
                : [];

            for (const child of children) {
                if (!Object.hasOwn(components, child)) {
                    fail(`component ${id}.children`, `${child} is not a component`);
                }
            }
        }

        checkComponent(id, component, components);
    }

    const visited = new Set<string>();
    const stack = new Set<string>();

    const walk = (id: string, depth: number): void => {
        if (depth > 100) {
            fail("components", "the layout nests too deep");
        }

        if (stack.has(id)) {
            fail("components", `${id} is in a loop`);
        }

        if (visited.has(id)) {
            fail("components", `${id} appears in the layout twice`);
        }

        stack.add(id);
        visited.add(id);

        const component = components[id]!;
        const children =
            typeof component.type === "string" && PARENTS.has(component.type)
                ? Array.isArray(component.children)
                    ? (component.children as string[])
                    : []
                : [];

        for (const child of children) {
            walk(child, depth + 1);
        }

        stack.delete(id);
    };

    walk(input.root, 1);

    const unreachable = ids.filter((id) => !visited.has(id));

    if (unreachable.length > 0) {
        fail("components", `${unreachable.join(", ")} not reachable from the root`);
    }

    let computed: Record<string, unknown> | undefined;

    if (input.computed !== undefined) {
        if (!isRecord(input.computed)) {
            fail("computed", "must be an object of expressions");
        }

        computed = clean(input.computed, "computed") as Record<string, unknown>;

        for (const [name, expr] of Object.entries(computed)) {
            if (!KEY.test(name) || FORBIDDEN.has(name)) {
                fail("computed", `invalid computed name ${name}`);
            }

            const problem = checkExpr(expr);

            if (problem !== undefined) {
                fail(`computed.${name}`, problem);
            }
        }
    }

    const parts: SurfaceParts = {
        root: input.root,
        components,
        data,
        ...(computed === undefined ? {} : { computed }),
    };

    if (JSON.stringify(parts).length > MAX_SURFACE_BYTES) {
        fail("surface", "is larger than 256 KB");
    }

    return parts;
}
