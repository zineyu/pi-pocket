import { execFile } from "node:child_process";
import { unlink } from "node:fs/promises";
import { resolve } from "node:path";
import {
    AppError,
    SwitchBranchSchema,
    type GitChange,
    type GitChangeStatus,
    type RevertChange,
    type SwitchBranch,
    type WorkspaceBranches,
    type WorkspaceChanges,
    type WorkspaceDiff,
} from "@pi-pocket/shared";
import { resolveNoFollow } from "./no-follow.ts";

const MAX_CHANGES = 500;
const MAX_DIFF_CHARS = 300_000;
const MAX_BRANCHES = 1_000;
const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

export class GitError extends Error {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;

    constructor(message: string, exitCode: number | null, stdout: string, stderr: string) {
        super(message);
        this.name = "GitError";
        this.exitCode = exitCode;
        this.stdout = stdout;
        this.stderr = stderr;
    }
}

export interface GitRunOptions {
    readonly cwd: string;
    readonly allowExit?: readonly number[];
    readonly timeoutMs?: number;
    readonly maxBuffer?: number;
    readonly signal?: AbortSignal;
}

function safeGitEnv(): NodeJS.ProcessEnv {
    return {
        ...process.env,
        GIT_LITERAL_PATHSPECS: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "true",
        GIT_PAGER: "cat",
        LC_ALL: "C",
    };
}

/** Run git without a shell, with literal pathspecs, no user hooks/fsmonitor, and bounded output. */
export async function git(args: readonly string[], options: GitRunOptions): Promise<string> {
    const fullArgs = [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
    ];

    return await new Promise<string>((resolveOutput, rejectOutput) => {
        execFile(
            "git",
            fullArgs,
            {
                cwd: options.cwd,
                env: safeGitEnv(),
                timeout: options.timeoutMs ?? GIT_TIMEOUT_MS,
                maxBuffer: options.maxBuffer ?? GIT_MAX_BUFFER,
                encoding: "utf8",
                ...(options.signal === undefined ? {} : { signal: options.signal }),
            },
            (error, stdout, stderr) => {
                const output = typeof stdout === "string" ? stdout : String(stdout ?? "");
                const errorOutput = typeof stderr === "string" ? stderr : String(stderr ?? "");

                if (error === null) {
                    resolveOutput(output);

                    return;
                }

                const rawCode = (error as NodeJS.ErrnoException & { code?: unknown }).code;
                const exitCode = typeof rawCode === "number" ? rawCode : null;

                if (exitCode !== null && (options.allowExit ?? []).includes(exitCode)) {
                    resolveOutput(output);

                    return;
                }

                const message =
                    errorOutput.trim() ||
                    output.trim() ||
                    (error instanceof Error ? error.message : "git command failed");

                rejectOutput(new GitError(message, exitCode, output, errorOutput));
            },
        );
    });
}

function toAppError(error: unknown, fallbackCode: "invalid" | "conflict" = "invalid"): AppError {
    if (error instanceof AppError) {
        return error;
    }

    if (error instanceof GitError) {
        const message = error.stderr.trim() || error.stdout.trim() || error.message;

        return new AppError(fallbackCode, message || "git command failed");
    }

    if (error instanceof Error) {
        return new AppError(fallbackCode, error.message);
    }

    return new AppError(fallbackCode, "git command failed");
}

function validateGitPath(rawPath: string): string {
    if (rawPath.includes("\0")) {
        throw new AppError("invalid", "Path contains a NUL byte");
    }

    const normalized = rawPath.replaceAll("\\", "/").trim();

    if (normalized === "" || normalized.startsWith("/") || normalized.includes("\0")) {
        throw new AppError("invalid", "Path must be relative to the repository");
    }

    const segments = normalized.split("/");

    if (segments.some((segment) => segment === "..")) {
        throw new AppError("forbidden", "Path escapes the repository");
    }

    return segments.filter((segment) => segment !== "." && segment.length > 0).join("/");
}

