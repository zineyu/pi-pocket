/** Identify npm installs without treating a local project's hoisted packages or an npx cache as a global install. */
import { constants, existsSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { cmdName, isWindows, prependPath } from "../kernel/platform.ts";
import { runProcess } from "./run-process.ts";

export type InstallKind = "git" | "npm-global" | "npm-local" | "npx" | "unknown";

/** Use the npm beside the Node.js that runs Pi Pocket, else the one on PATH. */
export function npmCommand(): { file: string; shell: boolean } {
    const windows = isWindows();
    const name = cmdName("npm");
    const beside = join(dirname(process.execPath), name);

    return { file: existsSync(beside) ? beside : name, shell: windows };
}

/** Resolve how to invoke npm using the bundled `npm-cli.js` when present, with Node's bin folder prepended to PATH. */
export function resolveNpmRun(
    args: readonly string[],
    options?: { npmCli?: string; env?: NodeJS.ProcessEnv },
): { command: string; args: string[]; shell: boolean; env: NodeJS.ProcessEnv } {
    const bin = dirname(process.execPath);
    const bundledNpmCli =
        options?.npmCli ??
        (isWindows()
            ? join(bin, "node_modules", "npm", "bin", "npm-cli.js")
            : join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    const env = prependPath(
        {
            ...(options?.env ?? process.env),
            NPM_CONFIG_UPDATE_NOTIFIER: "false",
            npm_config_update_notifier: "false",
        },
        bin,
    );

    if (existsSync(bundledNpmCli)) {
        return {
            command: process.execPath,
            args: [bundledNpmCli, ...args],
            shell: false,
            env,
        };
    }

    const { file, shell } = npmCommand();

    return {
        command: shell ? `"${file}"` : file,
        args: [...args],
        shell,
        env,
    };
}

/** The global package folder for this Node.js, not another npm on PATH. */
export async function globalNpmRoot(): Promise<string> {
    const { command, args, shell, env } = resolveNpmRun(["root", "-g"]);
    const result = await runProcess(command, args, {
        shell,
        env,
        timeoutMs: 20_000,
        maxBytes: 1024 * 1024,
    });

    if (result.timedOut || result.code !== 0) {
        throw new Error(
            result.stderr.trim() ||
                `npm root -g failed (exit ${result.code ?? (result.timedOut ? "timeout" : "unknown")})`,
        );
    }

    return result.stdout.trim();
}

/** Git detection belongs to Updates. Only an exact global root match permits a package swap. */
export async function npmInstallKind(appRoot: string): Promise<InstallKind> {
    const root = await realpath(appRoot).catch(() => resolve(appRoot));
    const parts = [...resolve(appRoot).split(sep), ...root.split(sep)];

    if (parts.includes("_npx") && parts.includes("node_modules")) {
        return "npx";
    }

    const parent = await realpath(dirname(root)).catch(() => dirname(root));
    const configured = process.env.PI_POCKET_NPM_ROOT?.trim();

    if (configured !== undefined && configured !== "") {
        const expected = await realpath(configured).catch(() => undefined);

        if (expected !== undefined && parent === expected) {
            return "npm-global";
        }
    }

    const global = await globalNpmRoot()
        .then((path) => realpath(path))
        .catch(() => undefined);

    if (global !== undefined && parent === global) {
        return "npm-global";
    }

    return parts.includes("node_modules") ? "npm-local" : "unknown";
}

/**
 * Both renames need the parent, and an install owned by another user must not be replaced. The update's state folder
 * beside the package must take its files too, when an earlier update left it.
 */
export async function npmWritable(appRoot: string): Promise<boolean> {
    return Promise.all([
        access(appRoot, constants.W_OK),
        access(dirname(appRoot), constants.W_OK),
    ]).then(
        () => true,
        () => false,
    );
}
