import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
    readJsonFileSync,
    writeFileAtomic,
    writeFileAtomicSync,
    writeJsonAtomic,
    writeJsonAtomicSync,
} from "../../src/server/kernel/json-file.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-json-file-"));

    tempDirs.push(dir);

    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();

        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

describe("json-file atomic writes", () => {
    test("writeFileAtomicSync creates parent dirs, enforces 0o600 on POSIX, overwrites, and leaves no temp files", () => {
        const dir = makeTempDir();
        const nested = join(dir, "a", "b");
        const file = join(nested, "data.txt");

        writeFileAtomicSync(file, "first");
        assert.equal(readFileSync(file, "utf8"), "first");

        if (process.platform !== "win32") {
            assert.equal(statSync(file).mode & 0o777, 0o600);
        }

        writeFileAtomicSync(file, "second", { flush: true });
        assert.equal(readFileSync(file, "utf8"), "second");
        assert.deepEqual(readdirSync(nested), ["data.txt"]);
    });

    test("writeJsonAtomicSync formats with tab+newline by default, supports compact and custom indent", () => {
        const dir = makeTempDir();
        const defaultFile = join(dir, "default.json");
        const compactFile = join(dir, "compact.json");
        const twoSpaceFile = join(dir, "two-space.json");
        const value = { a: 1, b: [true] };

        writeJsonAtomicSync(defaultFile, value);
        assert.equal(readFileSync(defaultFile, "utf8"), `${JSON.stringify(value, null, "\t")}\n`);

        writeJsonAtomicSync(compactFile, value, { indent: undefined, trailingNewline: false });
        assert.equal(readFileSync(compactFile, "utf8"), JSON.stringify(value));

        writeJsonAtomicSync(twoSpaceFile, value, { indent: 2 });
        assert.equal(readFileSync(twoSpaceFile, "utf8"), `${JSON.stringify(value, null, 2)}\n`);
    });

    test("writeFileAtomic supports concurrent writes without temp-file collisions", async () => {
        const dir = makeTempDir();
        const file = join(dir, "concurrent.json");

        await Promise.all(
            Array.from({ length: 16 }, (_, index) =>
                writeJsonAtomic(file, { index }, { indent: undefined }),
            ),
        );

        const parsed = readJsonFileSync<{ index: number }>(file);

        assert.equal(typeof parsed?.index, "number");
        assert.deepEqual(readdirSync(dir), ["concurrent.json"]);
    });

    test("writeFileAtomic cleans up temp file and preserves original when beforeRename throws", async () => {
        const dir = makeTempDir();
        const file = join(dir, "guarded.json");

        writeJsonAtomicSync(file, { ok: true }, { indent: undefined, trailingNewline: false });

        let seenTemp = "";

        await assert.rejects(
            () =>
                writeJsonAtomic(
                    file,
                    { ok: false },
                    {
                        beforeRename: (temp) => {
                            seenTemp = temp;
                            assert.ok(readFileSync(temp, "utf8").includes('"ok": false'));

                            throw new Error("rejected");
                        },
                    },
                ),
            /rejected/,
        );

        assert.ok(seenTemp !== "");
        assert.equal(readFileSync(file, "utf8"), '{"ok":true}');
        assert.deepEqual(readdirSync(dir), ["guarded.json"]);
    });

    test("writeFileAtomic cleans up temp file when rename fails", async () => {
        const dir = makeTempDir();
        const targetIsDir = join(dir, "existing-dir");

        mkdirSync(targetIsDir);

        await assert.rejects(() => writeFileAtomic(targetIsDir, "nope"));
        assert.deepEqual(readdirSync(dir), ["existing-dir"]);
    });

    test("readJsonFileSync handles missing, malformed, rejected, and valid files", () => {
        const dir = makeTempDir();
        const missing = join(dir, "missing.json");
        const corrupt = join(dir, "corrupt.json");
        const valid = join(dir, "valid.json");

        assert.equal(readJsonFileSync(missing), undefined);

        writeFileAtomicSync(corrupt, "{not-json");
        assert.equal(readJsonFileSync(corrupt), undefined);

        writeJsonAtomicSync(valid, { count: 42 });
        assert.deepEqual(readJsonFileSync(valid), { count: 42 });
        assert.equal(
            readJsonFileSync(valid, (raw) =>
                typeof raw === "object" && raw !== null && "count" in raw
                    ? Number((raw as { count: unknown }).count)
                    : undefined,
            ),
            42,
        );
        assert.equal(
            readJsonFileSync(valid, () => undefined),
            undefined,
        );
    });
});