export async function validateBranchName(root: string, name: string): Promise<void> {
    if (name.length === 0 || name.startsWith("-") || /[\u0000-\u001f]/.test(name)) {
        throw new AppError("invalid", "Invalid branch name");
    }

    try {
        await git(["check-ref-format", "--branch", name], { cwd: root });
    } catch {
        throw new AppError("invalid", `Invalid branch name ${name}`);
    }
}

export async function repoRoot(cwd: string): Promise<string | null> {
    try {
        const output = await git(["rev-parse", "--show-toplevel"], { cwd });

        return output.trim() === "" ? null : resolve(output.trim());
    } catch {
        return null;
    }
}

export async function requireRepo(cwd: string): Promise<string> {
    const root = await repoRoot(cwd);

    if (root === null) {
        throw new AppError("not_found", "This session's folder is not in a git repository");
    }

    return root;
}

async function currentBranch(root: string): Promise<string | null> {
    try {
        const output = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], {
            cwd: root,
            allowExit: [1],
        });
        const branch = output.trim();

        return branch === "" ? null : branch;
    } catch {
        return null;
    }
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function mapStatusCode(code: string): GitChangeStatus {
    if (code === "??") {
        return "untracked";
    }

    if (CONFLICT_CODES.has(code)) {
        return "conflicted";
    }

    if (code.includes("R")) {
        return "renamed";
    }

    if (code.includes("C")) {
        return "copied";
    }

    if (code.includes("T")) {
        return "typechange";
    }

    if (code.includes("D")) {
        return "deleted";
    }

    if (code.includes("A")) {
        return "added";
    }

    return "modified";
}

export function parseStatus(output: string): GitChange[] {
    if (output.length === 0) {
        return [];
    }

    const tokens = output.split("\0");
    const files: GitChange[] = [];

    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];

        if (!token || token.length < 3) {
            continue;
        }

        const x = token[0]!;
        const y = token[1]!;
        const code = `${x}${y}`;

        if (code === "!!") {
            continue;
        }

        const path = token.slice(3);
        let oldPath: string | undefined;

        if (x === "R" || x === "C" || y === "R" || y === "C") {
            const next = tokens[index + 1];

            if (next !== undefined && next.length > 0) {
                oldPath = next;
                index += 1;
            }
        }

        files.push({
            path,
            status: mapStatusCode(code),
            staged: x !== " " && x !== "?",
            ...(oldPath === undefined ? {} : { oldPath }),
        });
    }

    return files;
}

async function readChanges(root: string): Promise<{ branch: string | null; files: GitChange[] }> {
    const [branch, statusOutput] = await Promise.all([
        currentBranch(root),
        git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
            cwd: root,
            timeoutMs: GIT_TIMEOUT_MS,
        }),
    ]);

    return { branch, files: parseStatus(statusOutput) };
}

export class WorkspaceGitService {
    async changes(cwd: string): Promise<WorkspaceChanges> {
        const root = await repoRoot(cwd);

        if (root === null) {
            return { repo: null, files: [], more: false };
        }

        const { branch, files } = await readChanges(root);

        return {
            repo: { root, branch },
            files: files.slice(0, MAX_CHANGES),
            more: files.length > MAX_CHANGES,
        };
    }

    async diff(cwd: string, rawPath: string, staged = false): Promise<WorkspaceDiff> {
        const root = await requireRepo(cwd);
        const path = validateGitPath(rawPath);
        const { files } = await readChanges(root);
        const change = files.find((entry) => entry.path === path);

        if (change === undefined) {
            throw new AppError("not_found", `No changed file ${path}`);
        }

        let diff: string;

        try {
            if (change.status === "untracked") {
                diff = await git(
                    [
                        "diff",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--no-color",
                        "--no-index",
                        "--unified=3",
                        "--",
                        "/dev/null",
                        path,
                    ],
                    { cwd: root, allowExit: [0, 1] },
                );
            } else {
                const args = [
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-color",
                    "--src-prefix=a/",
                    "--dst-prefix=b/",
                    "--unified=3",
                    ...(staged ? ["--cached"] : []),
                    "--",
                    path,
                ];

                diff = await git(args, { cwd: root, allowExit: [0, 1] });
            }
        } catch (error) {
            throw toAppError(error);
        }

        const truncated = diff.length > MAX_DIFF_CHARS;

        return {
            path,
            diff: truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
            truncated,
        };
    }

