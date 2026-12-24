import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { AppError } from "@pi-pocket/shared";

export const NO_FOLLOW_READ_FLAGS =
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface ResolvedWorkspacePath {
    readonly root: string;
    readonly absolute: string;
    readonly relative: string;
    readonly real: string;
}

export interface OpenedNoFollowFile extends ResolvedWorkspacePath {
    readonly handle: FileHandle;
    readonly stat: Stats;
}

function normalizeRelativePath(input: string): string {
    if (input.includes("\0")) {
        throw new AppError("invalid", "Path contains a NUL byte");
    }

    if (isAbsolute(input)) {
        throw new AppError("forbidden", "Path must be relative to the workspace");
    }

    const normalized = input.replaceAll("\\", "/").trim();

    if (normalized === "" || normalized === ".") {
        return ".";
    }

    const segments = normalized
        .split("/")
        .filter((segment) => segment.length > 0 && segment !== ".");

    if (segments.some((segment) => segment === "..")) {
        throw new AppError("forbidden", "Path escapes the workspace");
    }

    return segments.length === 0 ? "." : segments.join("/");
}

function isWithin(root: string, candidate: string): boolean {
    const rel = relative(root, candidate);

    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Walk every path segment with lstat and reject symlinks and escapes before touching the file. */
export async function resolveNoFollow(
    root: string,
    relativePath: string,
): Promise<ResolvedWorkspacePath> {
    const rootAbs = resolve(root);
    let rootReal: string;

    try {
        rootReal = await realpath(rootAbs);
    } catch {
        throw new AppError("not_found", "Workspace folder not found");
    }

    const normalized = normalizeRelativePath(relativePath);
    const absolute = resolve(rootAbs, normalized);

    if (!isWithin(rootAbs, absolute)) {
        throw new AppError("forbidden", "Path escapes the workspace");
    }

    if (normalized !== ".") {
        let current = rootAbs;

        for (const segment of normalized.split("/")) {
            current = resolve(current, segment);
            let stat: Stats;

            try {
                stat = await lstat(current);
            } catch {
                throw new AppError("not_found", `Path not found: ${normalized}`);
            }

            if (stat.isSymbolicLink()) {
                throw new AppError("forbidden", "Symbolic links are not followed");
            }

            if (!isWithin(rootAbs, current)) {
                throw new AppError("forbidden", "Path escapes the workspace");
            }
        }
    }

    let real: string;

    try {
        real = await realpath(absolute);
    } catch {
        throw new AppError("not_found", `Path not found: ${normalized}`);
    }

    if (!isWithin(rootReal, real)) {
        throw new AppError("forbidden", "Path escapes the workspace");
    }

    return {
        root: rootReal,
        absolute,
        relative: normalized,
        real,
    };
}

/** Open a regular file with O_NOFOLLOW after segment-level validation and inode verification. */
export async function openNoFollow(
    root: string,
    relativePath: string,
): Promise<OpenedNoFollowFile> {
    const resolved = await resolveNoFollow(root, relativePath);
    const before = await lstat(resolved.absolute);

    if (before.isSymbolicLink()) {
        throw new AppError("forbidden", "Symbolic links are not followed");
    }

    if (!before.isFile()) {
        throw new AppError("invalid", "Path is not a regular file");
    }

    let handle: FileHandle;

    try {
        handle = await open(resolved.absolute, NO_FOLLOW_READ_FLAGS);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (code === "ELOOP") {
            throw new AppError("forbidden", "Symbolic links are not followed");
        }

        if (code === "ENOENT") {
            throw new AppError("not_found", `Path not found: ${resolved.relative}`);
        }

        throw error;
    }

    const stat = await handle.stat();

    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) {
        await handle.close();
        throw new AppError("forbidden", "File changed while opening");
    }

    return { ...resolved, handle, stat };
}

export async function resolveWorkspaceDirectory(
    root: string,
    relativePath: string,
): Promise<ResolvedWorkspacePath & { stat: Stats }> {
    const resolved = await resolveNoFollow(root, relativePath);

    let stat: Stats;

    try {
        stat = await lstat(resolved.absolute);
    } catch {
        throw new AppError("not_found", `Path not found: ${resolved.relative}`);
    }

    if (stat.isSymbolicLink()) {
        throw new AppError("forbidden", "Symbolic links are not followed");
    }

    if (!stat.isDirectory()) {
        throw new AppError("invalid", "Path is not a directory");
    }

    return { ...resolved, stat };
}

export function normalizePathSeparators(path: string): string {
    return path.split(sep).join("/");
}
