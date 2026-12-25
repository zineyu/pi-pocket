/**
 * GitHub access through the signed-in `gh` command, plus repo/PR parsing.
 * Shared by the unified WatchService; never asks interactively.
 */
import { execFile } from "node:child_process";

export type Gh = (args: string[], cwd?: string, timeoutMs?: number) => Promise<string>;

const GH_TIMEOUT_MS = 60_000;

export const runGh: Gh = (args, cwd, timeoutMs = GH_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
        execFile(
            "gh",
            args,
            {
                ...(cwd === undefined ? {} : { cwd }),
                timeout: timeoutMs,
                maxBuffer: 64 * 1024 * 1024,
                env: {
                    ...process.env,
                    GH_PROMPT_DISABLED: "1",
                    GH_NO_UPDATE_NOTIFIER: "1",
                    GIT_TERMINAL_PROMPT: "0",
                    NO_COLOR: "1",
                    CLICOLOR: "0",
                },
            },
            (error, stdout, stderr) => {
                if (error === null) {
                    return resolve(stdout);
                }

                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                    return reject(
                        new Error(
                            "GitHub's gh command is not installed here. Install it, then sign in with gh auth login.",
                        ),
                    );
                }

                const said = String(stderr).trim().split("\n").at(-1) ?? "";

                reject(new Error((said || error.message).slice(0, 300)));
            },
        );
    });

export function repoArgs(repo: string): { repo: string; host?: string; path: string } {
    const parts = repo.split("/");

    return parts.length === 3
        ? { repo, host: parts[0]!, path: `${parts[1]}/${parts[2]}` }
        : { repo, path: repo };
}

export const apiArgs = (repo: string, ...rest: string[]): string[] => {
    const { host } = repoArgs(repo);

    return ["api", ...(host === undefined ? [] : ["--hostname", host]), ...rest];
};

const SEGMENT = /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,}(:\d+)?$/;

function joined(host: string | undefined, owner: string, name: string): string | undefined {
    const bare = name.replace(/\.git$/, "");

    if (
        !SEGMENT.test(owner) ||
        !SEGMENT.test(bare) ||
        [owner, bare].some((part) => part === "." || part === "..")
    ) {
        return undefined;
    }

    if (host === undefined || host.toLowerCase() === "github.com") {
        return `${owner}/${bare}`;
    }

    return HOST.test(host) ? `${host}/${owner}/${bare}` : undefined;
}

export function parseRepo(text: string): string | undefined {
    const value = text.trim().replace(/\/+$/, "");
    let match = /^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s#?]+)/.exec(value);

    if (match !== null) {
        return joined(match[1], match[2]!, match[3]!);
    }

    match = /^(?:ssh:\/\/)?[\w.-]+@([^:/\s]+)[:/]([^/\s]+)\/([^/\s]+)$/.exec(value);

    if (match !== null) {
        return joined(match[1], match[2]!, match[3]!);
    }

    const parts = value.split("/");

    if (parts.length === 2) {
        return joined(undefined, parts[0]!, parts[1]!);
    }

    return parts.length === 3 && HOST.test(parts[0]!)
        ? joined(parts[0], parts[1]!, parts[2]!)
        : undefined;
}

export function parsePr(text: string): { repo: string; number: number } | undefined {
    const value = text.trim();
    const url = /^(https?:\/\/[^\s]+?)\/pull\/(\d{1,9})(?:[/?#]\S*)?$/.exec(value);
    const short = /^([^\s#]+)#(\d{1,9})$/.exec(value);
    const match = url ?? short;
    const repo = match === null ? undefined : parseRepo(match[1]!);

    return repo === undefined || match === null ? undefined : { repo, number: Number(match[2]) };
}

const FOR_PI = /(^|[^\w@])@pi(?![\w-])/i;
const QUOTED = /^\s*>.*$|```[\s\S]*?```|`[^`\n]*`/gm;

export const mentionsPi = (body: string): boolean => FOR_PI.test(body.replace(QUOTED, ""));
