/**
 * Startup cleanup for durable document kinds that Pi Pocket no longer defines. Runs before `SqliteStorage.open()`, so
 * Pi Durable has no cached document trackers when the rows and their revisions are deleted.
 */
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";

/** Historical document kinds removed from the active document table. */
export const RETIRED_DOCUMENT_KINDS = [
    "pocket.artifact-shares",
    "pocket.design-comments",
    "pocket.linked-session-relay",
    "pocket.public-links",
    "pocket.spend",
] as const;

const CHUNK = 5_000;

/** Deletes retired document rows, their revisions, and their record IDs. Returns the number of rows deleted. */
export async function purgeRetiredDocuments(db: NodeSqliteDatabase): Promise<number> {
    const hasDocuments = await db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'documents'",
    );

    if (hasDocuments === undefined) {
        return 0;
    }

    const hasRecordIds =
        (await db.get(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'record_ids'",
        )) !== undefined;

    return db.transaction(async (tx) => {
        const placeholders = RETIRED_DOCUMENT_KINDS.map(() => "?").join(",");
        const rows = (await tx.all(
            `SELECT id FROM documents WHERE kind IN (${placeholders})`,
            ...RETIRED_DOCUMENT_KINDS,
        )) as { id: number }[];
        const ids = rows.map((row) => Number(row.id));

        if (ids.length === 0) {
            return 0;
        }

        let deleted = 0;

        for (let offset = 0; offset < ids.length; offset += CHUNK) {
            const json = JSON.stringify(ids.slice(offset, offset + CHUNK));

            deleted += await tx.runCounted(
                "DELETE FROM document_revisions WHERE document_id IN (SELECT value FROM json_each(?))",
                json,
            );
            deleted += await tx.runCounted(
                "DELETE FROM documents WHERE id IN (SELECT value FROM json_each(?))",
                json,
            );

            if (hasRecordIds) {
                deleted += await tx.runCounted(
                    "DELETE FROM record_ids WHERE id IN (SELECT value FROM json_each(?))",
                    json,
                );
            }
        }

        return deleted;
    });
}
