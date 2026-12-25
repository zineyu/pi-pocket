import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { WorkspaceEntry } from "@pi-pocket/shared";
import { entryDepth, getVisibleEntries, toggleExpandedDir } from "../src/lib/file-tree";

const SAMPLE_ENTRIES: WorkspaceEntry[] = [
    { path: "app", name: "app", kind: "directory", size: null },
    { path: "app/index.ts", name: "index.ts", kind: "file", size: 12 },
    { path: "apps", name: "apps", kind: "directory", size: null },
    { path: "apps/web", name: "web", kind: "directory", size: null },
    { path: "apps/web/src", name: "src", kind: "directory", size: null },
    { path: "apps/web/src/App.tsx", name: "App.tsx", kind: "file", size: 42 },
    { path: "apps/web/package.json", name: "package.json", kind: "file", size: 8 },
    { path: "README.md", name: "README.md", kind: "file", size: 100 },
];

describe("file tree helpers", () => {
    test("computes nesting depth from slash count", () => {
        assert.equal(entryDepth("README.md"), 0);
        assert.equal(entryDepth("apps"), 0);
        assert.equal(entryDepth("apps/web"), 1);
        assert.equal(entryDepth("apps/web/src/App.tsx"), 3);
    });

    test("shows only top-level entries when nothing is expanded", () => {
        const visible = getVisibleEntries(SAMPLE_ENTRIES, new Set());

        assert.deepEqual(
            visible.map((entry) => entry.path),
            ["app", "apps", "README.md"],
        );
    });

    test("expanding a directory reveals only direct children", () => {
        const visible = getVisibleEntries(SAMPLE_ENTRIES, new Set(["apps"]));

        assert.deepEqual(
            visible.map((entry) => entry.path),
            ["app", "apps", "apps/web", "README.md"],
        );
    });

    test("nested expansion is preserved when collapsing and re-expanding a parent", () => {
        const nestedExpanded = new Set(["apps", "apps/web", "apps/web/src"]);

        assert.deepEqual(
            getVisibleEntries(SAMPLE_ENTRIES, nestedExpanded).map((entry) => entry.path),
            [
                "app",
                "apps",
                "apps/web",
                "apps/web/src",
                "apps/web/src/App.tsx",
                "apps/web/package.json",
                "README.md",
            ],
        );

        const parentCollapsed = toggleExpandedDir(nestedExpanded, "apps");

        assert.equal(parentCollapsed.has("apps/web"), true);
        assert.equal(parentCollapsed.has("apps/web/src"), true);
        assert.deepEqual(
            getVisibleEntries(SAMPLE_ENTRIES, parentCollapsed).map((entry) => entry.path),
            ["app", "apps", "README.md"],
        );

        const parentReexpanded = toggleExpandedDir(parentCollapsed, "apps");

        assert.deepEqual(
            getVisibleEntries(SAMPLE_ENTRIES, parentReexpanded).map((entry) => entry.path),
            [
                "app",
                "apps",
                "apps/web",
                "apps/web/src",
                "apps/web/src/App.tsx",
                "apps/web/package.json",
                "README.md",
            ],
        );
    });

    test("sibling directory prefixes do not leak descendants", () => {
        const visible = getVisibleEntries(SAMPLE_ENTRIES, new Set(["app"]));

        assert.deepEqual(
            visible.map((entry) => entry.path),
            ["app", "app/index.ts", "apps", "README.md"],
        );
    });

    test("preserves original WorkspaceEntry object references", () => {
        const visible = getVisibleEntries(SAMPLE_ENTRIES, new Set(["apps", "apps/web"]));

        assert.equal(visible[0], SAMPLE_ENTRIES[0]);
        assert.equal(visible[1], SAMPLE_ENTRIES[2]);
        assert.equal(visible[2], SAMPLE_ENTRIES[3]);
        assert.equal(visible[3], SAMPLE_ENTRIES[4]);
        assert.equal(visible[4], SAMPLE_ENTRIES[6]);
        assert.equal(visible[5], SAMPLE_ENTRIES[7]);
    });

    test("toggleExpandedDir updates membership without mutating input", () => {
        const initial = new Set(["apps"]);
        const expanded = toggleExpandedDir(initial, "apps/web");

        assert.deepEqual([...initial], ["apps"]);
        assert.deepEqual([...expanded], ["apps", "apps/web"]);

        const collapsed = toggleExpandedDir(expanded, "apps");

        assert.deepEqual([...expanded], ["apps", "apps/web"]);
        assert.deepEqual([...collapsed], ["apps/web"]);
    });
});
