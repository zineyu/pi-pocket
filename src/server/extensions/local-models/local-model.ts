import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ExtensionWeb } from "../../extension-host/host.ts";
import {
    type BundleManifest,
    fetchKeepingHttps,
    parseBundleManifest,
} from "../../infra/model-bundle.ts";
import { installStagedNpmPackages, ONNX_RUNTIME_NODE_VERSION } from "../../infra/onnx-runtime.ts";
import { swapDirectory } from "../../infra/staged-swap.ts";

export { fetchKeepingHttps };

export const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** Idle timeout before unloading an engine child process. */
export const DEFAULT_IDLE_MS = 3 * 60_000;

type LocalModelState = "missing" | "installing" | "ready" | "failed" | "unavailable";

export type ModelManifest = BundleManifest;

interface ModelPin {
    readonly version: string;
    readonly bytes: number;
    readonly sha256: string;
}

interface LocalModelStatus {
    state: LocalModelState;
    detail: string;
    model: string;
    sizeMb: number;
    version?: string;
    latestVersion: string;
    updateAvailable?: boolean;
    updateError?: string;
}

/** On Linux, cap glibc arenas and trim thresholds at 1 MB to keep engine RSS low. */
function engineEnv(): NodeJS.ProcessEnv {
    if (process.platform !== "linux") {
        return process.env;
    }

    return {
        ...process.env,
        MALLOC_ARENA_MAX: "2",
        MALLOC_MMAP_THRESHOLD_: "1048576",
        MALLOC_TRIM_THRESHOLD_: "1048576",
    };
}

export async function readModelManifest(
    base: string,
    signal: AbortSignal,
    options: {
        feature: string;
        files: readonly string[];
        maxFileBytes: number;
        pin: ModelPin;
        defaultUrl: string;
        fetchImpl?: typeof fetch;
    },
): Promise<ModelManifest> {
    const response = await fetchKeepingHttps(
        `${base}/manifest.json`,
        signal,
        options.fetchImpl ?? fetch,
    );

    if (!response.ok) {
        throw new Error(`manifest.json: the download answered ${response.status}`);
    }

    return parseBundleManifest(Buffer.from(await response.arrayBuffer()), {
        maxFileBytes: options.maxFileBytes,
        requiredFiles: options.files,
        pinned: base === options.defaultUrl ? options.pin : undefined,
        schemaError: `manifest.json has a schema ${options.feature} does not know`,
    });
}

async function downloadVerifiedFile(
    base: string,
    name: string,
    expected: { bytes: number; sha256: string },
    folder: string,
    signal: AbortSignal,
    got: (bytes: number) => void,
): Promise<void> {
    const response = await fetchKeepingHttps(`${base}/${name}`, signal);

    if (!response.ok || response.body === null) {
        throw new Error(`${name}: the download answered ${response.status}`);
    }

    const hash = createHash("sha256");
    let size = 0;
    const counted = Readable.fromWeb(response.body as never).on("data", (chunk: Buffer) => {
        size += chunk.length;
        hash.update(chunk);
        got(chunk.length);

        if (size > expected.bytes) {
            counted.destroy(new Error(`${name} is larger than it should be`));
        }
    });

    await pipeline(counted, createWriteStream(join(folder, name), { mode: 0o600 }), {
        signal,
    });

    if (size !== expected.bytes || hash.digest("hex") !== expected.sha256) {
        throw new Error(`${name} does not match its checksum`);
    }
}

export function hasOnnxRuntime(dir: string): boolean {
    const pkg = join(dir, "package.json");

    if (!existsSync(pkg)) {
        return false;
    }

    try {
        if (lstatSync(dir).isSymbolicLink()) {
            return false;
        }

        const req = createRequire(pkg);

        req.resolve("onnxruntime-node");

        return true;
    } catch {
        return false;
    }
}

export async function installOnnxRuntime(options: {
    target: string;
    feature: string;
    packageName: string;
    signal: AbortSignal;
}): Promise<void> {
    await installStagedNpmPackages({
        target: options.target,
        packageName: options.packageName,
        packages: [`onnxruntime-node@${ONNX_RUNTIME_NODE_VERSION}`],
        signal: options.signal,
        failure: `Installing ${options.feature} ONNX runtime`,
        parentIsLink: `the ${options.feature} models folder is a symbolic link`,
        targetIsLink: `the ${options.feature} runtime folder is a symbolic link`,
        verify: (folder) => {
            if (!hasOnnxRuntime(folder)) {
                throw new Error("onnxruntime-node could not be resolved after install");
            }
        },
    });
}

