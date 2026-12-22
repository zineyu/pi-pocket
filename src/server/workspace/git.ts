/**
 * Git as Pi Pocket runs it for itself (Changes, branches, worktrees): without a file system monitor, without optional
 * locks so it never gets in the way of Pi's own git commands, with paths taken literally (a file named `*` is that
 * file, not every file), and in English, so a failure can be told from another by what git says. Programs a
 * repository configures, such as clean and smudge filters, still run, as they do for any git command there.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export type GitOptions = {
    /** Exit codes besides 0 that still mean success. */
    allowExit?: number[];
    timeoutMs?: number;
    maxBuffer?: number;
    /** Disable hooks and file-protocol handlers for read-only metadata inspection. */
    safeReadOnly?: boolean;
    signal?: AbortSignal;
};

/** A git command that failed, with what git said (or why it did not run) as its message. */
export class GitError extends Error {
    /** Git's exit code; undefined when it did not get to exit (a timeout, or no git). */
    readonly exitCode: number | undefined;

    constructor(message: string, exitCode: number | undefined) {
        super(message);
        this.exitCode = exitCode;
    }
}

/** Read the short 7-character git HEAD SHA of `dir` without spawning git (returns undefined outside a git checkout). */
export function readGitHeadSync(dir: string): string | undefined {
    try {
        const dotGitPath = join(dir, ".git");
        let gitDir = dotGitPath;
        let commonDir = dotGitPath;

        try {
            const pointer = readFileSync(dotGitPath, "utf8").trim();
            const match = /^gitdir:\s*(.+)$/.exec(pointer);

            if (match !== null) {
                gitDir = resolve(dir, match[1]!.trim());

                try {
                    const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();

                    commonDir = resolve(gitDir, common);
                } catch {
                    commonDir = gitDir;
                }
            }
        } catch {
            // `.git` is a directory, not a file.
        }

        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();

        if (head.startsWith("ref:")) {
            const ref = head.slice(4).trim();

            if (!ref.startsWith("refs/") || ref.includes("..")) {
                return undefined;
            }

            const refPath = join(commonDir, ...ref.split("/"));

            try {
                const sha = readFileSync(refPath, "utf8").trim();

                return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 7) : undefined;
            } catch {
                // Packed ref fallback.
                const packed = readFileSync(join(commonDir, "packed-refs"), "utf8");

                for (const line of packed.split(/\r?\n/)) {
                    if (line.endsWith(` ${ref}`)) {
                        const sha = line.split(" ")[0] ?? "";

                        return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 7) : undefined;
                    }
                }

                return undefined;
            }
        }

        return /^[0-9a-f]{7,64}$/i.test(head) ? head.slice(0, 7) : undefined;
    } catch {
        return undefined;
    }
}

/** Run git in `cwd` and return what it printed. */
export function git(cwd: string, args: string[], options: GitOptions = {}): Promise<string> {
    const {
        allowExit = [],
        timeoutMs = 60_000,
        maxBuffer = 16 * 1024 * 1024,
        safeReadOnly = false,
        signal,
    } = options;
    const prefix = safeReadOnly
        ? [
              "-c",
              "core.fsmonitor=false",
              "-c",
              "core.hooksPath=/dev/null",
              "-c",
              "protocol.file.allow=never",
          ]
        : ["-c", "core.fsmonitor=false"];

    return new Promise((resolve, reject) => {
        execFile(
            "git",
            [...prefix, ...args],
            {
                cwd,
                timeout: timeoutMs,
                maxBuffer,
                ...(signal === undefined ? {} : { signal }),
                env: {
                    ...process.env,
                    GIT_LITERAL_PATHSPECS: "1",
                    GIT_OPTIONAL_LOCKS: "0",
                    LC_ALL: "C",
                },
            },
            (error, stdout, stderr) => {
                const code = typeof error?.code === "number" ? error.code : undefined;

                if (error === null || (code !== undefined && allowExit.includes(code))) {
                    resolve(stdout);
                } else {
                    reject(new GitError(stderr.trim() || error.message, code));
                }
            },
        );
    });
}
