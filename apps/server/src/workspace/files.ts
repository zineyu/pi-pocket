import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    type FolderFavorite,
    type FsBrowse,
    type WorkspaceEntry,
    type WorkspaceFilePreview,
    type WorkspaceFiles,
} from "@pi-pocket/shared";
import type { SessionsService } from "../services/sessions.ts";
import { openNoFollow, resolveWorkspaceDirectory } from "./no-follow.ts";

const MAX_TREE_ENTRIES = 5_000;
const MAX_TREE_DEPTH = 12;
const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 16;
const DEFAULT_CACHE_TTL_MS = 500;
const DEFAULT_USER_ID = "local";

const IGNORED_NAMES = new Set([
    ".git",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".cache",
    "coverage",
    "__pycache__",
    ".turbo",
    ".DS_Store",
]);

const IMAGE_MIME: Readonly<Record<string, string>> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".svg": "image/svg+xml",
};

const TEXT_MIME: Readonly<Record<string, string>> = {
    ".ts": "text/typescript",
    ".tsx": "text/typescript",
    ".js": "text/javascript",
    ".jsx": "text/javascript",
    ".json": "application/json",
    ".md": "text/markdown",
    ".css": "text/css",
    ".html": "text/html",
    ".py": "text/x-python",
    ".rs": "text/rust",
    ".go": "text/go",
    ".sh": "text/x-shellscript",
    ".yml": "text/yaml",
    ".yaml": "text/yaml",
    ".toml": "text/plain",
    ".txt": "text/plain",
};

interface FilesCacheEntry {
    readonly cwd: string;
    readonly rootMtimeMs: number;
    readonly result: WorkspaceFiles;
    readonly builtAt: number;
}

export interface WorkspaceFilesServiceOptions {
    readonly db: DatabaseSync;
    readonly sessions: SessionsService;
    readonly cacheTtlMs?: number;
    readonly now?: () => number;
}

interface FavoriteRow {
    user_id: string;
    path: string;
    label: string | null;
    created_at: number;
}

function rowToFavorite(row: FavoriteRow): FolderFavorite {
    return {
        userId: row.user_id,
        path: row.path,
        label: row.label,
        createdAt: row.created_at,
    };
}

function expandHome(input: string): string {
    if (input === "~") {
        return homedir();
    }

    if (input.startsWith("~/") || input.startsWith("~\\")) {
        return join(homedir(), input.slice(2));
    }

    return input;
}

function validateFsPath(input: string): string {
    if (input.includes("\0") || /[\u0000-\u001f]/.test(input)) {
        throw new AppError("invalid", "Path contains invalid control characters");
    }

    const expanded = expandHome(input.trim());

    if (!isAbsolute(expanded)) {
        throw new AppError("invalid", "Folder path must be absolute");
    }

    return resolve(expanded);
}

function mimeFor(filePath: string): string {
    const extension = extname(filePath).toLowerCase();

    return TEXT_MIME[extension] ?? "text/plain";
}

function looksBinary(buffer: Buffer): boolean {
    const sample = buffer.subarray(0, Math.min(buffer.length, 8192));

    if (sample.includes(0)) {
        return true;
    }

    let suspicious = 0;

    for (const byte of sample) {
        if (byte < 7 || (byte > 13 && byte < 32)) {
            suspicious += 1;
        }
    }

    return sample.length > 0 && suspicious / sample.length > 0.15;
}

/** Workspace filesystem browser, preview/download, and folder favorite operations. */
export class WorkspaceFilesService {
    readonly #db: DatabaseSync;
    readonly #sessions: SessionsService;
    readonly #cacheTtlMs: number;
    readonly #now: () => number;
    readonly #cache = new Map<string, FilesCacheEntry>();

    constructor(options: WorkspaceFilesServiceOptions) {
        this.#db = options.db;
        this.#sessions = options.sessions;
        this.#cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
        this.#now = options.now ?? Date.now;
    }