/** Stage beside `target` and swap atomically; restores the previous folder if replacement fails. */
export async function swapIn(
    target: string,
    fill: (folder: string) => Promise<void>,
): Promise<void> {
    await swapDirectory(target, fill);
}

export async function downloadModelBundle(options: {
    base: string;
    files: readonly string[];
    manifest: ModelManifest;
    target: string;
    signal: AbortSignal;
    onProgress: (step: string) => void;
}): Promise<void> {
    const total = options.files.reduce((sum, name) => sum + options.manifest.files[name]!.bytes, 0);

    await swapIn(options.target, async (folder) => {
        let done = 0;
        let told = 0;

        const tell = () => {
            options.onProgress(
                `Downloading the model: ${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB…`,
            );
        };

        tell();

        for (const name of options.files) {
            await downloadVerifiedFile(
                options.base,
                name,
                options.manifest.files[name]!,
                folder,
                options.signal,
                (bytes) => {
                    done += bytes;

                    // Throttle progress updates to once per second.
                    if (Date.now() - told > 1000) {
                        told = Date.now();
                        tell();
                    }
                },
            );
        }

        await writeFile(
            join(folder, "manifest.json"),
            `${JSON.stringify(options.manifest, null, 2)}\n`,
            { mode: 0o600 },
        );
    });
}

export function readInstalledVersion(modelDir: string): string | undefined {
    const manifestPath = join(modelDir, "manifest.json");

    if (!existsSync(manifestPath)) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown };

        return typeof parsed.version === "string" && parsed.version.trim() !== ""
            ? parsed.version.trim()
            : undefined;
    } catch {
        return undefined;
    }
}

export function buildModelStatus(options: {
    unsupportedReason: string | undefined;
    installing: boolean;
    step: string;
    ready: boolean;
    version: string | undefined;
    latestVersion: string;
    failure: string | undefined;
    model: string;
    sizeMb: number;
    modelLabel: string;
    readySentence: string;
    hasReusableRuntime: boolean;
}): LocalModelStatus {
    const version = options.ready ? options.version : undefined;
    const updateAvailable = options.ready && version !== options.latestVersion;
    const state: LocalModelState =
        options.unsupportedReason !== undefined
            ? "unavailable"
            : options.installing
              ? "installing"
              : options.ready
                ? "ready"
                : options.failure !== undefined
                  ? "failed"
                  : "missing";
    const detail = {
        unavailable:
            options.unsupportedReason ?? "The local ONNX runtime has no build for this platform.",
        installing: options.step,
        ready: updateAvailable
            ? version !== undefined
                ? `Set up (v${version}). Update to v${options.latestVersion} available.`
                : `Set up. Update to v${options.latestVersion} available.`
            : version !== undefined
              ? `Set up (v${version}). ${options.readySentence}`
              : `Set up. ${options.readySentence}`,
        failed: `Setup failed: ${options.failure}`,
        missing: options.hasReusableRuntime
            ? `Set up downloads the ${options.modelLabel} (about ${options.sizeMb} MB) and reuses the local ONNX runtime.`
            : `Set up installs onnxruntime-node ${ONNX_RUNTIME_NODE_VERSION} and downloads the ${options.modelLabel} (about ${options.sizeMb} MB).`,
    }[state];

    return {
        state,
        detail,
        model: options.model,
        sizeMb: options.sizeMb,
        ...(version === undefined ? {} : { version }),
        latestVersion: options.latestVersion,
        ...(updateAvailable ? { updateAvailable: true } : {}),
        ...(state === "ready" && options.failure !== undefined
            ? { updateError: options.failure }
            : {}),
    };
}

interface JsonLineEngineOptions<TReady> {
    /** The engine's name in the error when it exits, such as "The speech engine". */
    engineLabel: string;
    /** The error of `start()` once `stopSignal` is aborted. */
    offMessage: string;
    missingRuntimeMessage: string;
    stopSignal: AbortSignal;
    scriptPath: string;
    runtimeDir: () => string | undefined;
    /** What follows `[scriptPath, runtimeDir]` on the command line. */
    args: readonly string[];
    onReady: (message: Record<string, unknown>) => TReady;
    /** Gets each JSON line that is neither `{ ready }` nor `{ fatal }`. */
    onMessage: (message: Record<string, unknown>) => void;
    /** Called each time the engine stops: asked to, on its exit, on a failed spawn, or on a broken pipe. */
    onQuit: () => void;
}

