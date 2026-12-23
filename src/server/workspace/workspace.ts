/**
 * A conversation's folder on this machine, as people reach it through the app: which files a person may load or read,
 * the file viewer, the files for `@` mentions, Changes, its git branch, uploads, and new folders from the folder picker. The
 * operations people call directly check who may do them; `conversationPath` and `uploadDirectory` leave seeing the
 * conversation to their callers.
 */
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Conversation, ConversationId } from "@earendil-works/pi-durable";
import type { SessionMeta } from "../docs.ts";
import type { ManagedStorage } from "../infra/managed-storage.ts";
import type { Transcripts } from "../conversation/transcripts.ts";

export interface WorkspaceDeps {
    readonly canonicalDataDir: string;
    readonly commands: { note(id: ConversationId, user: User, text: string): Promise<void> };
    readonly dataDir: string;
    readonly managedStorage: ManagedStorage;
    readonly transcripts: Pick<Transcripts, "entriesAfter">;
    conversation(id: ConversationId): Promise<Conversation>;
    cwdOf(id: ConversationId): string;
    forkedFrom(id: ConversationId): SessionMeta["forkedFrom"];
    isBusy(id: ConversationId): boolean;
    knownForkParent(id: ConversationId): boolean;
    requireActiveSession(id: ConversationId): void;
    rootOf(id: ConversationId): ConversationId;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    workspaceScheme(cwd: string): string | undefined;
}
import {
    type Branches,
    branchesIn,
    gitDirOf,
    type Head,
    headOf,
    isRemoteBranch,
    localName,
    switchBranch,
    validBranchName,
} from "./branches.ts";
import { type Changes, changesIn, diffOf, editFacts, revertFile } from "./changes.ts";
import type { User } from "../kernel/config.ts";
import { AppError, describe } from "../kernel/errors.ts";
import type { ReadableFile, UploadContent } from "../artifacts/upload-content.ts";
import { uploadDirectory } from "../artifacts/upload-references.ts";
import { createUploadGrant } from "./file-policy.ts";
import { FileLists, type FileListing, type FileView, viewFile } from "./files.ts";
import { displayPath, expandHome } from "../kernel/paths.ts";
import type { ClientEntry } from "../conversation/projection.ts";

/** How many sessions' Pi edits are kept between looks at Changes (`#edits`). */
const EDITS_KEPT = 64;

export class Workspace {
    readonly #app: WorkspaceDeps;

    constructor(app: WorkspaceDeps) {
        this.#app = app;
    }

    /** The files in each folder, for `@` mentions. */
    readonly #files = new FileLists();

    /** Refuse a local file or Git action for a session on a workspace URI. */
    requireLocal(id: ConversationId): void {
        if (this.#app.workspaceScheme(this.#app.cwdOf(id)) !== undefined) {
            throw new AppError(
                "invalid",
                "Local file and Git operations are not available for remote workspaces.",
            );
        }
    }

    /**
     * The looks at what a conversation's folder changed that are under way, per conversation. Every tab that shows a
     * session asks (the top bar's count), often together as Pi moves on; those that ask while a look is under way share
     * it, as each reads the new history for Pi's edits and runs git. One asked after it ends looks again, so what it
     * says is never older than the question.
     */
    readonly #changesUnderWay = new Map<ConversationId, Promise<Changes>>();

    /**
     * What Changes needs of each session's history (`editFacts`) and the newest entry it read, for the sessions looked
     * at last: entries never change, so a look reads only those added since, not the whole history each time.
     */
    readonly #edits = new Map<ConversationId, { last: number; entries: ClientEntry[] }>();

    /**
     * Where each folder's repository keeps its files, for a minute: views ask on every update. A folder in none is
     * asked about again after a few seconds, so one Pi has just run `git init` in shows its branch soon.
     */
    readonly #gitDirs = new Map<string, { gitDir: string | undefined; at: number }>();

    #gitDir(cwd: string): string | undefined {
        if (this.#app.workspaceScheme(cwd) !== undefined) {
            // View metadata has no local repository; explicit local Git actions stay guarded.
            return undefined;
        }

        const known = this.#gitDirs.get(cwd);

