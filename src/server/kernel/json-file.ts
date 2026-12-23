import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface AtomicWriteOptions {
    /** File permission mode on POSIX; defaults to 0o600. Pass `null` to leave default umask permissions. */
    mode?: number | null;
    /** Directory permission mode when creating missing parent folders; defaults to 0o700. */
    dirMode?: number;
    /** Ensure parent directory exists before writing; defaults to true. */
    mkdir?: boolean;
    /** Flush file contents to disk before renaming (`fsync`); defaults to false. */
    flush?: boolean;
}

export interface AsyncAtomicWriteOptions extends AtomicWriteOptions {
    /** Optional validation/concurrency check run against the temp file path before renaming it into place. */
    beforeRename?: (tempPath: string) => void | Promise<void>;
}

export interface JsonWriteOptions extends AtomicWriteOptions {
    /** Indentation passed to `JSON.stringify`; defaults to `"\t"`. Pass `undefined` for compact JSON. */
    indent?: string | number;
    /** Append a trailing newline; defaults to true. */
    trailingNewline?: boolean;
}

export interface AsyncJsonWriteOptions extends AsyncAtomicWriteOptions {
    /** Indentation passed to `JSON.stringify`; defaults to `"\t"`. Pass `undefined` for compact JSON. */
    indent?: string | number;
    /** Append a trailing newline; defaults to true. */
    trailingNewline?: boolean;
}

function tempPathFor(file: string): string {
    return join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
}

function serializeJson(
    value: unknown,
    options?: { indent?: string | number; trailingNewline?: boolean },
): string {
    const indent = options !== undefined && "indent" in options ? options.indent : "\t";
    const json = JSON.stringify(value, null, indent);

    return options?.trailingNewline === false ? json : `${json}\n`;
}

/** Write a file atomically via a unique hidden sibling temp file and rename, cleaning up on error. */
export function writeFileAtomicSync(
    file: string,
    data: string | Uint8Array,
    options: AtomicWriteOptions = {},
): void {
    const mode = options.mode === undefined ? 0o600 : options.mode;
    const dirMode = options.dirMode ?? 0o700;

    if (options.mkdir !== false) {
        mkdirSync(dirname(file), { recursive: true, mode: dirMode });
    }

    const temp = tempPathFor(file);

    try {
        writeFileSync(temp, data, {
            flag: "wx",
            ...(mode !== null ? { mode } : {}),
            ...(options.flush ? { flush: true } : {}),
        });

        if (mode !== null && process.platform !== "win32") {
            chmodSync(temp, mode);
        }

        renameSync(temp, file);
    } catch (error) {
        rmSync(temp, { force: true });

        throw error;
    }
}

/** Async variant of {@link writeFileAtomicSync}, with an optional pre-rename hook. */
export async function writeFileAtomic(
    file: string,
    data: string | Uint8Array,
    options: AsyncAtomicWriteOptions = {},
): Promise<void> {
    const mode = options.mode === undefined ? 0o600 : options.mode;
    const dirMode = options.dirMode ?? 0o700;

    if (options.mkdir !== false) {
        await mkdir(dirname(file), { recursive: true, mode: dirMode });
    }

    const temp = tempPathFor(file);

    try {
        await writeFile(temp, data, {
            flag: "wx",
            ...(mode !== null ? { mode } : {}),
            ...(options.flush ? { flush: true } : {}),
        });

        if (mode !== null && process.platform !== "win32") {
            await chmod(temp, mode);
        }

        if (options.beforeRename !== undefined) {
            await options.beforeRename(temp);
        }

        await rename(temp, file);
    } catch (error) {
        await unlink(temp).catch(() => undefined);

        throw error;
    }
}

/** Serialize `value` as JSON and write it atomically. */
export function writeJsonAtomicSync(
    file: string,
    value: unknown,
    options: JsonWriteOptions = {},
): void {
    writeFileAtomicSync(file, serializeJson(value, options), options);
}

/** Async variant of {@link writeJsonAtomicSync}. */
export async function writeJsonAtomic(
    file: string,
    value: unknown,
    options: AsyncJsonWriteOptions = {},
): Promise<void> {
    await writeFileAtomic(file, serializeJson(value, options), options);
}

/** Read and parse a JSON file, returning `undefined` if missing, unreadable, corrupt, or rejected by `parse`. */
export function readJsonFileSync<T = unknown>(
    file: string,
    parse?: (raw: unknown) => T | undefined,
): T | undefined {
    try {
        const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));

        return parse === undefined ? (parsed as T) : parse(parsed);
    } catch {
        return undefined;
    }
}