    async listFiles(
        sessionId: string,
        options: { refresh?: boolean } = {},
    ): Promise<WorkspaceFiles> {
        const session = this.#sessions.get(sessionId);
        const cwd = session.cwd;
        const key = `${sessionId}\u0000${cwd}`;
        const cached = this.#cache.get(key);
        let rootMtimeMs = 0;

        try {
            rootMtimeMs = (await lstat(cwd)).mtimeMs;
        } catch {
            throw new AppError("not_found", "Workspace folder not found");
        }

        if (
            !options.refresh &&
            cached !== undefined &&
            cached.cwd === cwd &&
            cached.rootMtimeMs === rootMtimeMs &&
            this.#now() - cached.builtAt <= this.#cacheTtlMs
        ) {
            return cached.result;
        }

        const resolved = await resolveWorkspaceDirectory(cwd, ".");
        const entries: WorkspaceEntry[] = [];
        let truncated = false;

        const walk = async (
            directory: string,
            relativeDir: string,
            depth: number,
        ): Promise<void> => {
            if (entries.length >= MAX_TREE_ENTRIES) {
                truncated = true;

                return;
            }

            if (depth > MAX_TREE_DEPTH) {
                truncated = true;

                return;
            }

            let children;

            try {
                children = await readdir(directory, { withFileTypes: true });
            } catch {
                return;
            }

            children.sort((left, right) => {
                if (left.isDirectory() !== right.isDirectory()) {
                    return left.isDirectory() ? -1 : 1;
                }

                return left.name.localeCompare(right.name);
            });

            for (const child of children) {
                if (entries.length >= MAX_TREE_ENTRIES) {
                    truncated = true;

                    return;
                }

                if (IGNORED_NAMES.has(child.name)) {
                    continue;
                }

                const childRelative = relativeDir ? `${relativeDir}/${child.name}` : child.name;
                const childAbsolute = join(directory, child.name);

                let stat;

                try {
                    stat = await lstat(childAbsolute);
                } catch {
                    continue;
                }

                if (stat.isSymbolicLink()) {
                    continue;
                }

                if (stat.isDirectory()) {
                    entries.push({
                        path: childRelative,
                        name: child.name,
                        kind: "directory",
                        size: null,
                    });
                    await walk(childAbsolute, childRelative, depth + 1);
                } else if (stat.isFile()) {
                    entries.push({
                        path: childRelative,
                        name: child.name,
                        kind: "file",
                        size: stat.size,
                    });
                }
            }
        };

        await walk(resolved.absolute, "", 0);

        const version = createHash("sha1").update(JSON.stringify(entries)).digest("hex");
        const result: WorkspaceFiles = {
            root: cwd,
            entries,
            files: entries,
            truncated,
            version,
        };

        this.#cache.delete(key);
        this.#cache.set(key, { cwd, rootMtimeMs, result, builtAt: this.#now() });

        while (this.#cache.size > MAX_CACHE_ENTRIES) {
            const oldest = this.#cache.keys().next().value as string | undefined;

            if (oldest === undefined) {
                break;
            }

            this.#cache.delete(oldest);
        }

        return result;
    }

    async previewFile(sessionId: string, rawPath: string): Promise<WorkspaceFilePreview> {
        const session = this.#sessions.get(sessionId);
        const opened = await openNoFollow(session.cwd, rawPath);
        const extension = extname(opened.relative).toLowerCase();
        const imageMime = IMAGE_MIME[extension];
        const modifiedAt = opened.stat.mtimeMs;

        if (imageMime !== undefined) {
            await opened.handle.close();

            return {
                path: opened.relative,
                name: basename(opened.relative),
                size: opened.stat.size,
                kind: "image",
                mime: imageMime,
                modifiedAt,
            };
        }

        const readSize = Math.min(opened.stat.size, MAX_PREVIEW_BYTES);
        const buffer = Buffer.alloc(readSize);

        try {
            if (readSize > 0) {
                await opened.handle.read(buffer, 0, readSize, 0);
            }
        } finally {
            await opened.handle.close();
        }

        if (looksBinary(buffer)) {
            return {
                path: opened.relative,
                name: basename(opened.relative),
                size: opened.stat.size,
                kind: "binary",
                mime: "application/octet-stream",
                modifiedAt,
            };
        }

        return {
            path: opened.relative,
            name: basename(opened.relative),
            size: opened.stat.size,
            kind: "text",
            mime: mimeFor(opened.relative),
            text: buffer.toString("utf8"),
            truncated: opened.stat.size > MAX_PREVIEW_BYTES,
            modifiedAt,
        };
    }

