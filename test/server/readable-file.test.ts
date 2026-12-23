import { cleanUp, root } from "../support/helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, test } from "vitest";
import { createUploadGrant } from "../../src/server/workspace/file-policy.ts";

afterAll(() => cleanUp());

test("an unexpected data directory grants no transferable upload references", async () => {
    const dataDir = join(root, "other-data");
    const sample = join(dataDir, "uploads", "17", "sample.txt");

    mkdirSync(dirname(sample), { recursive: true });
    writeFileSync(sample, "sample");
    const grant = createUploadGrant({
        dataDir,
        canonicalDataDir: join(root, "original-data"),
        managedStorage: {
            root: () => assert.fail("unexpected root"),
            uploadFolder: () => undefined,
        },
        agentDir: join(root, "agent"),
        session: "17",
        ancestors: new Set(),
        inherited: [],
    });

    assert.equal(
        await grant("17/sample.txt", {
            size: 6,
            sha256: createHash("sha256").update("sample").digest("hex"),
        }),
        undefined,
    );
});

test("an upload grant checks current folder identity on each use", async () => {
    const dataDir = join(root, "identity-data");
    const uploads = join(dataDir, "uploads");
    const folder = join(uploads, "17");
    const sample = join(folder, "sample.txt");
    const bytes = "example";
    const issued = {
        size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    let present = true;

    mkdirSync(folder, { recursive: true });
    writeFileSync(sample, bytes);
    const grant = createUploadGrant({
        dataDir,
        canonicalDataDir: dataDir,
        managedStorage: { root: () => uploads, uploadFolder: () => (present ? folder : undefined) },
        agentDir: join(root, "agent"),
        session: "17",
        ancestors: new Set(),
        inherited: [],
    });

    assert.deepEqual(await grant("17/sample.txt", issued), issued);
    present = false;
    assert.equal(await grant("17/sample.txt", issued), undefined);
});
