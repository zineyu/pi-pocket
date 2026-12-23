// The staged installer of `onnxruntime-node` (Pulse Nano, LANCET Guard, and, through
// `extensions/local-models/local-model.ts`, Hush and Pippen voice), and its one loader for the whole process. On Linux
// and macOS two installs loaded into one process collide on the versioned symbols of `libonnxruntime.so.1` (the
// dynamic linker keeps the first by SONAME and refuses the second addon), so the first one loaded is shared.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveNpmRun } from "./npm-install.ts";
import { runProcess } from "./run-process.ts";
import { swapDirectory } from "./staged-swap.ts";

let shared: Promise<unknown> | undefined;
let loadedFrom: string | undefined;

export function loadSharedOnnxRuntime(resolvedPath: string): Promise<unknown> {
    if (shared !== undefined) {
        return shared;
    }

    const pending = import(pathToFileURL(resolvedPath).href);

    shared = pending;
    loadedFrom = resolvedPath;
    pending.catch(() => {
        if (shared === pending) {
            shared = undefined;
            loadedFrom = undefined;
        }
    });

    return pending;
}

export function sharedOnnxRuntimePath(): string | undefined {
    return loadedFrom;
}

export function resetSharedOnnxRuntimeForTest(): void {
    shared = undefined;
    loadedFrom = undefined;
}

/** Pinned ONNX runtime package versions. */
export const ONNX_RUNTIME_NODE_VERSION = "1.31.1";
export const HF_TOKENIZERS_VERSION = "0.1.3";

/** Timeout for one staged `npm install`. */
const NPM_INSTALL_TIMEOUT_MS = 10 * 60_000;

export function onnxPlatformUnsupportedReason(
    feature: string,
    platform: NodeJS.Platform = process.platform,
    arch: string = process.arch,
): string | undefined {
    if (platform === "linux" && (arch === "x64" || arch === "arm64")) {
        return undefined;
    }

    if (platform === "darwin" && arch === "arm64") {
        return undefined;
    }

    if (platform === "win32" && (arch === "x64" || arch === "arm64")) {
        return undefined;
    }

    return `${feature}'s local ONNX runtime has prebuilt CPU binaries for Linux (x64/arm64), macOS Apple Silicon (arm64), and Windows (x64/arm64), not ${platform}/${arch}.`;
}

export interface StagedNpmInstall {
    target: string;
    /** The `name` of the staging folder's own `package.json`. */
    packageName: string;
    /** What to install, as `name@version`. */
    packages: readonly string[];
    signal: AbortSignal;
    /** The start of the error when npm fails, as in `Installing local ONNX runtime`. */
    failure: string;
    /** The error when the target's parent folder is a symbolic link. */
    parentIsLink: string;
    /** The error when the target itself is a symbolic link. */
    targetIsLink: string;
    /** Throws when the staged install lacks what the caller needs. */
    verify(staging: string): void;
    /** An `npm-cli.js` to run with this Node in place of the one bundled with it, for tests. */
    npmCli?: string;
}

/** Run `npm install --ignore-scripts` in a private staging dir, verify, and swap into `target`. */
export async function installStagedNpmPackages(options: StagedNpmInstall): Promise<void> {
    const { target, signal } = options;

    await swapDirectory(
        target,
        async (staging) => {
            writeFileSync(
                join(staging, "package.json"),
                JSON.stringify({ name: options.packageName, private: true }),
                { flag: "wx", mode: 0o600 },
            );

            const installArgs = [
                "install",
                ...options.packages,
                "--save-exact",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--no-update-notifier",
            ];
            const { command, args, shell, env } = resolveNpmRun(installArgs, {
                npmCli: options.npmCli,
                env: {
                    ...process.env,
                    ONNXRUNTIME_NODE_INSTALL: "skip",
                    NPM_CONFIG_FUND: "false",
                    NPM_CONFIG_AUDIT: "false",
                },
            });
            const result = await runProcess(command, args, {
                cwd: staging,
                env,
                shell,
                timeoutMs: NPM_INSTALL_TIMEOUT_MS,
                signal,
                maxBytes: 2000,
                captureMode: "tail",
            });

            if (result.aborted) {
                throw signal.reason instanceof Error
                    ? signal.reason
                    : new Error(`${options.failure} was cancelled`);
            }

            if (result.timedOut || result.code !== 0) {
                const tail = `${result.stdout}${result.stderr}`.slice(-2000).trim();

                throw new Error(
                    `${options.failure} failed (exit ${result.code ?? "unknown"})${tail ? `: ${tail}` : ""}`,
                );
            }

            options.verify(staging);
        },
        {
            rejectSymlinkParent: options.parentIsLink,
            rejectSymlinkTarget: options.targetIsLink,
        },
    );
}
