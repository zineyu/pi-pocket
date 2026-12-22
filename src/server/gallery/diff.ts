/**
 * What an update changes in a file, as a unified diff (`git diff`'s form, which the web app's diff viewer reads).
 * Compares lines only (ignoring CRLF/LF and trailing-newline differences), falling back to a full replacement past
 * `MAX_EDITS`.
 */
import { structuredPatch } from "diff";

const CONTEXT = 3;
const MAX_EDITS = 2000;

function normalizeLines(text: string): string {
    if (text === "") {
        return "";
    }

    const lf = text.replace(/\r\n/g, "\n");

    return lf.endsWith("\n") ? lf : `${lf}\n`;
}

/**
 * A file's change as a unified diff, `""` when nothing changed. `before` null is a file the update adds, `after` null
 * one it removes; text undefined on either side is a file that is not text.
 */
export function fileDiff(
    name: string,
    before: string | null | undefined,
    after: string | null | undefined,
): string {
    if (before === after) {
        return "";
    }

    const head = [
        `diff --git a/${name} b/${name}`,
        ...(before === null ? ["new file mode 100644"] : []),
        ...(after === null ? ["deleted file mode 100644"] : []),
    ];

    if (before === undefined || after === undefined) {
        return [...head, `Binary files a/${name} and b/${name} differ`, ""].join("\n");
    }

    const oldFile = before === null ? "/dev/null" : `a/${name}`;
    const newFile = after === null ? "/dev/null" : `b/${name}`;
    const oldText = normalizeLines(before ?? "");
    const newText = normalizeLines(after ?? "");
    const patch = structuredPatch(oldFile, newFile, oldText, newText, undefined, undefined, {
        context: CONTEXT,
        maxEditLength: MAX_EDITS,
    });
    const out = [...head, `--- ${oldFile}`, `+++ ${newFile}`];

    if (patch === undefined) {
        const oldLines = oldText === "" ? [] : oldText.slice(0, -1).split("\n");
        const newLines = newText === "" ? [] : newText.slice(0, -1).split("\n");

        out.push(
            `@@ -${oldLines.length === 0 ? 0 : 1},${oldLines.length} +${newLines.length === 0 ? 0 : 1},${newLines.length} @@`,
            ...oldLines.map((line) => `-${line}`),
            ...newLines.map((line) => `+${line}`),
        );
    } else {
        for (const hunk of patch.hunks) {
            out.push(
                `@@ -${hunk.oldLines === 0 ? 0 : hunk.oldStart},${hunk.oldLines} +${hunk.newLines === 0 ? 0 : hunk.newStart},${hunk.newLines} @@`,
            );

            for (const line of hunk.lines) {
                if (!line.startsWith("\\ ")) {
                    out.push(line);
                }
            }
        }
    }

    return [...out, ""].join("\n");
}
