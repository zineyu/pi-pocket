/** Cross-platform path, executable naming, and PATH helpers. */

export function isWindows(platform: NodeJS.Platform = process.platform): boolean {
    return platform === "win32";
}

export function pathDelimiter(platform: NodeJS.Platform = process.platform): ";" | ":" {
    return isWindows(platform) ? ";" : ":";
}

export function exeName(base: string, platform: NodeJS.Platform = process.platform): string {
    return isWindows(platform) && !base.toLowerCase().endsWith(".exe") ? `${base}.exe` : base;
}

export function cmdName(base: string, platform: NodeJS.Platform = process.platform): string {
    return isWindows(platform) && !/\.(cmd|bat|exe)$/i.test(base) ? `${base}.cmd` : base;
}

/** Return a copy of `env` with `dir` prepended to `PATH` (matching Windows' case-insensitive key). */
export function prependPath(
    env: NodeJS.ProcessEnv,
    dir: string,
    platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
    const next: NodeJS.ProcessEnv = { ...env };
    const key = Object.keys(next).find((entry) => entry.toUpperCase() === "PATH") ?? "PATH";
    const existing = next[key];

    next[key] = existing ? `${dir}${pathDelimiter(platform)}${existing}` : dir;

    return next;
}
