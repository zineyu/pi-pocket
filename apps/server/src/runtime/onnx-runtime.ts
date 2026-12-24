import { pathToFileURL } from "node:url";

export const ONNX_RUNTIME_NODE_VERSION = "1.31.1";
export const HF_TOKENIZERS_VERSION = "0.1.3";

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

/** Process-local ONNX module loader owned by one RuntimeManager (no module-level singleton). */
export class OnnxRuntimeLoader {
    #shared: Promise<unknown> | undefined;
    #loadedFrom: string | undefined;

    load(resolvedPath: string): Promise<unknown> {
        if (this.#shared !== undefined) {
            return this.#shared;
        }

        const pending = import(pathToFileURL(resolvedPath).href);

        this.#shared = pending;
        this.#loadedFrom = resolvedPath;
        pending.catch(() => {
            if (this.#shared === pending) {
                this.#shared = undefined;
                this.#loadedFrom = undefined;
            }
        });

        return pending;
    }

    path(): string | undefined {
        return this.#loadedFrom;
    }

    reset(): void {
        this.#shared = undefined;
        this.#loadedFrom = undefined;
    }
}

/** Stateless convenience wrapper; callers that need sharing own one OnnxRuntimeLoader. */
export function loadSharedOnnxRuntime(resolvedPath: string): Promise<unknown> {
    return import(pathToFileURL(resolvedPath).href);
}

export function onnxRuntimePackageSpec(version = ONNX_RUNTIME_NODE_VERSION): string {
    return `onnxruntime-node@${version}`;
}