    async revert(cwd: string, rawPath: string): Promise<RevertChange> {
        const root = await requireRepo(cwd);
        const path = validateGitPath(rawPath);
        const { files } = await readChanges(root);
        const change = files.find((entry) => entry.path === path);

        if (change === undefined) {
            throw new AppError("not_found", `No changed file ${path}`);
        }

        if (change.status === "conflicted") {
            throw new AppError(
                "conflict",
                `Conflicted file ${path} cannot be reverted automatically`,
            );
        }

        if (change.status === "renamed" || change.status === "copied") {
            throw new AppError(
                "conflict",
                `Renamed or copied file ${path} cannot be reverted alone`,
            );
        }

        try {
            if (change.status === "untracked") {
                const resolved = await resolveNoFollow(root, path);

                await unlink(resolved.absolute);
            } else if (change.status === "added") {
                if (change.staged) {
                    await git(["rm", "--cached", "-f", "--", path], { cwd: root });
                }

                try {
                    const resolved = await resolveNoFollow(root, path);

                    await unlink(resolved.absolute);
                } catch (error) {
                    if (!(error instanceof AppError && error.code === "not_found")) {
                        throw error;
                    }
                }
            } else {
                await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", path], {
                    cwd: root,
                });
            }
        } catch (error) {
            throw toAppError(error);
        }

        return { path };
    }

    async branches(cwd: string): Promise<WorkspaceBranches> {
        const root = await requireRepo(cwd);
        const [current, localOutput, remoteOutput] = await Promise.all([
            currentBranch(root),
            git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], { cwd: root }),
            git(["for-each-ref", "--format=%(refname:short)", "refs/remotes"], { cwd: root }),
        ]);
        const local = localOutput
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        const remote = remoteOutput
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !line.endsWith("/HEAD"));

        return {
            root,
            current,
            detached: current === null,
            local: local.slice(0, MAX_BRANCHES),
            remote: remote.slice(0, MAX_BRANCHES),
            more: local.length > MAX_BRANCHES || remote.length > MAX_BRANCHES,
        };
    }

    async switchBranch(cwd: string, input: SwitchBranch): Promise<{ branch: string | null }> {
        const parsed = SwitchBranchSchema.safeParse(input);

        if (!parsed.success) {
            const message = parsed.error.issues.map((issue) => issue.message).join("; ");

            throw new AppError("invalid", message || "Invalid branch request");
        }

        const name = parsed.data.name;
        const root = await requireRepo(cwd);

        try {
            await validateBranchName(root, name);

            if (parsed.data.track !== undefined) {
                const track = parsed.data.track;

                if (track.startsWith("-") || /[\u0000-\u001f]/.test(track)) {
                    throw new AppError("invalid", "Invalid track branch");
                }

                const ref = `refs/remotes/${track}`;
                const verified = await git(
                    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
                    { cwd: root, allowExit: [0, 1] },
                );

                if (verified.trim() === "") {
                    throw new AppError("invalid", `Remote branch ${track} was not found`);
                }

                if (parsed.data.create === false) {
                    throw new AppError(
                        "invalid",
                        "Tracking a remote branch requires creating a local branch",
                    );
                }

                await git(["switch", "--create", name, "--track", ref], { cwd: root });
            } else if (parsed.data.create === true) {
                await git(["switch", "--create", name], { cwd: root });
            } else {
                await git(["switch", "--no-guess", name], { cwd: root });
            }
        } catch (error) {
            throw toAppError(error, "conflict");
        }

        return { branch: await currentBranch(root) };
    }
}
