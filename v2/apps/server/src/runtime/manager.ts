import { createHash } from "node:crypto";
import { lstatSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
    AppError,
    describeError,
    type RuntimeInstall,
    type RuntimeProgress,
    type ServerEvent,
} from "@pi-pocket/shared";
import type { WsHub } from "../http/ws.ts";
import {
    fetchKeepingHttps,
    parseBundleManifest,
    sha256Hex,
    type BundleManifest,
} from "./model-bundle.ts";
import { swapDirectory } from "./staged-swap.ts";

export { fetchKeepingHttps, parseBundleManifest, sha256Hex } from "./model-bundle.ts";
export { swapDirectory, swapDirectorySync } from "./staged-swap.ts";
export { normalizeSpeechText } from "./voice.ts";

const DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_MANIFEST_BYTES = 64 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export interface RuntimePin {
    readonly bytes?: number;
    readonly sha256?: string;
}

export interface RuntimePackageSpec {
    readonly id?: string;
    readonly version: string;
    readonly manifestUrl: string;
    readonly manifestSha256?: string;
    readonly manifestBytes?: number;
    readonly manifestPin?: RuntimePin;
    readonly pin?: RuntimePin;
    readonly sha256?: string;
    readonly bytes?: number;
    readonly requiredFiles?: readonly string[];
    readonly maxFileBytes?: number;
    readonly filesBaseUrl?: string;
    readonly manifest?: Buffer | string;
    readonly signal?: AbortSignal;
}

export interface RuntimeAdapter {
    readonly id: string;
    readonly title?: string;
    readonly description?: string;
    readonly optional?: boolean;
    load?(): unknown | Promise<unknown>;
    unload?(instance: unknown): void | Promise<void>;
}

export interface RuntimeAdapterInfo {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly optional: boolean;
}

export interface RuntimeManagerOptions {
    readonly installDir: string;
    readonly db?: DatabaseSync;
    readonly ws?: WsHub;
    readonly fetchImpl?: typeof fetch;
    readonly now?: () => number;
    readonly idleTimeoutMs?: number;
    readonly afterSwap?: (target: string) => void;
    readonly verifyStaging?: (staging: string) => void;
    readonly adapters?: readonly RuntimeAdapter[];
}

interface InstallRow {
    id: string;
    version: string | null;
    state: string;
    detail: string;
    updated_at: number;
}

interface LoadedRuntime {
    value: unknown;
    lastUsed: number;
    timer: NodeJS.Timeout | null;
}

function assertRuntimeId(id: string): void {
    if (!ID_PATTERN.test(id) || id === "." || id === "..") {
        throw new AppError("invalid", `Invalid runtime id: ${id}`);
    }
}

function rejectSymlinks(root: string): void {
    const stack = [root];

    while (stack.length > 0) {
        const current = stack.pop()!;
        const entry = lstatSync(current);

        if (entry.isSymbolicLink()) {
            throw new AppError("invalid", `${current} is a symbolic link; refusing to install it`);
        }

        if (entry.isDirectory()) {
            for (const name of readdirSync(current)) {
                stack.push(join(current, name));
            }
        }
    }
}

function ensureTrailingSlash(url: string): string {
    return url.endsWith("/") ? url : `${url}/`;
}

/** One optional-runtime manager: pinned downloads, locked atomic swaps, progress, and idle unload. */
export class RuntimeManager {
    readonly #db?: DatabaseSync;
    readonly #installDir: string;
    readonly #ws?: WsHub;
    readonly #fetch: typeof fetch;
    readonly #now: () => number;
    readonly #idleTimeoutMs: number;
    readonly #afterSwap?: (target: string) => void;
    readonly #verifyStaging?: (staging: string) => void;
    readonly #adapters = new Map<string, RuntimeAdapter>();
    readonly #fallbackRecords = new Map<string, RuntimeInstall>();
    readonly #loaded = new Map<string, LoadedRuntime>();
    readonly #loading = new Map<string, Promise<unknown>>();
    #swapLock: Promise<void> = Promise.resolve();

    constructor(options: RuntimeManagerOptions) {
        this.#db = options.db;
        this.#installDir = options.installDir;
        this.#ws = options.ws;
        this.#fetch = options.fetchImpl ?? fetch;
        this.#now = options.now ?? Date.now;
        this.#idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
        this.#afterSwap = options.afterSwap;
        this.#verifyStaging = options.verifyStaging;

        for (const adapter of options.adapters ?? []) {
            this.registerAdapter(adapter);
        }
    }

    get installDir(): string {
        return this.#installDir;
    }

    get idleTimeoutMs(): number {
        return this.#idleTimeoutMs;
    }

