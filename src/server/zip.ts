// ZIP32 writer backed by fflate: entry names are UTF-8, paths are validated, duplicates are rejected, and
// repeated names never reach the archive.
import { zipSync } from "fflate";

export interface ZipEntry {
    name: string;
    bytes: Buffer;
}

const MAX_ENTRIES = 65535;
const MAX_NAME_BYTES = 65535;
const UINT32_MAX = 0xffffffff;
/** Fixed DOS timestamp (1980-01-01 00:00:00) keeps output deterministic. */
const FIXED_TIME = new Date(Date.UTC(1980, 0, 1));

function validateName(name: string): void {
    // The name length field counts UTF-8 bytes, and a NUL could hide a suffix from other tools.
    const nameBytes = Buffer.byteLength(name, "utf8");

    if (name.length === 0 || name.includes("\0")) {
        throw new Error("zip: entry name is empty or has a NUL character");
    }

    if (nameBytes > MAX_NAME_BYTES) {
        throw new Error(`zip: entry name too long in UTF-8 bytes: ${nameBytes}`);
    }

    if (name.startsWith("/") || name.startsWith("\\")) {
        throw new Error(`zip: entry name is absolute: ${name}`);
    }

    if (/^[a-zA-Z]:/.test(name)) {
        throw new Error(`zip: entry name has a drive letter: ${name}`);
    }

    const segments = name.split(/[/\\]/);

    for (const segment of segments) {
        if (segment === ".." || segment === ".") {
            throw new Error(`zip: entry name has an unsafe path segment: ${name}`);
        }
    }
}

/** Builds a ZIP32 archive from the given entries. */
export function zip(entries: ZipEntry[]): Buffer {
    if (entries.length > MAX_ENTRIES) {
        throw new Error(`zip: too many entries: ${entries.length}`);
    }

    const seen = new Set<string>();
    let total = 0;

    for (const entry of entries) {
        validateName(entry.name);

        if (seen.has(entry.name)) {
            throw new Error(`zip: duplicate entry name: ${entry.name}`);
        }

        seen.add(entry.name);

        if (entry.bytes.length > UINT32_MAX) {
            throw new Error(`zip: entry too large for ZIP32: ${entry.name}`);
        }

        total += entry.bytes.length;

        if (total > UINT32_MAX) {
            throw new Error("zip: archive exceeds ZIP32 bounds");
        }
    }

    const files = Object.fromEntries(
        entries.map((entry) => [
            entry.name,
            [new Uint8Array(entry.bytes), { level: 6, mtime: FIXED_TIME }],
        ]),
    );

    return Buffer.from(zipSync(files as never));
}
