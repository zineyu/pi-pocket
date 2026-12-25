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
