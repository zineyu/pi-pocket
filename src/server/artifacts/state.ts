/**
 * What an artifact's page saves for the person using it (`pocket.state` in the page, `web/artifact-bridge.js`): one
 * JSON value for each artifact, person, and session, kept apart from the artifact's versions and from Pi's context.
 * A page names a schema to tell old values from new ones: a value saved under another schema reads as none.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type CheckpointInfo,
    type ConversationId,
    defineDoc,
    type Harness,
} from "@earendil-works/pi-durable";
import type { User } from "../kernel/config.ts";
import { ArtifactsDoc } from "../docs.ts";
import { AppError } from "../kernel/errors.ts";

export type ArtifactStateDeps = { readonly harness: Pick<Harness, "snapshot" | "commit"> };

const rebasedOnDelete = {
    checkpointWhen: (_value: unknown, ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64 ||
        (ops as readonly (readonly [string, (readonly unknown[])?])[]).some(
            (op) => op[0] === "d" && (op[1]?.length ?? 0) <= 2,
        ),
};

/** What one person saved for one artifact (`artifact-state.ts`): a JSON value, the page's schema label, and when. */
export type ArtifactStateValue = { value: JsonValue; schema?: string; at: number };

/**
 * What artifact pages save for the people who use them, by artifact id, then person id: a filter, a form's inputs. It is
 * not in the model's context, and a fork starts with none: each person's state stays in the session it was saved in.
 */
export const ArtifactStateDoc = defineDoc<{
    items: Record<string, Record<string, ArtifactStateValue>>;
}>({
    kind: "pocket.artifact-state",
    version: 1,
    ...rebasedOnDelete,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/** The most one value may take, as JSON. */
export const STATE_BYTES = 16 * 1024;
/**
 * The most values one session keeps, artifacts times the people who saved for them: with `STATE_BYTES`, under 5 MB.
 * A person removed from the app keeps their values until the session goes, counted here.
 */
const MAX_VALUES = 300;
/** How many saves one person may make for one artifact within `WINDOW_MS`: a page saves as its controls change. */
const SAVES = 20;
const WINDOW_MS = 10_000;
const SCHEMA = /^[A-Za-z0-9._:-]{1,64}$/;

/** The recent saves of each person, artifact, and session: memory only, as a limit needs no more. */
const recent = new Map<string, number[]>();

/** The schema label a page gives, checked: up to 64 letters, digits, and `. _ : -`. */
function schemaOf(schema: unknown): string | undefined {
    if (schema === undefined || schema === null || schema === "") {
        return undefined;
    }

    if (typeof schema !== "string" || !SCHEMA.test(schema)) {
        throw new AppError("invalid", "A schema is up to 64 letters, digits, and . _ : -");
    }

    return schema;
}

/** The artifact must be one of the session's own: an id names no other session's, nor `__proto__`. */
async function requireArtifact(app: ArtifactStateDeps, id: ConversationId, artifact: string) {
    const index = await app.harness.snapshot(ArtifactsDoc, id, BACKGROUND_CONTEXT);

    if (index === undefined || !Object.hasOwn(index.items, artifact)) {
        throw new AppError("not_found", "No such artifact");
    }
}

/** What this person saved for the artifact, or null: none, or saved under another schema. */
export async function readState(
    app: ArtifactStateDeps,
    id: ConversationId,
    user: User,
    artifact: string,
    schema: unknown,
): Promise<{ state: JsonValue | null; at: number | null }> {
    const wanted = schemaOf(schema);

    await requireArtifact(app, id, artifact);

    const doc = await app.harness.snapshot(ArtifactStateDoc, id, BACKGROUND_CONTEXT);
    const mine =
        doc !== undefined && Object.hasOwn(doc.items, artifact)
            ? doc.items[artifact]![user.id]
            : undefined;

    if (mine === undefined || mine.schema !== wanted) {
        return { state: null, at: null };
    }

    return { state: mine.value, at: mine.at };
}

/**
 * Save this person's value for the artifact, or clear it with null. Throws 413 past `STATE_BYTES`, 429 past `SAVES` in
 * `WINDOW_MS`, and 409 when the session keeps `MAX_VALUES` already.
 */
export async function writeState(
    app: ArtifactStateDeps,
    id: ConversationId,
    user: User,
    artifact: string,
    body: { state?: unknown; schema?: unknown },
): Promise<{ at: number | null }> {
    const schema = schemaOf(body.schema);
    const value = (body.state ?? null) as JsonValue;

    if (Buffer.byteLength(JSON.stringify(value)) > STATE_BYTES) {
        throw new AppError("too_large", `A page may save up to ${STATE_BYTES / 1024} KB`);
    }

    await requireArtifact(app, id, artifact);

    const now = Date.now();
    const key = `${id}\n${user.id}\n${artifact}`;
    const saves = (recent.get(key) ?? []).filter((at) => at > now - WINDOW_MS);

    if (saves.length >= SAVES) {
        throw new AppError("rate_limited", "The page saves too often: wait a moment");
    }

    recent.set(key, [...saves, now]);

    // Keep the memory small: forget those with no save in the window.
    if (recent.size > 5000) {
        for (const [each, times] of recent) {
            if (times.at(-1)! <= now - WINDOW_MS) {
                recent.delete(each);
            }
        }
    }

    return app.harness.commit(async (tx) => {
        // Deleted since the check above (`artifacts.ts`): its state went with it, and must not come back.
        if (!Object.hasOwn((await tx.doc(ArtifactsDoc, id)).items, artifact)) {
            throw new AppError("not_found", "No such artifact");
        }

        const doc = await tx.doc(ArtifactStateDoc, id);
        const own = Object.hasOwn(doc.items, artifact);

        // The artifact's entry stays, empty: deleting it stores the whole document again (`rebasedOnDelete`).
        if (value === null) {
            if (own) {
                delete doc.items[artifact]![user.id];
            }

            return { at: null };
        }

        const count = Object.values(doc.items).reduce(
            (sum, people) => sum + Object.keys(people).length,
            0,
        );
        const fresh = !own || doc.items[artifact]![user.id] === undefined;

        if (fresh && count >= MAX_VALUES) {
            throw new AppError("conflict", "This session keeps no more saved pages");
        }

        if (!own) {
            doc.items[artifact] = {};
        }

        doc.items[artifact]![user.id] = {
            value,
            ...(schema === undefined ? {} : { schema }),
            at: now,
        };

        return { at: now };
    }, BACKGROUND_CONTEXT);
}
