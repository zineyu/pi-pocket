// Guards the internal module boundary after drop-in extensions were removed: owner settings no side effects by
// filename, every built-in module is loadable, and no public extension API or drop-in setup comes back. Also runs the
// reproducible matrix report in scripts/check-boundaries.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));

test("built-in modules, owner settings, and the removed drop-in API stay within their boundary", () => {
    const result = spawnSync(process.execPath, ["scripts/check-boundaries.mjs"], {
        cwd: root,
        encoding: "utf8",
    });

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /All boundary checks passed\./);
    assert.match(result.stdout, /Internal module boundary matrix/);
    assert.match(result.stdout, /PocketHost member usage/);
});
