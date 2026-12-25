import type { WorkspaceEntry } from "@pi-pocket/shared";

/** Returns the zero-based nesting depth of a workspace-relative path. */
export function entryDepth(path: string): number {
    let depth = 0;

    for (let index = 0; index < path.length; index += 1) {
        if (path.charCodeAt(index) === 47) {
            depth += 1;
        }
    }

    return depth;
}

/**
 * Filters a flat workspace entry list down to entries whose ancestor directories are all expanded.
 * Original entry references are preserved so Solid `<For>` keeps row DOM nodes stable across toggles.
 */
export function getVisibleEntries(
    entries: readonly WorkspaceEntry[],
    expandedDirs: ReadonlySet<string>,
): WorkspaceEntry[] {
    return entries.filter((entry) => {
        let slashIndex = entry.path.indexOf("/");

        while (slashIndex !== -1) {
            if (!expandedDirs.has(entry.path.slice(0, slashIndex))) {
                return false;
            }

            slashIndex = entry.path.indexOf("/", slashIndex + 1);
        }

        return true;
    });
}

/** Returns a new expanded-directory set with `path` toggled on or off. */
export function toggleExpandedDir(expandedDirs: ReadonlySet<string>, path: string): Set<string> {
    const next = new Set(expandedDirs);

    if (next.has(path)) {
        next.delete(path);
    } else {
        next.add(path);
    }

    return next;
}
