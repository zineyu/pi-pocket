import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    CreateSurfaceSchema,
    SurfaceActSchema,
    UpdateSurfaceSchema,
    evaluate,
    evaluateComputed,
    type CreateSurface,
    type ServerEvent,
    type Surface,
    type UpdateSurface,
} from "@pi-pocket/shared";
import type { WsHub } from "../http/ws.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { SlidingWindowLimiter } from "../services/rate-limit.ts";
import { bindingFor, controlDisabled, setDataPath } from "./bindings.ts";
import { validateSurfaceParts, type SurfaceParts } from "./validate.ts";

const DEFAULT_ACTION_RATE_LIMIT = 20;
const DEFAULT_ACTION_WINDOW_MS = 10_000;
const MAX_ACTION_BYTES = 16 * 1024;

interface SurfaceRow {
    id: string;
    session_id: string;
    message_id: number | null;
    spec_json: string;
    data_json: string;
    status: string;
    pv: number;
    updated_at: number;
}

interface StoredSpec {
    root: string;
    components: Record<string, Record<string, unknown>>;
    computed?: Record<string, unknown>;
}

export interface SurfaceActionResult {
    readonly ok: true;
    readonly surface: Surface;
    readonly pv: number;
    readonly status: string;
    readonly data: Record<string, unknown>;
    readonly event?: { readonly name: string; readonly values: Record<string, unknown> };
}

export interface SurfacesServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly limiter: SlidingWindowLimiter;
    readonly ws?: WsHub;
    readonly now?: () => number;
    readonly actionRateLimit?: number;
    readonly actionWindowMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function storedSpec(row: SurfaceRow): StoredSpec {
    const parsed = parseJson(row.spec_json);

    if (!isRecord(parsed)) {
        return { root: "", components: {} };
    }

    return {
        root: typeof parsed.root === "string" ? parsed.root : "",
        components: isRecord(parsed.components)
            ? (parsed.components as Record<string, Record<string, unknown>>)
            : {},
        ...(isRecord(parsed.computed) ? { computed: parsed.computed } : {}),
    };
}

function rowToSurface(row: SurfaceRow): Surface {
    const spec = storedSpec(row);
    const data = parseJson(row.data_json);

    return {
        id: row.id,
        sessionId: row.session_id,
        messageId: row.message_id,
        root: spec.root,
        components: spec.components,
        data: isRecord(data) ? data : {},
        ...(spec.computed === undefined ? {} : { computed: spec.computed }),
        status: row.status,
        pv: row.pv,
        updatedAt: row.updated_at,
    };
}

function normalizeParts(raw: Record<string, unknown>, existing?: Surface): SurfaceParts {
    const specSource = isRecord(raw.spec) ? raw.spec : isRecord(raw.surface) ? raw.surface : raw;
    const componentsValue =
        raw.components !== undefined
            ? raw.components
            : specSource.components !== undefined
              ? specSource.components
              : existing?.components;
    const dataValue =
        raw.data !== undefined
            ? raw.data
            : specSource.data !== undefined
              ? specSource.data
              : existing?.data;
    const computedValue =
        raw.computed !== undefined
            ? raw.computed
            : specSource.computed !== undefined
              ? specSource.computed
              : existing?.computed;
    const rootValue =
        raw.root !== undefined
            ? raw.root
            : specSource.root !== undefined
              ? specSource.root
              : existing?.root;

    if (!isRecord(componentsValue)) {
        throw new AppError("invalid", "components must be an object");
    }

    const components = { ...componentsValue } as Record<string, Record<string, unknown>>;
    let root = typeof rootValue === "string" ? rootValue : "";

    if (root === "") {
        const ids = Object.keys(components);

        if (ids.length === 1) {
            root = ids[0]!;
        } else if (ids.length > 1) {
            const synthetic = "root";

            if (!Object.hasOwn(components, synthetic)) {
                root = synthetic;
                components[synthetic] = { type: "Column", children: ids };
            }
        }
    }

    const data = isRecord(dataValue) ? dataValue : {};
    const computed = isRecord(computedValue) ? computedValue : undefined;

    return validateSurfaceParts({
        root,
        components,
        data,
        ...(computed === undefined ? {} : { computed }),
    });
}

