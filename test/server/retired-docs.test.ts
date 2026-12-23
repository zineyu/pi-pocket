import { cleanUp, openApp, root, scriptedModel } from "../support/helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, test } from "vitest";
import { RETIRED_DOCUMENT_KINDS } from "../../src/server/infra/retired-docs.ts";

const dataDir = join(root, "retired-docs");

afterAll(() => {
    cleanUp();
});

test("startup removes retired document rows, revisions, and record IDs", async () => {
    assert.deepEqual(
        [...RETIRED_DOCUMENT_KINDS].sort(),
        [
            "pocket.artifact-shares",
            "pocket.design-comments",
            "pocket.linked-session-relay",
            "pocket.public-links",
            "pocket.spend",
        ].sort(),
    );

    const first = await openApp(scriptedModel(), dataDir);

    await first.close();

    const dbPath = join(dataDir, "pocket.sqlite");
    const db = new DatabaseSync(dbPath);
    const insertRecord = db.prepare(
        "INSERT INTO record_ids (id, record_type) VALUES (?, 'document')",
    );
    const insertDoc = db.prepare(
        `INSERT INTO documents (id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record)
         VALUES (?, ?, 0, '', 'session', 0, 1, NULL, ?)`,
    );
    const insertRevision = db.prepare(
        `INSERT INTO document_revisions (document_id, seq, kind, version, content)
         VALUES (?, 1, 'base', 1, '{}')`,
    );

    const ids = RETIRED_DOCUMENT_KINDS.map((_, index) => 900_001 + index);

    RETIRED_DOCUMENT_KINDS.forEach((kind, index) => {
        const id = ids[index]!;

        insertRecord.run(id);
        insertDoc.run(
            id,
            kind,
            JSON.stringify({ id, kind, scope: { kind: "session" }, createdAt: 1 }),
        );
        insertRevision.run(id);
    });
    db.close();

    const reopened = await openApp(scriptedModel(), dataDir);

    try {
        const check = new DatabaseSync(dbPath, { readOnly: true });
        const placeholders = RETIRED_DOCUMENT_KINDS.map(() => "?").join(",");
        const documents = check
            .prepare(`SELECT count(*) AS n FROM documents WHERE kind IN (${placeholders})`)
            .get(...RETIRED_DOCUMENT_KINDS) as { n: number };
        const idPlaceholders = ids.map(() => "?").join(",");
        const revisions = check
            .prepare(
                `SELECT count(*) AS n FROM document_revisions WHERE document_id IN (${idPlaceholders})`,
            )
            .get(...ids) as { n: number };
        const records = check
            .prepare(`SELECT count(*) AS n FROM record_ids WHERE id IN (${idPlaceholders})`)
            .get(...ids) as { n: number };

        check.close();
        assert.equal(documents.n, 0);
        assert.equal(revisions.n, 0);
        assert.equal(records.n, 0);
    } finally {
        await reopened.close();
    }
});
