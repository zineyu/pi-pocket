/**
 * Repository checkout and cached origin lookup for PiP (`pip.ts`).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SessionMeta } from "../../docs.ts";
import type { Watches } from "../../execution/watches.ts";
import type { User } from "../../kernel/config.ts";
import { describe } from "../../kernel/errors.ts";
import { git } from "../../workspace/git.ts";
import { originRepo, parseRepo, requirePush, sameRepo } from "../../workspace/github.ts";
import { CLONE_TIMEOUT_MS, ORIGIN_FOR_MS } from "./format.ts";

export interface PipCheckoutDeps {
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly watches: Pick<Watches, "gh">;
    log(line: string): void;
    sessionCatalogue(): Readonly<Record<string, SessionMeta>>;
    workspaceScheme(cwd: string): string | undefined;
}

export class PipCheckout {
    readonly #app: PipCheckoutDeps;
    readonly #cloning = new Map<string, Promise<string>>();
    readonly #origins = new Map<string, { repo: string | undefined; at: number }>();

    constructor(app: PipCheckoutDeps) {
        this.#app = app;
    }

    async checkout(user: User, repo: string): Promise<string> {
        const app = this.#app;
        const named = parseRepo(repo);

        if (named === undefined) {
            throw new Error(`${repo} is not a repository: say owner/name, or its address.`);
        }

        const info = await requirePush(app.watches.gh, named);

        // What GitHub answered becomes a path: nothing in it may climb out of `repos/`.
        if (parseRepo(info.repo) !== info.repo) {
            throw new Error(`${info.repo} is not a repository name this server can clone.`);
        }

        const clone = join(app.dataDir, "repos", ...info.repo.split("/"));
        const folders = new Set<string>();

        for (const meta of Object.values(app.sessionCatalogue())) {
            if (meta.pip === undefined && meta.createdBy === user.id) {
                folders.add(meta.worktree?.source ?? meta.cwd);
            }
        }

        folders.add(app.defaultCwd);

        for (const folder of [clone, ...[...folders].slice(0, 200)]) {
            if (
                app.workspaceScheme(folder) === undefined &&
                existsSync(folder) &&
                sameRepo(await this.#origin(folder), info.repo)
            ) {
                return (
                    await git(folder, ["rev-parse", "--show-toplevel"]).catch(() => folder)
                ).trim();
            }
        }

        let cloning = this.#cloning.get(info.repo);

        if (cloning === undefined) {
            // Not the repository's checkout, or the loop above had taken it: never clone into it.
            if (existsSync(clone)) {
                throw new Error(
                    `${clone} is there but is not a checkout of ${info.repo}: move it away, then ask again.`,
                );
            }

            mkdirSync(dirname(clone), { recursive: true });
            this.#clearParts(clone);
            // `~` is in no GitHub repository's name: no clone of another repository is ever taken for a part.
            const part = `${clone}~part-${randomUUID().slice(0, 8)}`;

            cloning = app.watches
                .gh(["repo", "clone", info.repo, part], undefined, CLONE_TIMEOUT_MS)
                .then(() => {
                    renameSync(part, clone);
                    this.#origins.delete(clone);

                    return clone;
                })
                .catch((error: unknown) => {
                    // A git still writing there after a timeout fails once the folder is gone: harmless.
                    rmSync(part, { recursive: true, force: true });

                    throw error;
                })
                .finally(() => this.#cloning.delete(info.repo));
            this.#cloning.set(info.repo, cloning);
        }

        try {
            return await cloning;
        } catch (error) {
            throw new Error(`${info.repo} could not be cloned: ${describe(error)}`);
        }
    }

    /**
     * Remove what clones of this repository left behind when the server stopped midway: their `~part-*` folders, once
     * older than a clone may take (a git cut off by a restart may still write to a newer one).
     */
    #clearParts(clone: string): void {
        const folder = dirname(clone);
        const prefix = `${basename(clone)}~part-`;
        const before = Date.now() - CLONE_TIMEOUT_MS;

        for (const name of readdirSync(folder)) {
            const part = join(folder, name);

            try {
                if (name.startsWith(prefix) && statSync(part).mtimeMs < before) {
                    rmSync(part, { recursive: true, force: true });
                }
            } catch (error) {
                this.#app.log(`could not remove ${part}: ${describe(error)}`);
            }
        }
    }

    /** A folder's GitHub repository, kept a few minutes: PiP asks of many folders. */
    async #origin(folder: string): Promise<string | undefined> {
        const now = Date.now();
        const known = this.#origins.get(folder);

        if (known !== undefined && now - known.at < ORIGIN_FOR_MS) {
            return known.repo;
        }

        const repo = await originRepo(folder);

        this.#origins.set(folder, { repo, at: now });

        return repo;
    }
}