/** Interactive A2UI surfaces stored in SQLite with optimistic pv actions. */
export class SurfacesService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #limiter: SlidingWindowLimiter;
    readonly #ws: WsHub | undefined;
    readonly #now: () => number;
    readonly #actionRateLimit: number;
    readonly #actionWindowMs: number;

    constructor(options: SurfacesServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#limiter = options.limiter;
        this.#ws = options.ws;
        this.#now = options.now ?? Date.now;
        this.#actionRateLimit = options.actionRateLimit ?? DEFAULT_ACTION_RATE_LIMIT;
        this.#actionWindowMs = options.actionWindowMs ?? DEFAULT_ACTION_WINDOW_MS;
    }

    #broadcast(
        event:
            | { type: "surface.updated"; surface: Surface }
            | { type: "surface.removed"; sessionId: string; id: string },
    ): void {
        if (this.#ws === undefined) {
            return;
        }

        this.#ws.broadcast({ seq: this.#ws.latestSeq(), ...event } as ServerEvent);
    }

    create(input: CreateSurface & { sessionId: string }): Surface;
    create(sessionId: string, input: CreateSurface): Surface;
    create(
        first: (CreateSurface & { sessionId: string }) | string,
        second?: CreateSurface,
    ): Surface {
        const raw = (
            typeof first === "string"
                ? { ...(second ?? ({} as CreateSurface)), sessionId: first }
                : first
        ) as Record<string, unknown>;
        const parsed = CreateSurfaceSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid surface request",
            );
        }

        const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : undefined;

        if (sessionId === undefined) {
            throw new AppError("invalid", "sessionId is required");
        }

        const session = this.#sessions.get(sessionId);
        const parts = normalizeParts(raw);
        const id = randomUUID();
        const now = this.#now();
        const messageId =
            typeof raw.messageId === "number" && Number.isInteger(raw.messageId)
                ? raw.messageId
                : null;
        const status = typeof raw.status === "string" ? raw.status : "open";

        this.#db
            .prepare(
                `INSERT INTO surfaces
                    (id, session_id, message_id, spec_json, data_json, status, pv, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
            )
            .run(
                id,
                session.id,
                messageId,
                JSON.stringify({
                    root: parts.root,
                    components: parts.components,
                    ...(parts.computed === undefined ? {} : { computed: parts.computed }),
                } satisfies StoredSpec),
                JSON.stringify(parts.data),
                status,
                now,
            );

        const surface = this.get(id);
        this.#broadcast({ type: "surface.updated", surface });

        return surface;
    }

    add(sessionId: string, input: CreateSurface): Surface {
        return this.create(sessionId, input);
    }

    list(sessionId?: string): Surface[] {
        if (sessionId !== undefined) {
            this.#sessions.get(sessionId);
        }

        const rows = (sessionId === undefined
            ? this.#db.prepare("SELECT * FROM surfaces ORDER BY updated_at DESC, id DESC").all()
            : this.#db
                  .prepare(
                      "SELECT * FROM surfaces WHERE session_id = ? ORDER BY updated_at DESC, id DESC",
                  )
                  .all(sessionId)) as unknown as SurfaceRow[];

        return rows.map(rowToSurface);
    }

    get(id: string): Surface {
        return rowToSurface(this.#getRow(id));
    }

    update(id: string, patch: UpdateSurface): Surface {
        const current = this.get(id);
        const parsed = UpdateSurfaceSchema.safeParse(patch);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid surface update",
            );
        }

        const raw = patch as Record<string, unknown>;
        const parts = normalizeParts(raw, current);
        const status = typeof raw.status === "string" ? raw.status : current.status;
        const pv = current.pv + 1;
        const now = this.#now();

        this.#db
            .prepare(
                `UPDATE surfaces
                 SET spec_json = ?, data_json = ?, status = ?, pv = ?, updated_at = ?
                 WHERE id = ?`,
            )
            .run(
                JSON.stringify({
                    root: parts.root,
                    components: parts.components,
                    ...(parts.computed === undefined ? {} : { computed: parts.computed }),
                } satisfies StoredSpec),
                JSON.stringify(parts.data),
                status,
                pv,
                now,
                id,
            );

        const updated = this.get(id);
        this.#broadcast({ type: "surface.updated", surface: updated });

        return updated;
    }

    act(surfaceId: string, raw: unknown, options: { userId?: string } = {}): SurfaceActionResult {
        return this.#act(surfaceId, raw, options.userId);
    }

    action(
        surfaceId: string,
        raw: unknown,
        options: { userId?: string } = {},
    ): SurfaceActionResult {
        return this.act(surfaceId, raw, options);
    }

    remove(id: string): void {
        const surface = this.get(id);

        this.#db.prepare("DELETE FROM surfaces WHERE id = ?").run(id);
        this.#broadcast({ type: "surface.removed", sessionId: surface.sessionId, id });
    }

    delete(id: string): void {
        this.remove(id);
    }

    #act(surfaceId: string, raw: unknown, explicitUserId?: string): SurfaceActionResult {
        if (!isRecord(raw)) {
            throw new AppError("invalid", "An action is { pv, set?, event? }");
        }

        if (new TextEncoder().encode(JSON.stringify(raw)).byteLength > MAX_ACTION_BYTES) {
            throw new AppError("invalid", "An action is { pv, set?, event? }, up to 16 KB");
        }

        const parsed = SurfaceActSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid surface action",
            );
        }

        if (parsed.data.set === undefined && parsed.data.event === undefined) {
            throw new AppError("invalid", "An action sets a value or presses a button");
        }

        if (parsed.data.set !== undefined && Object.keys(parsed.data.set).length > 20) {
            throw new AppError("invalid", "set is an object of up to 20 paths");
        }

        const userId = parsed.data.userId ?? explicitUserId ?? "local";

        if (
            !this.#limiter.allow(
                `surface-action:${userId}:${surfaceId}`,
                this.#actionRateLimit,
                this.#actionWindowMs,
            )
        ) {
            throw new AppError("rate_limited", "Too many actions at once: wait a moment");
        }

        const row = this.#getRow(surfaceId);
        const current = rowToSurface(row);

        if (parsed.data.pv !== current.pv) {
            throw new AppError("conflict", "The card changed: look again");
        }

        if (current.status !== "open") {
            throw new AppError("conflict", `This card is ${current.status}`);
        }

        const spec = storedSpec(row);
        const parts: SurfaceParts = {
            root: spec.root,
            components: spec.components,
            data: structuredClone(current.data),
            ...(spec.computed === undefined ? {} : { computed: spec.computed }),
        };

        for (const [path, value] of Object.entries(parsed.data.set ?? {})) {
            const binding = bindingFor(parts, path);

            if (binding === undefined) {
                throw new AppError("invalid", "That cannot be changed");
            }

            if (controlDisabled(parts, binding.control)) {
                throw new AppError("conflict", "That field is off now");
            }

            const checked = binding.check(value);

            if (!setDataPath(parts.data, path, checked)) {
                throw new AppError("invalid", "That cannot be changed");
            }
        }

        let eventResult: SurfaceActionResult["event"];

        if (parsed.data.event !== undefined) {
            const component = parts.components[parsed.data.event];

            if (
                component === undefined ||
                component.type !== "Button" ||
                !isRecord(component.action) ||
                !isRecord(component.action.event)
            ) {
                throw new AppError("invalid", "No such button on this card");
            }

            const actionEvent = component.action.event;
            const scope = {
                data: parts.data,
                computed: evaluateComputed(spec.computed, parts.data),
            };

            if (component.disabled !== undefined && Boolean(evaluate(component.disabled, scope))) {
                throw new AppError("conflict", "That button is off now");
            }

            const values: Record<string, unknown> = {};
            const contextExpr = isRecord(actionEvent.context) ? actionEvent.context : {};

            for (const [name, expr] of Object.entries(contextExpr)) {
                values[name] = evaluate(expr, scope) ?? null;
            }

            if (new TextEncoder().encode(JSON.stringify(values)).byteLength > 16 * 1024) {
                throw new AppError("too_large", "The values of this action are too large");
            }

            eventResult = {
                name: String(actionEvent.name ?? ""),
                values,
            };
        }

        const now = this.#now();

        this.#db
            .prepare("UPDATE surfaces SET data_json = ?, updated_at = ? WHERE id = ?")
            .run(JSON.stringify(parts.data), now, surfaceId);

        const updated = this.get(surfaceId);
        this.#broadcast({ type: "surface.updated", surface: updated });

        return {
            ok: true,
            surface: updated,
            pv: updated.pv,
            status: updated.status,
            data: updated.data,
            ...(eventResult === undefined ? {} : { event: eventResult }),
        };
    }

    #getRow(id: string): SurfaceRow {
        const row = this.#db.prepare("SELECT * FROM surfaces WHERE id = ?").get(id) as
            SurfaceRow | undefined;

        if (row === undefined) {
            throw new AppError("not_found", `Surface ${id} not found`);
        }

        return row;
    }
}
