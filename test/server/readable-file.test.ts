import { cleanUp, root } from "../support/helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, test } from "vitest";
import { filePolicy } from "../../src/server/workspace/file-policy.ts";

afterAll(() => cleanUp());
test("an unexpected data directory grants neither upload paths nor transferable references", async () => {
    const dataDir = join(root, "other-data");
    const sample = join(dataDir, "uploads", "17", "sample.txt");

    mkdirSync(dirname(sample), { recursive: true });
    writeFileSync(sample, "sample");
    const policy = filePolicy({
        dataDir,
        canonicalDataDir: join(root, "original-data"),
        managedStorage: {
            root: () => assert.fail("unexpected root"),
            uploadFolder: () => undefined,
        },
        agentDir: join(root, "agent"),
        cwd: root,
        session: "17",
        ancestors: new Set(),
        inherited: [],
        unrestrictedWorkspace: true,
    });

    assert.equal(policy.file(sample), undefined);
    assert.equal(await policy.grant("17/sample.txt"), undefined);
    assert.deepEqual(policy.children(dataDir), []);
});

test("a file policy checks current folder identity on each use", async () => {
    const dataDir = join(root, "identity-data");
    const uploads = join(dataDir, "uploads");
    const folder = join(uploads, "17");
    const sample = join(folder, "sample.txt");
    let present = true;

    mkdirSync(folder, { recursive: true });
    writeFileSync(sample, "example");
    const policy = filePolicy({
        dataDir,
        canonicalDataDir: dataDir,
        managedStorage: { root: () => uploads, uploadFolder: () => (present ? folder : undefined) },
        agentDir: join(root, "agent"),
        cwd: root,
        session: "17",
        ancestors: new Set(),
        inherited: [],
        unrestrictedWorkspace: true,
    });

    assert.equal(policy.file(sample), sample);
    assert.deepEqual(policy.children(uploads), ["17"]);
    present = false;
    assert.equal(policy.file(sample), undefined);
    assert.deepEqual(policy.children(uploads), []);
    assert.equal(await policy.allow(sample), false);
});