        if (
            known !== undefined &&
            Date.now() - known.at < (known.gitDir === undefined ? 5000 : 60_000)
        ) {
            return known.gitDir;
        }

        const gitDir = gitDirOf(cwd);

        this.#gitDirs.set(cwd, { gitDir, at: Date.now() });

        return gitDir;
    }

    /** Whether a folder is in a git repository. */
    inRepository(cwd: string): boolean {
        return this.#gitDir(cwd) !== undefined;
    }

    /** What a conversation's folder has checked out, for its view: its repository's HEAD file, read as it is now. */
    head(id: ConversationId): Head | undefined {
        const gitDir = this.#gitDir(this.#app.cwdOf(id));

        return gitDir === undefined ? undefined : headOf(gitDir);
    }

    /** The branches of a session's repository, for the branch sheet. */
    async branches(id: ConversationId, user: User): Promise<Branches> {
        this.#app.requireActiveSession(id);
        this.requireLocal(id);

        const cwd = this.#app.cwdOf(id);

        if (this.#gitDir(cwd) === undefined) {
            throw new AppError("not_found", "This session's folder is not in a git repository.");
        }

        return branchesIn(cwd).catch((error: unknown) => {
            throw new AppError("conflict", describe(error));
        });
    }

    /**
     * Switch a session's folder to another branch: one there already, a new one from what is checked out (`create`),
     * or a new one following a remote branch (`track`). It changes the files under Pi, so it waits until Pi is not
     * working; Pi is told with its next message.
     */
    async switchBranch(
        id: ConversationId,
        user: User,
        request: { name?: unknown; create?: unknown; track?: unknown },
    ): Promise<{ branch: string }> {
        this.#app.requireActiveSession(id);
        this.requireLocal(id);

        const track = typeof request.track === "string" ? request.track : undefined;
        const name =
            typeof request.name === "string" ? request.name.trim() : track && localName(track);
        const cwd = this.#app.cwdOf(id);

        if (track !== undefined && !(await isRemoteBranch(cwd, track))) {
            throw new AppError("invalid", `${track} is not a remote branch here.`);
        }

        if (!name || !(await validBranchName(cwd, name))) {
            throw new AppError(
                "invalid",
                `${name ? `“${name}”` : "That"} cannot be a branch name.`,
            );
        }

        if (this.#app.isBusy(id)) {
            throw new AppError(
                "conflict",
                "Pi is working here: wait for it, or stop it, before switching branches.",
            );
        }

        const before = this.head(id);

        await switchBranch(cwd, {
            name,
            create: request.create === true,
            ...(track ? { track } : {}),
        }).catch((error: unknown) => {
            throw new AppError("conflict", describe(error));
        });
        const from = before !== undefined && "branch" in before ? ` from ${before.branch}` : "";
        const what =
            request.create === true || track !== undefined
                ? `made the branch ${name}${track ? `, following ${track},` : ""} and switched to it${from}`
                : `switched the branch${from} to ${name}`;

        await this.#app.commands.note(id, user, what);

        return { branch: name };
    }

    /** A folder to work in, as its whole path: a 404 when it is not there, so the folder picker can offer to make it. */
    checkDirectory(path: string): string {
        if (this.#app.workspaceScheme(path.trim()) !== undefined) {
            throw new AppError(
                "invalid",
                "Use the registered workspace resolver for remote workspace URIs.",
            );
        }

        const trimmed = path.trim();
        // On Windows, bare `D:` resolves to that drive's current folder rather than its root.
        const target =
            trimmed === ""
                ? "~"
                : process.platform === "win32" && /^[A-Za-z]:$/.test(trimmed)
                  ? `${trimmed}\\`
                  : trimmed;
        const absolute = resolve(expandHome(target));
        let found;

        try {
            found = statSync(absolute);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "ENOTDIR") {
                throw new AppError("invalid", `${absolute} is inside a file, not a folder.`);
            }

            if (code === "ELOOP") {
                throw new AppError("invalid", `${absolute} is a link to nothing.`);
            }

            if (code !== "ENOENT") {
                throw new AppError("invalid", `Could not open ${absolute}: ${describe(error)}`);
            }

            // Not there, unless it is a link to nowhere: that cannot be made a folder either.
            throw lstatSync(absolute, { throwIfNoEntry: false }) === undefined
                ? new AppError("not_found", `${absolute} isn't there.`)
                : new AppError("invalid", `${absolute} is a link to nothing.`);
        }

        if (!found.isDirectory()) {
            throw new AppError("invalid", `${absolute} is a file, not a folder.`);
        }

        return absolute;
    }

    /**
     * Make a folder to start a session in or move one to, with any folders missing above it. A folder already there is
     * fine: it is the one asked for. Returns its path.
     */
    makeFolder(user: User, path: string): string {
        const written = path.trim();

        if (written === "" || written.includes("\0")) {
            throw new AppError("invalid", "Name the folder to make.");
        }

        const expanded = expandHome(written);

        if (!isAbsolute(expanded)) {
            throw new AppError("invalid", "Give the folder's whole path, from / or ~.");
        }

        const absolute = resolve(expanded);

        try {
            mkdirSync(absolute, { recursive: true });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            // A file in the way, or a link that leads nowhere (or in a loop): the path cannot be a folder.
            throw new AppError(
                "conflict",
                code === "EEXIST" || code === "ENOTDIR"
                    ? `${absolute} is a file, or inside one.`
                    : code === "ENOENT" || code === "ELOOP"
                      ? `${absolute} is a broken link, or inside one.`
                      : `Could not make ${absolute}: ${describe(error)}`,
            );
        }

        // Made, or a folder already: either way it must be a folder now.
        return this.checkDirectory(absolute);
    }

    /** A path as a conversation means it: absolute, `~/…`, or relative to the conversation's working directory. */
    conversationPath(id: ConversationId, path: string): string {
        this.requireLocal(id);

        return resolve(this.#app.cwdOf(id), expandHome(path.trim()));
    }

    /** Can this source pass on a particular upload? Verifies canonical store, symlink integrity, and issuance. */
    uploadGrant(
        id: ConversationId,
    ): (ref: string, issued?: UploadContent) => Promise<UploadContent | undefined> {
        if (this.#app.sessionMeta(id) === undefined) {
            return async () => undefined;
        }

        const inherited = this.#app.sessionMeta(id)?.inheritedUploads;

        return createUploadGrant({
            dataDir: this.#app.dataDir,
            canonicalDataDir: this.#app.canonicalDataDir,
            managedStorage: this.#app.managedStorage,
            agentDir: getAgentDir(),
            session: String(id),
            inherited,
            content: this.#app.sessionMeta(id)?.inheritedUploadContent,
            ancestors: new Set(
                (Array.isArray(inherited) && inherited.length > 0 ? this.#lineage(id) : []).map(
                    String,
                ),
            ),
        });
    }

    #requireLocalSession(user: User, id: ConversationId): void {
        this.#app.requireActiveSession(id);
        this.requireLocal(id);

        if (this.#app.sessionMeta(this.#app.rootOf(id)) === undefined) {
            throw new AppError("not_found", "No such session");
        }
    }

    /** Resolve a path inside a local session's working folder. */
    conversationFile(user: User, id: ConversationId, path: string): ReadableFile {
        this.#requireLocalSession(user, id);

        // A listing returns literal names, including spaces. Read the same name that was displayed.
        return resolve(this.#app.cwdOf(id), expandHome(path));
    }

    readableFile(user: User, id: ConversationId, path: string): ReadableFile {
        return this.conversationFile(user, id, path);
    }

    /** This session and the sessions it was forked from, nearest first. */
    #lineage(id: ConversationId): ConversationId[] {
        const lineage = new Set([id]);

        // A removed session in between still links its fork to the sessions before it (`session-cleanup.ts`).
        for (let from = this.#app.forkedFrom(id); from !== undefined;) {
            const parent = from.id as unknown as ConversationId;

            if (
                !Number.isSafeInteger(parent) ||
                Number(parent) <= 0 ||
                lineage.has(parent) ||
                !this.#app.knownForkParent(parent)
            ) {
                return [id];
            }

            lineage.add(parent);
            from = this.#app.forkedFrom(parent);
        }

        return [...lineage];
    }

    /** Files in the session's folder for `@` mentions. */
    async fileList(id: ConversationId, user: User): Promise<FileListing> {
        this.#requireLocalSession(user, id);
        await this.#app.conversation(id);

        return this.#files.get(this.#app.cwdOf(id));
    }

    /**
     * A file or folder for the viewer: its text, or that it is an image, a folder's entries, or binary.
     */
    async viewFile(
        id: ConversationId,
        user: User,
        path: string,
    ): Promise<{ path: string; display: string } & FileView> {
        this.#requireLocalSession(user, id);
        await this.#app.conversation(id);

        try {
            const file = resolve(this.#app.cwdOf(id), expandHome(path));

            return {
                path: file,
                display: displayPath(file, this.#app.cwdOf(id)),
                ...(await viewFile(file)),
            };
        } catch (error) {
            if (error instanceof AppError && error.code !== "not_found") {
                throw error;
            }

            if (error instanceof AppError || (error as NodeJS.ErrnoException).code === "ENOENT") {
                throw new AppError("not_found", `${path} is not there.`);
            }

            throw new AppError("conflict", describe(error));
        }
    }

    /**
     * Undo the uncommitted changes to one file of a session's repository. It changes files under Pi, so it takes the
     * right to drive and waits until Pi is not working; Pi is told, with its next message.
     */
    async revertChange(id: ConversationId, user: User, path: string): Promise<void> {
        this.#app.requireActiveSession(id);
        this.requireLocal(id);

        if (this.#app.isBusy(id)) {
            throw new AppError(
                "conflict",
                "Pi is working here: wait for it, or stop it, before undoing a file.",
            );
        }

        const kind = await revertFile(this.#app.cwdOf(id), path).catch((error: unknown) => {
            throw new AppError("conflict", describe(error));
        });
        const what =
            kind === "new" || kind === "added"
                ? `deleted ${path}, which was new since the last commit`
                : `undid the uncommitted changes to ${path}`;

        this.#forgetChanges(id);
        await this.#app.commands.note(id, user, what);
    }

    /** What changed in a session's folder: Pi's edits, and the uncommitted changes of its git repository. */
    async changes(id: ConversationId, user: User): Promise<Changes> {
        this.#app.requireActiveSession(id);
        this.requireLocal(id);

        const underWay = this.#changesUnderWay.get(id);

        if (underWay !== undefined) {
            return underWay;
        }

        const pending = (async () =>
            changesIn(this.#app.cwdOf(id), await this.#editEntries(id)))().finally(() => {
            if (this.#changesUnderWay.get(id) === pending) {
                this.#changesUnderWay.delete(id);
            }
        });

        this.#changesUnderWay.set(id, pending);

        return pending;
    }

    /** A session's history as far as Changes reads it, oldest first, read from storage since the last look. */
    async #editEntries(id: ConversationId): Promise<ClientEntry[]> {
        const read = await this.#app.transcripts.entriesAfter(
            id,
            this.#edits.get(id)?.last ?? 0,
            false,
        );
        // Another look may have read some of them meanwhile: keep each entry once, in order.
        const known = this.#edits.get(id) ?? { last: 0, entries: [] };
        const added = read.entries.flatMap((entry) => {
            const facts = entry.id > known.last ? editFacts(entry) : undefined;

            return facts === undefined ? [] : [facts];
        });
        const next = {
            last: Math.max(known.last, read.last),
            entries: added.length === 0 ? known.entries : [...known.entries, ...added],
        };

        this.#edits.delete(id);
        this.#edits.set(id, next);

        if (this.#edits.size > EDITS_KEPT) {
            this.#edits.delete(this.#edits.keys().next().value!);
        }

        return next.entries;
    }

    /** Looks under way began before a file was undone: one asked from now on looks again. */
    #forgetChanges(id: ConversationId): void {
        this.#changesUnderWay.delete(id);
    }

    /** The diff of one changed file in a session's repository. */
    async changeDiff(id: ConversationId, user: User, path: string): Promise<string> {
        this.#app.requireActiveSession(id);
        this.requireLocal(id);

        try {
            return await diffOf(this.#app.cwdOf(id), path);
        } catch (error) {
            throw new AppError("not_found", describe(error));
        }
    }

    uploadDirectory(id: ConversationId): string {
        return uploadDirectory(this.#app, id);
    }
}