    registerAdapter(adapter: RuntimeAdapter): this {
        assertRuntimeId(adapter.id);

        if (this.#adapters.has(adapter.id)) {
            throw new AppError("conflict", `Runtime adapter ${adapter.id} is already registered`);
        }

        this.#adapters.set(adapter.id, adapter);

        return this;
    }

    adapters(): RuntimeAdapterInfo[] {
        return [...this.#adapters.values()].map((adapter) => ({
            id: adapter.id,
            title: adapter.title ?? adapter.id,
            description: adapter.description ?? "",
            optional: adapter.optional ?? true,
        }));
    }

    list(): RuntimeInstall[] {
        const ids: string[] = [...this.#adapters.keys()];

        for (const id of this.#storedIds()) {
            if (!ids.includes(id)) {
                ids.push(id);
            }
        }

        return ids.map((id) => this.get(id));
    }

    get(id: string): RuntimeInstall {
        return this.#readRecord(id) ?? emptyRecord(id);
    }

    load(id: string): Promise<void> {
        return this.acquire(id).then(() => undefined);
    }

    run<T>(id: string, fn: (value: unknown) => T | Promise<T>): Promise<T> {
        return this.use(id, fn);
    }

    status(id: string): RuntimeInstall {
        return this.get(id);
    }

    targetDir(id: string): string {
        assertRuntimeId(id);

        return join(this.#installDir, id);
    }

    async install(spec: RuntimePackageSpec & { id: string }): Promise<RuntimeInstall>;
    async install(id: string, spec: RuntimePackageSpec): Promise<RuntimeInstall>;
    async install(
        first: string | (RuntimePackageSpec & { id: string }),
        second?: RuntimePackageSpec,
    ): Promise<RuntimeInstall> {
        const spec: RuntimePackageSpec & { id: string } =
            typeof first === "string" ? { ...(second as RuntimePackageSpec), id: first } : first;
        const id = spec.id;

        assertRuntimeId(id);

        const signal = spec.signal ?? new AbortController().signal;
        const shaRaw =
            spec.manifestSha256 ?? spec.sha256 ?? spec.manifestPin?.sha256 ?? spec.pin?.sha256;
        const expectedBytes =
            spec.manifestBytes ?? spec.bytes ?? spec.manifestPin?.bytes ?? spec.pin?.bytes;

        if (shaRaw === undefined || !/^[0-9a-f]{64}$/i.test(shaRaw)) {
            throw new AppError("invalid", "Runtime install needs a pinned manifest SHA-256");
        }

        const expectedSha = shaRaw.toLowerCase();
        const maxManifestBytes = DEFAULT_MAX_MANIFEST_BYTES;
        const maxFileBytes = spec.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
        const target = this.targetDir(id);
        const version = spec.version;

        this.#setRecord(id, {
            version,
            state: "installing",
            detail: "Reading manifest",
        });

        try {
            this.#emitProgress(id, "manifest", 0, 1);
            signal.throwIfAborted();

            let raw: Buffer;

            if (spec.manifest !== undefined) {
                raw = Buffer.isBuffer(spec.manifest)
                    ? spec.manifest
                    : Buffer.from(spec.manifest, "utf8");
            } else {
                raw = await this.#fetchBytes(
                    spec.manifestUrl,
                    signal,
                    maxManifestBytes,
                    "manifest",
                );
            }

            if (
                (expectedBytes !== undefined && raw.byteLength !== expectedBytes) ||
                sha256Hex(raw) !== expectedSha
            ) {
                throw new AppError(
                    "invalid",
                    "manifest.json does not match its pinned SHA-256 checksum",
                );
            }

            const manifest = parseBundleManifest(raw, {
                maxBytes: maxManifestBytes,
                maxFileBytes,
                requiredFiles: spec.requiredFiles ?? [],
                pinned: { bytes: expectedBytes ?? raw.byteLength, sha256: expectedSha },
                checkAllEntries: true,
            });
            const total = Object.values(manifest.files).reduce((sum, file) => sum + file.bytes, 0);
            let completed = 0;

            this.#setRecord(id, {
                version,
                state: "installing",
                detail: `Downloading ${Object.keys(manifest.files).length} files`,
            });
            this.#emitProgress(id, "manifest", 1, 1);

            await this.#withLock(async () => {
                await swapDirectory(
                    target,
                    async (staging) => {
                        await this.#populate(staging, spec, manifest, signal, (name, bytes) => {
                            completed += bytes;

                            if (completed > total) {
                                completed = total;
                            }

                            this.#emitProgress(id, "download", completed, total, name);
                            this.#setRecord(id, {
                                version,
                                state: "installing",
                                detail: `Downloaded ${completed} of ${total} bytes`,
                            });
                        });

                        this.#verifyStaging?.(staging);
                        rejectSymlinks(staging);
                        this.#setRecord(id, {
                            version,
                            state: "installing",
                            detail: "Swapping into place",
                        });
                        this.#emitProgress(id, "swap", total, total);
                    },
                    {
                        afterSwap: () => {
                            this.#afterSwap?.(target);
                        },
                    },
                );
            });

            const record = this.#setRecord(id, {
                version,
                state: "installed",
                detail: "Installed",
            });

            return record;
        } catch (error) {
            const message = describeError(error);

            this.#setRecord(id, { version, state: "failed", detail: message });

            if (error instanceof AppError) {
                throw error;
            }

            throw new AppError("unavailable", message);
        }
    }

    async remove(id: string): Promise<RuntimeInstall> {
        assertRuntimeId(id);
        await this.unload(id);
        rmSync(this.targetDir(id), { recursive: true, force: true });
        const record = this.#setRecord(id, {
            version: null,
            state: "removed",
            detail: "Removed",
        });

        return record;
    }

    async uninstall(id: string): Promise<RuntimeInstall> {
        return this.remove(id);
    }

    async acquire(id: string): Promise<unknown> {
        const existing = this.#loaded.get(id);

        if (existing !== undefined) {
            this.touch(id);

            return existing.value;
        }

        const pending = this.#loading.get(id);

        if (pending !== undefined) {
            return pending;
        }

        const adapter = this.#adapters.get(id);

        if (adapter === undefined) {
            throw new AppError("not_found", `Runtime adapter ${id} is not registered`);
        }

        const promise = (async () => {
            const value = await adapter.load?.();

            this.#loaded.set(id, { value, lastUsed: this.#now(), timer: null });
            this.#scheduleIdle(id);

            return value;
        })();

        this.#loading.set(id, promise);

        try {
            return await promise;
        } finally {
            this.#loading.delete(id);
        }
    }

    async use<T>(id: string, run: (value: unknown) => T | Promise<T>): Promise<T> {
        const value = await this.acquire(id);

        try {
            return await run(value);
        } finally {
            this.touch(id);
        }
    }

    touch(id: string): void {
        const entry = this.#loaded.get(id);

        if (entry === undefined) {
            return;
        }

        entry.lastUsed = this.#now();
        this.#scheduleIdle(id);
    }

    isLoaded(id: string): boolean {
        return this.#loaded.has(id);
    }

    loadedIds(): string[] {
        return [...this.#loaded.keys()];
    }

    async unload(id: string): Promise<void> {
        const entry = this.#loaded.get(id);

        if (entry === undefined) {
            return;
        }

        if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
        }

        this.#loaded.delete(id);

        await this.#adapters.get(id)?.unload?.(entry.value);
    }

    async unloadIdleRuntimes(at = this.#now()): Promise<string[]> {
        return this.unloadIdle(at);
    }

    async unloadIdle(at = this.#now()): Promise<string[]> {
        if (this.#idleTimeoutMs <= 0) {
            return [];
        }

        const unloaded: string[] = [];

        for (const [id, entry] of [...this.#loaded.entries()]) {
            if (at - entry.lastUsed >= this.#idleTimeoutMs) {
                await this.unload(id);
                unloaded.push(id);
            }
        }

        return unloaded;
    }

    loaded(): string[] {
        return this.loadedIds();
    }

    async shutdown(): Promise<void> {
        for (const entry of this.#loaded.values()) {
            if (entry.timer !== null) {
                clearTimeout(entry.timer);
                entry.timer = null;
            }
        }

        for (const id of [...this.#loaded.keys()]) {
            await this.unload(id);
        }
    }

    async #populate(
        staging: string,
        spec: RuntimePackageSpec & { id?: string },
        manifest: BundleManifest,
        signal: AbortSignal,
        onFile: (name: string, bytes: number) => void,
    ): Promise<void> {
        let base = new URL(
            spec.filesBaseUrl ? ensureTrailingSlash(spec.filesBaseUrl) : spec.manifestUrl,
        );

        if (
            spec.filesBaseUrl === undefined &&
            !base.pathname.endsWith("/") &&
            !base.pathname.toLowerCase().endsWith(".json")
        ) {
            base = new URL(ensureTrailingSlash(base.href));
        }

        for (const [name, expected] of Object.entries(manifest.files)) {
            signal.throwIfAborted();

            const url = new URL(name, base).href;
            const data = await this.#fetchBytes(
                url,
                signal,
                spec.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
                name,
            );

            if (data.byteLength !== expected.bytes) {
                throw new AppError(
                    "invalid",
                    `${name} is ${data.byteLength} bytes; manifest expects ${expected.bytes}`,
                );
            }

            const digest = createHash("sha256").update(data).digest("hex");

            if (digest !== expected.sha256.toLowerCase()) {
                throw new AppError("invalid", `${name} does not match its SHA-256 checksum`);
            }

            writeFileSync(join(staging, name), data, { mode: 0o600 });
            onFile(name, data.byteLength);
        }
    }

    async #fetchBytes(
        url: string,
        signal: AbortSignal,
        maxBytes: number,
        label: string,
    ): Promise<Buffer> {
        let response: Response;

        try {
            response = await fetchKeepingHttps(url, signal, this.#fetch);
        } catch (error) {
            if (error instanceof AppError) {
                throw error;
            }

            throw new AppError(
                "unavailable",
                `${label} could not be fetched: ${describeError(error)}`,
            );
        }

        if (!response.ok) {
            await response.body?.cancel();

            throw new AppError(
                "unavailable",
                `${label} could not be fetched (HTTP ${response.status})`,
            );
        }

        const declared = response.headers.get("content-length");

        if (declared !== null && Number(declared) > maxBytes) {
            await response.body?.cancel();

            throw new AppError("too_large", `${label} is larger than ${maxBytes} bytes`);
        }

        const buffer = Buffer.from(await response.arrayBuffer());

        if (buffer.byteLength > maxBytes) {
            throw new AppError("too_large", `${label} is larger than ${maxBytes} bytes`);
        }

        return buffer;
    }

    #scheduleIdle(id: string): void {
        const entry = this.#loaded.get(id);

        if (entry === undefined) {
            return;
        }

        if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
        }

        if (this.#idleTimeoutMs <= 0) {
            return;
        }

        const delay = Math.max(0, this.#idleTimeoutMs - (this.#now() - entry.lastUsed));

        entry.timer = setTimeout(() => {
            entry.timer = null;
            void this.unloadIdle().then(() => {
                if (this.#loaded.has(id)) {
                    this.#scheduleIdle(id);
                }
            });
        }, delay);
        entry.timer.unref?.();
    }

    async #withLock<T>(task: () => T | Promise<T>): Promise<T> {
        const previous = this.#swapLock;
        let release: () => void = () => {};

        this.#swapLock = new Promise<void>((resolve) => {
            release = resolve;
        });

        await previous;

        try {
            return await task();
        } finally {
            release();
        }
    }

    #storedIds(): string[] {
        if (this.#db === undefined) {
            return [...this.#fallbackRecords.keys()];
        }

        const rows = this.#db.prepare("SELECT id FROM runtime_installs ORDER BY id ASC").all() as
            Array<{ id: string }> | [];

        return rows.map((row) => row.id);
    }

    #readRecord(id: string): RuntimeInstall | undefined {
        if (this.#db === undefined) {
            return this.#fallbackRecords.get(id);
        }

        const row = this.#db.prepare("SELECT * FROM runtime_installs WHERE id = ?").get(id) as
            InstallRow | undefined;

        if (row === undefined) {
            return undefined;
        }

        return {
            id: row.id,
            version: row.version,
            state: row.state as RuntimeInstall["state"],
            detail: row.detail,
            updatedAt: row.updated_at,
        };
    }

    #setRecord(
        id: string,
        patch: Pick<RuntimeInstall, "version" | "state" | "detail">,
    ): RuntimeInstall {
        const record: RuntimeInstall = {
            id,
            version: patch.version,
            state: patch.state,
            detail: patch.detail,
            updatedAt: this.#now(),
        };

        if (this.#db === undefined) {
            this.#fallbackRecords.set(id, record);
        } else {
            this.#db
                .prepare(
                    `INSERT INTO runtime_installs (id, version, state, detail, updated_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(id) DO UPDATE SET
                        version = excluded.version,
                        state = excluded.state,
                        detail = excluded.detail,
                        updated_at = excluded.updated_at`,
                )
                .run(id, record.version, record.state, record.detail, record.updatedAt);
        }

        this.#emit(record);

        return record;
    }

    #emitProgress(
        id: string,
        phase: string,
        completed: number,
        total: number,
        file?: string,
    ): void {
        const record = this.get(id);
        const progress: RuntimeProgress = {
            runtimeId: id,
            phase,
            completed,
            total,
            ...(file === undefined ? {} : { file }),
        };

        this.#ws?.broadcast({
            seq: this.#ws.latestSeq(),
            type: "runtime.updated",
            runtime: record,
            progress,
        } as ServerEvent);
    }

    #emit(record: RuntimeInstall): void {
        this.#ws?.broadcast({
            seq: this.#ws.latestSeq(),
            type: "runtime.updated",
            runtime: record,
        } as ServerEvent);
    }
}

function emptyRecord(id: string): RuntimeInstall {
    return {
        id,
        version: null,
        state: "not_installed",
        detail: "",
        updatedAt: 0,
    };
}
