/**
 * GitHub access through the signed-in `gh` command, plus repo/PR parsing and writer checks.
 * Shared by the unified WatchService; never asks interactively.
 */
import { execFile } from "node:child_process";
import { AppError } from "@pi-pocket/shared";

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

export function repoOfUrl(url: string): string {
    const match = /^https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/\d{1,9}$/.exec(url);
    const repo = match === null ? undefined : joined(match[1], match[2]!, match[3]!);

    if (repo === undefined) {
        throw new AppError("invalid", `${url.slice(0, 200)} is not a pull request's address.`);
    }

    return repo;
}

export const BRANCH =
    /^(?![-/.])(?!.*(?:\.\.|@\{|\/\/|\/\.))(?!.*(?:[/.]|\.lock)$)(?!@$)[^\s\p{Cc}\p{Cf}\\~^:?*["'`\u201c\u201d\u2018\u2019]{1,255}$/u;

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

export function prUrl(repo: string, number: number): string {
    const { host, path } = repoArgs(repo);

    return `https://${host ?? "github.com"}/${path}/pull/${number}`;
}

export type RepoInfo = {
    repo: string;
    defaultBranch: string;
    push: boolean;
    private: boolean;
};

const signedIn = new WeakMap<Gh, Map<string, number>>();
const SIGNED_IN_MS = 3_600_000;

export async function requireHost(gh: Gh, host: string | undefined): Promise<void> {
    if (host === undefined || host.toLowerCase() === "github.com") {
        return;
    }

    const key = host.toLowerCase();
    const known = signedIn.get(gh) ?? new Map<string, number>();
    const at = known.get(key);

    if (at !== undefined && Date.now() - at < SIGNED_IN_MS) {
        return;
    }

    const user = await gh(["config", "get", "-h", host, "user"]).then(
        (out) => out.trim(),
        () => "",
    );

    if (user === "") {
        throw new AppError(
            "forbidden",
            `This machine's gh is not signed in to ${host} (gh auth login --hostname ${host}).`,
        );
    }

    known.set(key, Date.now());
    signedIn.set(gh, known);
}

function hostOf(repo: string): string | undefined {
    return repoArgs(repo).host;
}

function repoPath(repo: string): string {
    return repoArgs(repo).path;
}

export async function repoInfo(gh: Gh, repo: string): Promise<RepoInfo> {
    const { host } = repoArgs(repo);

    await requireHost(gh, host);
    let found: {
        full_name?: string;
        default_branch?: string;
        private?: boolean;
        permissions?: { push?: boolean; admin?: boolean };
    };

    try {
        found = JSON.parse(await gh(apiArgs(repo, `repos/${repoPath(repo)}`))) as typeof found;
    } catch (error) {
        const said = String(error);

        throw new AppError(
            /not found|404/i.test(said) ? "not_found" : "unavailable",
            /not found|404/i.test(said)
                ? `GitHub has no repository ${repo} that this machine's gh account can see.`
                : `GitHub could not be asked about ${repo}: ${said.slice(0, 200)}`,
        );
    }

    const name = found.full_name ?? repoPath(repo);
    const named = host === undefined ? name : `${host}/${name}`;
    const defaultBranch = found.default_branch ?? "main";

    if (parseRepo(named) !== named) {
        throw new AppError("unavailable", `GitHub named ${repo} oddly: ${name.slice(0, 100)}.`);
    }

    if (!BRANCH.test(defaultBranch)) {
        throw new AppError(
            "unavailable",
            `GitHub named ${repo}'s default branch oddly: ${defaultBranch.slice(0, 100)}.`,
        );
    }

    return {
        repo: named,
        defaultBranch,
        push: found.permissions?.push === true || found.permissions?.admin === true,
        private: found.private === true,
    };
}

export async function requirePush(gh: Gh, repo: string): Promise<RepoInfo> {
    const info = await repoInfo(gh, repo);

    if (!info.push) {
        throw new AppError("forbidden", `This machine's gh account cannot push to ${info.repo}.`);
    }

    return info;
}

export const sameRepo = (a: string | undefined, b: string | undefined): boolean =>
    a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

export const MAY_WRITE: ReadonlySet<string> = new Set(["MEMBER", "COLLABORATOR"]);

const LOGIN = /^[A-Za-z0-9][\w-]{0,38}$/;
const writing = new WeakMap<Gh, Map<string, { write: boolean | undefined; at: number }>>();
const WRITE_MS = 10 * 60_000;
const UNTOLD_MS = 60_000;
const MAX_WRITING = 2_000;

export async function canWrite(gh: Gh, repo: string, login: string): Promise<boolean | undefined> {
    if (!LOGIN.test(login)) {
        return false;
    }

    const known = writing.get(gh) ?? new Map<string, { write: boolean | undefined; at: number }>();
    const key = `${repo.toLowerCase()} ${login.toLowerCase()}`;
    const had = known.get(key);
    const now = Date.now();

    writing.set(gh, known);

    if (had !== undefined && now - had.at < (had.write === undefined ? UNTOLD_MS : WRITE_MS)) {
        return had.write;
    }

    let write: boolean | undefined;

    try {
        await requireHost(gh, hostOf(repo));
        const found = JSON.parse(
            await gh(apiArgs(repo, `repos/${repoPath(repo)}/collaborators/${login}/permission`)),
        ) as { permission?: unknown; user?: { permissions?: { push?: unknown } } | null };

        write =
            found.permission === "admin" ||
            found.permission === "write" ||
            found.user?.permissions?.push === true;
    } catch {
        write = undefined;
    }

    known.set(key, { write, at: now });

    if (known.size > MAX_WRITING) {
        const oldest = known.keys().next().value;

        if (oldest !== undefined) {
            known.delete(oldest);
        }
    }

    return write;
}

export async function fromWriter(
    gh: Gh,
    repo: string,
    association: string | undefined,
    login: string | undefined,
): Promise<boolean> {
    if (association === "OWNER") {
        return true;
    }

    return MAY_WRITE.has(association ?? "") && (await canWrite(gh, repo, login ?? "")) === true;
}

const FOR_PI = /(^|[^\w@])@pi(?![\w-])/i;
const QUOTED = /^\s*>.*$|```[\s\S]*?```|`[^`\n]*`/gm;

export const mentionsPi = (body: string): boolean => FOR_PI.test(body.replace(QUOTED, ""));

export const login = (name: string | undefined): string =>
    (name ?? "").replace(/[^\w.[\]-]/g, "").slice(0, 60) || "someone";

export class GhViewers {
    readonly #viewers = new Map<string, { login: string; at: number }>();

    async login(gh: Gh, host: string | undefined, now: number): Promise<string> {
        const key = host ?? "github.com";
        let viewer = this.#viewers.get(key);

        if (viewer === undefined || now - viewer.at > 3_600_000) {
            const found = await gh([
                "api",
                ...(host === undefined ? [] : ["--hostname", host]),
                "user",
                "--jq",
                ".login",
            ]);

            viewer = { login: found.trim(), at: now };
            this.#viewers.set(key, viewer);
        }

        return viewer.login;
    }
}
