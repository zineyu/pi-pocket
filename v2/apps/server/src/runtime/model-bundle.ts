import { createHash } from "node:crypto";
import { basename } from "node:path";
import { AppError } from "@pi-pocket/shared";

const MAX_REDIRECTS = 5;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface BundleManifest {
    schemaVersion?: unknown;
    version: string;
    sampleRate?: number;
    files: Record<string, { bytes: number; sha256: string }>;
}

export const sha256Hex = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

/** Follow redirects manually so an HTTPS download can never downgrade to HTTP or another scheme. */
export async function fetchKeepingHttps(
    url: string,
    signal: AbortSignal,
    fetchImpl: typeof fetch = fetch,
): Promise<Response> {
    let current = new URL(url);

    for (let hop = 0; ; hop += 1) {
        const response = await fetchImpl(current, { signal, redirect: "manual" });
        const location = response.headers.get("location");

        if (response.status < 300 || response.status >= 400 || location === null) {
            return response;
        }

        await response.body?.cancel();

        if (hop >= MAX_REDIRECTS) {
            throw new AppError("unavailable", `${url}: more than ${MAX_REDIRECTS} redirects`);
        }

        const next = new URL(location, current);

        if (next.protocol !== "https:" && next.protocol !== "http:") {
            throw new AppError("invalid", `${url}: the download was redirected off HTTPS`);
        }

        if (current.protocol === "https:" && next.protocol !== "https:") {
            throw new AppError("invalid", `${url}: the download was redirected off HTTPS`);
        }

        current = next;
    }
}

/** Validate a bundle's `manifest.json` bytes, optional pin, schema version, and file entries. */
export function parseBundleManifest(
    raw: Buffer,
    options: {
        maxBytes?: number;
        maxFileBytes: number;
        requiredFiles: readonly string[];
        pinned?: { bytes: number; sha256: string };
        pinError?: string;
        schemaError?: string;
        checkAllEntries?: boolean;
    },
): BundleManifest {
    if (raw.byteLength === 0 || raw.byteLength > (options.maxBytes ?? 64 * 1024)) {
        throw new AppError("invalid", "manifest.json is empty or larger than allowed");
    }

    if (
        options.pinned !== undefined &&
        (raw.byteLength !== options.pinned.bytes || sha256Hex(raw) !== options.pinned.sha256)
    ) {
        throw new AppError(
            "invalid",
            options.pinError ?? "manifest.json does not match its pinned checksum",
        );
    }

    let manifest: BundleManifest;

    try {
        manifest = JSON.parse(raw.toString("utf8")) as BundleManifest;
    } catch {
        throw new AppError("invalid", options.schemaError ?? "manifest.json is not valid JSON");
    }

    if (
        manifest.schemaVersion !== 1 ||
        typeof manifest.files !== "object" ||
        manifest.files === null ||
        Array.isArray(manifest.files)
    ) {
        throw new AppError(
            "invalid",
            options.schemaError ?? "manifest.json has an unsupported schema",
        );
    }

    if (options.checkAllEntries) {
        for (const required of options.requiredFiles) {
            if (!Object.hasOwn(manifest.files, required)) {
                throw new AppError("invalid", `manifest.json is missing ${required}`);
            }
        }
    }

    const entries = options.checkAllEntries
        ? Object.entries(manifest.files)
        : options.requiredFiles.map((name) => [name, manifest.files[name]] as const);

    for (const [name, expected] of entries) {
        if (name === "" || basename(name) !== name || /[/\\]|\.\./.test(name)) {
            throw new AppError("invalid", `invalid bundle filename: ${name}`);
        }

        if (
            typeof expected !== "object" ||
            expected === null ||
            !Number.isSafeInteger(expected.bytes) ||
            expected.bytes <= 0 ||
            expected.bytes > options.maxFileBytes ||
            typeof expected.sha256 !== "string" ||
            !SHA256_HEX.test(expected.sha256)
        ) {
            throw new AppError("invalid", `manifest.json has no valid entry for ${name}`);
        }
    }

    return manifest;
}
