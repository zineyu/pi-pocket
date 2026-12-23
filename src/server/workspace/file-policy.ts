/** Upload grant verification: resolve protected roots and the fork's grants once before checking references. */
import { realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { matchesUpload, uploadContent, type UploadContent } from "../artifacts/upload-content.ts";

function real(path: string): string | undefined {
    try {
        return realpathSync.native(path);
    } catch {
        return undefined;
    }
}

function inside(root: string, path: string): boolean {
    return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

// Use a conservative comparison only to identify protected names, never to grant access. Even a Linux host can mount
// a case-insensitive volume. An ambiguous spelling on a case-sensitive volume is denied, not treated as the store.
function protectedName(path: string): string {
    return path.normalize("NFC").toLowerCase();
}

function rootNames(...paths: (string | undefined)[]): string[] {
    return [...new Set(paths.flatMap((path) => (path === undefined ? [] : [protectedName(path)])))];
}

function ambiguousWindowsPath(path: string): boolean {
    return (
        process.platform === "win32" &&
        (path.startsWith("\\\\") || path.slice(2).includes(":") || /[. ](?:\\|$)/u.test(path))
    );
}

function regular(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

const reference = /^([1-9]\d*)\/([^/\\\x00-\x1f]+)$/u;

export function createUploadGrant(options: {
    dataDir: string;
    canonicalDataDir: string;
    managedStorage: {
        root(store: "uploads"): string;
        uploadFolder(id: number): string | undefined;
    };
    agentDir: string;
    session: string;
    ancestors: ReadonlySet<string>;
    inherited: unknown;
    content?: Record<string, UploadContent>;
}): (ref: string, issued?: UploadContent) => Promise<UploadContent | undefined> {
    const namedData = resolve(options.dataDir);
    const data = real(namedData);
    const uploads = data === undefined ? undefined : join(data, "uploads");
    const actualUploads = uploads === undefined ? undefined : real(uploads);
    const storeIntact =
        data === options.canonicalDataDir && uploads !== undefined && uploads === actualUploads;
    const agentNames = rootNames(resolve(options.agentDir), real(options.agentDir));
    const namedUploads = join(namedData, "uploads");
    const uploadNames = rootNames(namedUploads, uploads, actualUploads);
    const inherited = new Map<string, Map<string, UploadContent>>();

    for (const ref of Array.isArray(options.inherited) ? options.inherited : []) {
        const match = typeof ref === "string" && reference.exec(ref);

        if (!match || !options.ancestors.has(match[1]!) || [".", ".."].includes(match[2]!)) {
            continue;
        }

        const content = uploadContent(options.content?.[ref]);

        if (!content) {
            continue;
        }

        const names = inherited.get(match[1]!) ?? new Map<string, UploadContent>();

        names.set(match[2]!, content);
        inherited.set(match[1]!, names);
    }

    function verifiedFolder(source?: string): boolean {
        try {
            if (uploads === undefined || options.managedStorage.root("uploads") !== uploads) {
                return false;
            }

            return (
                source === undefined ||
                options.managedStorage.uploadFolder(Number(source)) === join(uploads, source)
            );
        } catch {
            return false;
        }
    }

    return async (ref: string, issued?: UploadContent): Promise<UploadContent | undefined> => {
        const match = reference.exec(ref);

        if (
            !storeIntact ||
            !match ||
            [".", ".."].includes(match[2]!) ||
            data === undefined ||
            uploads === undefined
        ) {
            return undefined;
        }

        const path = join(uploads, match[1]!, match[2]!);
        const target = real(path);

        if (target === undefined || ambiguousWindowsPath(path) || ambiguousWindowsPath(target)) {
            return undefined;
        }

        const named = protectedName(path);
        const resolved = protectedName(target);
        const under = (roots: string[]) =>
            roots.some((root) => inside(root, named) || inside(root, resolved));

        if (under(agentNames) || !inside(uploads, target) || !verifiedFolder()) {
            return undefined;
        }

        // A path written in the store must still name its own entry. Do not follow a replacement link there.
        if (
            uploadNames.some((root) => inside(root, named)) &&
            ![namedUploads, uploads].some(
                (root) => inside(root, path) && join(uploads, relative(root, path)) === target,
            )
        ) {
            return undefined;
        }

        const parts = relative(uploads, target).split(sep);
        const source = parts[0]!;

        if (!verifiedFolder(source)) {
            return undefined;
        }

        let content: UploadContent | undefined;

        if (source === options.session && match[1] === options.session) {
            content = uploadContent(issued);
        } else {
            const expected = inherited.get(source)?.get(parts[1]!);

            if (parts.length === 2 && expected && regular(target)) {
                content = expected;
            }
        }

        return content && (await matchesUpload({ path: target, content })) ? content : undefined;
    };
}