interface JsonLineEngine<TReady> {
    start(): Promise<TReady>;
    isRunning(): boolean;
    send(payload: unknown): boolean;
    quit(): void;
}

export function createJsonLineEngine<TReady>(
    options: JsonLineEngineOptions<TReady>,
): JsonLineEngine<TReady> {
    let engine: ChildProcessWithoutNullStreams | undefined;
    let ready: Promise<TReady> | undefined;

    function quit(): void {
        const current = engine;

        engine = undefined;
        ready = undefined;
        current?.kill();
        options.onQuit();
    }

    function start(): Promise<TReady> {
        if (ready !== undefined) {
            return ready;
        }

        if (options.stopSignal.aborted) {
            return Promise.reject(new Error(options.offMessage));
        }

        const runtimeDir = options.runtimeDir();

        if (runtimeDir === undefined) {
            return Promise.reject(new Error(options.missingRuntimeMessage));
        }

        const child = spawn(process.execPath, [options.scriptPath, runtimeDir, ...options.args], {
            env: engineEnv(),
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        let buffer = "";
        let said = "";

        engine = child;
        // A write to a dead child's pipe emits EPIPE on stdin; handle it so Node never exits the server.
        child.stdin.on("error", () => {
            if (engine === child) {
                quit();
            }
        });
        ready = new Promise<TReady>((resolve, reject) => {
            child.stdout.on("data", (chunk: Buffer) => {
                buffer += chunk.toString("utf8");

                let end: number;

                while ((end = buffer.indexOf("\n")) !== -1) {
                    const line = buffer.slice(0, end);

                    buffer = buffer.slice(end + 1);

                    let message: Record<string, unknown>;

                    // Only the engine's own answers are JSON: native library output is ignored.
                    try {
                        const parsed: unknown = JSON.parse(line);

                        if (parsed === null || typeof parsed !== "object") {
                            continue;
                        }

                        message = parsed as Record<string, unknown>;
                    } catch {
                        continue;
                    }

                    if (message.ready) {
                        resolve(options.onReady(message));
                    } else if (message.fatal !== undefined) {
                        reject(new Error(String(message.fatal)));
                    } else {
                        options.onMessage(message);
                    }
                }
            });
            child.stderr.on("data", (chunk: Buffer) => {
                said = (said + chunk.toString("utf8")).slice(-500);
            });
            child.once("error", (error) => {
                reject(error);

                if (engine === child) {
                    quit();
                }
            });
            child.once("exit", (code) => {
                reject(
                    new Error(
                        `${options.engineLabel} exited (${code ?? "signal"}): ${said.trim()}`,
                    ),
                );

                if (engine === child) {
                    quit();
                }
            });
        });
        ready.catch(() => {});

        return ready;
    }

    function send(payload: unknown): boolean {
        const child = engine;

        if (
            child === undefined ||
            options.stopSignal.aborted ||
            child.stdin.destroyed ||
            !child.stdin.writable
        ) {
            return false;
        }

        try {
            child.stdin.write(`${JSON.stringify(payload)}\n`);

            return true;
        } catch {
            if (engine === child) {
                quit();
            }

            return false;
        }
    }

    return {
        start,
        isRunning: () => engine !== undefined,
        send,
        quit,
    };
}

export function ensureSafeModelsDir(home: string): void {
    mkdirSync(home, { recursive: true, mode: 0o700 });

    if (lstatSync(home).isSymbolicLink()) {
        throw new Error("the models folder is a symbolic link");
    }
}

export function registerLocalModelRoutes(
    web: ExtensionWeb,
    options: {
        status: () => LocalModelStatus;
        setup: () => Promise<void>;
        isInstalling: () => boolean;
        onRemove: () => void;
    },
): void {
    web.route("GET", "status", () => options.status());

    web.route("POST", "setup", () => {
        const current = options.status();

        if (current.state === "unavailable") {
            throw web.error(400, current.detail);
        }

        void options.setup();

        return options.status();
    });

    web.route("DELETE", "setup", () => {
        if (options.isInstalling()) {
            throw web.error(409, "Setup is under way.");
        }

        options.onRemove();

        return options.status();
    });
}