    async openDownload(sessionId: string, rawPath: string) {
        const session = this.#sessions.get(sessionId);
        const opened = await openNoFollow(session.cwd, rawPath);
        const extension = extname(opened.relative).toLowerCase();
        const imageMime = IMAGE_MIME[extension];

        return {
            ...opened,
            mime: imageMime ?? "application/octet-stream",
            filename: basename(opened.relative),
        };
    }

    async browseFs(rawPath?: string, hidden = false): Promise<FsBrowse> {
        const requested = rawPath === undefined || rawPath.trim() === "" ? "~" : rawPath.trim();
        const directory = validateFsPath(requested);

        let stat;

        try {
            stat = await realpath(directory).then((real) => lstat(real));
        } catch {
            throw new AppError("not_found", `Folder not found: ${directory}`);
        }

        if (!stat.isDirectory()) {
            throw new AppError("invalid", `Not a folder: ${directory}`);
        }

        const entries = await readdir(directory, { withFileTypes: true });
        const dirs = await Promise.all(
            entries
                .filter((entry) => !entry.name.startsWith(".") || hidden)
                .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
                .map(async (entry) => {
                    const childPath = join(directory, entry.name);

                    try {
                        const childStat = await lstat(childPath);
                        const realChild = await realpath(childPath);

                        if (!childStat.isSymbolicLink() && realChild.length > 0) {
                            return { name: entry.name, path: childPath };
                        }
                    } catch {
                        // Unreadable or vanished entries are hidden from the folder picker.
                    }

                    return null;
                }),
        );

        const parentDirectory = dirname(directory);

        return {
            path: directory,
            parent: parentDirectory === directory ? null : parentDirectory,
            home: homedir(),
            dirs: dirs
                .filter((entry): entry is { name: string; path: string } => entry !== null)
                .sort((left, right) => left.name.localeCompare(right.name)),
            favorites: this.listFavorites(DEFAULT_USER_ID),
        };
    }

    async createFolder(rawPath: string): Promise<string> {
        const directory = validateFsPath(rawPath);

        try {
            const existing = await lstat(directory);

            if (existing.isSymbolicLink()) {
                throw new AppError("forbidden", "Folder path is a symbolic link");
            }

            if (!existing.isDirectory()) {
                throw new AppError("conflict", `Path exists and is not a folder: ${directory}`);
            }

            return directory;
        } catch (error) {
            if (error instanceof AppError) {
                throw error;
            }
        }

        try {
            await mkdir(directory, { recursive: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "EEXIST" || code === "ENOTDIR") {
                throw new AppError("conflict", `Cannot create folder ${directory}`);
            }

            throw error;
        }

        return directory;
    }

    listFavorites(userId = DEFAULT_USER_ID): FolderFavorite[] {
        const rows = this.#db
            .prepare(
                `SELECT user_id, path, label, created_at
                 FROM folder_favorites
                 WHERE user_id = ?
                 ORDER BY created_at DESC, path ASC`,
            )
            .all(userId) as unknown as FavoriteRow[];

        return rows.map(rowToFavorite);
    }

    setFavorite(
        input: { path: string; starred: boolean; label?: string },
        userId = DEFAULT_USER_ID,
    ): FolderFavorite[] {
        const path = validateFsPath(input.path);

        if (input.starred) {
            const label =
                input.label === undefined || input.label.trim() === "" ? null : input.label.trim();

            this.#db
                .prepare(
                    `INSERT INTO folder_favorites (user_id, path, label, created_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT(user_id, path) DO UPDATE SET
                         label = excluded.label`,
                )
                .run(userId, path, label, this.#now());
        } else {
            this.#db
                .prepare("DELETE FROM folder_favorites WHERE user_id = ? AND path = ?")
                .run(userId, path);
        }

        return this.listFavorites(userId);
    }
}
