/**
 * One commit deletes an artifact's index entry, versions, and saved state, so a restart finds it all there or all gone.
 * Asset bytes are shared by content hash: the commit lists the artifact's hashes, and a sweep, after each delete and at
 * start, retires the bytes no artifact names. Pi's own messages stay, as history.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type CheckpointInfo,
    type ConversationId,
    type Cursor,
    defineDoc,
    type Harness,
    type Tx,
} from "@earendil-works/pi-durable";
import type { User } from "../kernel/config.ts";

export type ArtifactsDeps = { readonly harness: Pick<Harness, "snapshot" | "commit"> };
import { ArtifactAssetDoc, ArtifactBodyDoc, ArtifactsDoc } from "../docs.ts";
import { ArtifactStateDoc } from "./state.ts";
import { AppError } from "../kernel/errors.ts";

const context = BACKGROUND_CONTEXT;

const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/**
 * Asset hashes that deleted artifacts used, each with the number of when it came: `artifacts.ts` retires an asset's bytes
 * once no artifact in any conversation names it, and a new version that stores the hash takes it out of here.
 */
export const ArtifactSweepDoc = defineDoc<{ seq: number; hashes: Record<string, number> }>({
    kind: "pocket.artifact-sweep",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ seq: 0, hashes: {} }),
});

/** One past its newest, or past the last one it had before a delete, so that a number never names two pages. */
export function nextVersion(
    doc: {
        items: Record<string, { versions: { version: number }[] }>;
        ended?: Record<string, number>;
    },
    id: string,
): number {
    const newest = Object.hasOwn(doc.items, id)
        ? (doc.items[id]!.versions.at(-1)?.version ?? 0)
        : 0;
    const ended = doc.ended !== undefined && Object.hasOwn(doc.ended, id) ? doc.ended[id]! : 0;

    return Math.max(newest, ended) + 1;
}

/**
 * For a commit that stores asset bytes for a new version: those hashes are in use again, so a sweep that read them as
 * unused before this commit leaves them.
 */
export async function keepAssets(tx: Tx, hashes: Iterable<string>): Promise<void> {
    const sweep = await tx.doc(ArtifactSweepDoc);

    for (const hash of hashes) {
        if (Object.hasOwn(sweep.hashes, hash)) {
            delete sweep.hashes[hash];
        }
    }
}

/** Ends after the delete answers. */
export let sweeping: Promise<unknown> = Promise.resolve();

/** Retires one artifact, or all artifacts of this conversation, in the caller's commit. */
export async function retireArtifacts(
    tx: Tx,
    conversation: ConversationId,
    only: string | null,
): Promise<number> {
    const index = await tx.doc(ArtifactsDoc, conversation);

    if (only !== null && !Object.hasOwn(index.items, only)) {
        throw new AppError("not_found", "No such artifact");
    }

    const hashes = new Set<string>();
    let count = 0;

    for (const artifact of only === null ? Object.keys(index.items) : [only]) {
        const meta = index.items[artifact]!;
        const last = nextVersion(index, artifact) - 1;

        for (const each of meta.versions) {
            for (const asset of Object.values(each.assets ?? {})) {
                hashes.add(asset.hash);
            }

            await tx.retireDoc(ArtifactBodyDoc, conversation, `${artifact}@${each.version}`);
            count++;
        }

        delete index.items[artifact];
        // An own key of `items`, so a slug the tool made: never `__proto__`.
        index.ended ??= {};
        index.ended[artifact] = last;

        const state = await tx.doc(ArtifactStateDoc, conversation);

        delete state.items[artifact];
    }

    if (hashes.size > 0) {
        const sweep = await tx.doc(ArtifactSweepDoc);

        for (const hash of hashes) {
            sweep.seq += 1;
            sweep.hashes[hash] = sweep.seq;
        }
    }

    return count;
}

/** After the commit: it reads every conversation's index, and it runs again at start if cut off. */
export function startAssetSweep(app: ArtifactsDeps): void {
    sweeping = sweepAssets(app).catch((error: unknown) => {
        console.error("Unused artifact assets could not be removed:", error);
    });
}

/** Anyone who sees the session and steers may: the API checked the seeing. */
export async function deleteArtifact(
    app: ArtifactsDeps,
    conversation: ConversationId,
    user: User,
    artifact: string,
): Promise<{ versions: number }> {
    const versions = await app.harness.commit(
        (tx) => retireArtifacts(tx, conversation, artifact),
        context,
    );

    startAssetSweep(app);

    return { versions };
}

/**
 * Reads every conversation's index, archived ones and subagents' too. A hash that a commit stored or listed again
 * during this read keeps its bytes, or waits for the next sweep.
 */
export async function sweepAssets(app: ArtifactsDeps): Promise<number> {
    const listed = { ...((await app.harness.snapshot(ArtifactSweepDoc, context))?.hashes ?? {}) };

    if (Object.keys(listed).length === 0) {
        return 0;
    }

    const used = new Set<string>();
    let cursor: Cursor | undefined;

    do {
        const page = await app.harness.commit(
            (tx) => tx.scanConversations({}, 256, cursor),
            context,
        );

        for (const { id } of page.items) {
            const index = await app.harness.snapshot(ArtifactsDoc, id, context);

            for (const meta of Object.values(index?.items ?? {})) {
                for (const version of meta.versions) {
                    for (const asset of Object.values(version.assets ?? {})) {
                        if (Object.hasOwn(listed, asset.hash)) {
                            used.add(asset.hash);
                        }
                    }
                }
            }
        }

        cursor = page.next;
    } while (cursor !== undefined);

    return app.harness.commit(async (tx) => {
        const sweep = await tx.doc(ArtifactSweepDoc);
        let gone = 0;

        for (const [hash, seq] of Object.entries(listed)) {
            if (!Object.hasOwn(sweep.hashes, hash) || sweep.hashes[hash] !== seq) {
                continue;
            }

            if (!used.has(hash)) {
                await tx.retireDoc(ArtifactAssetDoc, hash);
                gone += 1;
            }

            delete sweep.hashes[hash];
        }

        return gone;
    }, context);
}
