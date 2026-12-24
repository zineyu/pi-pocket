import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type {
    FsBrowse,
    FsPostResult,
    WorkspaceBranches,
    WorkspaceChanges,
    WorkspaceDiff,
    WorkspaceFiles,
    WorkspaceFilePreview,
    Worktree,
} from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";

const servers: PocketServer[] = [];
const tempDirs: string[] = [];
const WRITE_HEADERS = { "content-type": "application/json", "x-pocket": "1" };

afterEach(async () => {
    while (servers.length > 0) {
        await servers.pop()!.close();
    }

    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));

    tempDirs.push(dir);

    return dir;
}

function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            LC_ALL: "C",
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
        },
    });
}

function makeRepo(): string {
    const repo = tempDir("pi-pocket-repo-");

    git(repo, ["init"]);
    writeFileSync(join(repo, "README.md"), "hello world\n");
    writeFileSync(join(repo, "remove-me.txt"), "remove me\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "initial"]);

    return repo;
}

async function startServer(worktreesDir: string): Promise<PocketServer> {
    const server = await createPocketServer({
        dbPath: ":memory:",
        worktreesDir,
        worktreeCleanupIntervalMs: 60_000,
    });

    servers.push(server);

    return server;
}

async function json<T>(response: Response): Promise<T> {
    return (await response.json()) as T;
}

describe("Workspace files, git changes, branches and worktrees", () => {
    test("rejects symlink escapes, previews text/image/binary, streams downloads, and ignores heavy dirs", async () => {
        const repo = makeRepo();
        const outside = tempDir("pi-pocket-outside-");
        const outsideFile = join(outside, "secret.txt");
        const worktrees = tempDir("pi-pocket-worktrees-");

        writeFileSync(outsideFile, "TOP SECRET\n");
        symlinkSync(outsideFile, join(repo, "escape-file"));
        symlinkSync(outside, join(repo, "escape-dir"));
        mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
        writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "ignored\n");
        writeFileSync(join(repo, "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
        writeFileSync(join(repo, "binary.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
        const server = await startServer(worktrees);
        const session = server.sessions.create({ title: "Workspace", cwd: repo });

        const treeResponse = await server.app.request(`/api/sessions/${session.id}/files`);

        assert.equal(treeResponse.status, 200);
        const tree = await json<WorkspaceFiles>(treeResponse);

        assert.ok(tree.entries.some((entry) => entry.path === "README.md"));
        assert.equal(
            tree.entries.some((entry) => entry.path.includes("node_modules")),
            false,
        );
        assert.equal(
            tree.entries.some((entry) => entry.path.includes("escape")),
            false,
        );

        for (const escapePath of ["escape-file", "escape-dir/secret.txt", "../outside"]) {
            const response = await server.app.request(
                `/api/sessions/${session.id}/file?path=${encodeURIComponent(escapePath)}`,
            );

            assert.ok([403, 404].includes(response.status), `${escapePath} should be rejected`);
        }

        const textResponse = await server.app.request(
            `/api/sessions/${session.id}/file?path=README.md`,
        );
        const text = await json<WorkspaceFilePreview>(textResponse);

        assert.equal(text.kind, "text");
        assert.equal(text.mime, "text/markdown");
        assert.ok(text.text?.includes("hello world"));

        const imageResponse = await server.app.request(
            `/api/sessions/${session.id}/file?path=image.png`,
        );
        const image = await json<WorkspaceFilePreview>(imageResponse);

        assert.equal(image.kind, "image");
        assert.equal(image.mime, "image/png");

        const binaryResponse = await server.app.request(
            `/api/sessions/${session.id}/file?path=binary.bin`,
        );
        const binary = await json<WorkspaceFilePreview>(binaryResponse);

        assert.equal(binary.kind, "binary");

        const download = await server.app.request(
            `/api/sessions/${session.id}/file?path=README.md&download=1`,
        );

        assert.equal(download.status, 200);
        assert.equal(await download.text(), "hello world\n");
        assert.ok(download.headers.get("content-disposition")?.includes("README.md"));
        assert.equal(download.headers.get("x-content-type-options"), "nosniff");
    });

    test("browses folders, creates folders, and persists favorites", async () => {
        const repo = makeRepo();
        const worktrees = tempDir("pi-pocket-worktrees-");
        const pickerRoot = tempDir("pi-pocket-fs-");
        const child = join(pickerRoot, "projects");

        mkdirSync(child);
        const server = await startServer(worktrees);

        const browseResponse = await server.app.request(
            `/api/fs?path=${encodeURIComponent(pickerRoot)}&hidden=1`,
        );

        assert.equal(browseResponse.status, 200);
        const browse = await json<FsBrowse>(browseResponse);

        assert.equal(browse.path, pickerRoot);
        assert.ok(browse.dirs.some((entry) => entry.path === child));
        assert.equal(browse.parent, dirname(pickerRoot));

        const createdResponse = await server.app.request("/api/fs", {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ path: join(pickerRoot, "created", "nested") }),
        });

        assert.equal(createdResponse.status, 200);
        assert.equal(existsSync(join(pickerRoot, "created", "nested")), true);

        const favoriteResponse = await server.app.request("/api/fs", {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ path: repo, starred: true, label: "Repo" }),
        });
        const favoriteResult = await json<FsPostResult>(favoriteResponse);

        assert.ok(favoriteResult.favorites?.some((entry) => entry.path === repo));
        assert.equal(favoriteResult.favorites?.[0]?.label, "Repo");

        const unstarResponse = await server.app.request("/api/fs", {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ path: repo, starred: false }),
        });
        const unstarResult = await json<FsPostResult>(unstarResponse);

        assert.equal(
            unstarResult.favorites?.some((entry) => entry.path === repo),
            false,
        );
    });

    test("returns changes/diff, reverts tracked, staged, and untracked files, and switches branches", async () => {
        const repo = makeRepo();
        const worktrees = tempDir("pi-pocket-worktrees-");
        const server = await startServer(worktrees);
        const session = server.sessions.create({ title: "Git", cwd: repo });

        writeFileSync(join(repo, "README.md"), "hello changed\n");
        writeFileSync(join(repo, "new-file.txt"), "brand new\n");
        writeFileSync(join(repo, "staged-add.txt"), "staged new\n");
        git(repo, ["add", "staged-add.txt"]);

        const changesResponse = await server.app.request(`/api/sessions/${session.id}/changes`);

        assert.equal(changesResponse.status, 200);
        const changes = await json<WorkspaceChanges>(changesResponse);

        assert.ok(changes.repo);
        assert.ok(
            changes.files.some((file) => file.path === "README.md" && file.status === "modified"),
        );
        assert.ok(
            changes.files.some(
                (file) => file.path === "new-file.txt" && file.status === "untracked",
            ),
        );
        assert.ok(changes.files.some((file) => file.path === "staged-add.txt" && file.staged));

        const diffResponse = await server.app.request(
            `/api/sessions/${session.id}/changes/diff?path=README.md`,
        );

        assert.equal(diffResponse.status, 200);
        const diff = await json<WorkspaceDiff>(diffResponse);

        assert.ok(diff.diff.includes("+hello changed"));

        for (const path of ["README.md", "new-file.txt", "staged-add.txt"]) {
            const revertResponse = await server.app.request(
                `/api/sessions/${session.id}/changes/revert`,
                {
                    method: "POST",
                    headers: WRITE_HEADERS,
                    body: JSON.stringify({ path }),
                },
            );

            assert.equal(revertResponse.status, 200, `revert ${path}`);
        }

        assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "hello world\n");
        assert.equal(existsSync(join(repo, "new-file.txt")), false);
        assert.equal(existsSync(join(repo, "staged-add.txt")), false);

        const after = await json<WorkspaceChanges>(
            await server.app.request(`/api/sessions/${session.id}/changes`),
        );

        assert.equal(after.files.length, 0);

        const branches = await json<WorkspaceBranches>(
            await server.app.request(`/api/sessions/${session.id}/branches`),
        );
        const original = branches.current;

        assert.ok(original);

        const switchResponse = await server.app.request(`/api/sessions/${session.id}/branch`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ name: "feature", create: true }),
        });

        assert.equal(switchResponse.status, 200);
        assert.equal(git(repo, ["symbolic-ref", "--short", "HEAD"]).trim(), "feature");

        const backResponse = await server.app.request(`/api/sessions/${session.id}/branch`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ name: original! }),
        });

        assert.equal(backResponse.status, 200);
        assert.equal(git(repo, ["symbolic-ref", "--short", "HEAD"]).trim(), original);

        const invalidResponse = await server.app.request(`/api/sessions/${session.id}/branch`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ name: "-bad", create: true }),
        });

        assert.equal(invalidResponse.status, 400);
    });

    test("rejects worktree destination collisions without deleting data and requires force for dirty removal", async () => {
        const repo = makeRepo();
        const worktrees = tempDir("pi-pocket-worktrees-");
        const server = await startServer(worktrees);
        const sessionOne = server.sessions.create({ title: "One", cwd: repo });
        const sessionTwo = server.sessions.create({ title: "Two", cwd: repo });
        const preexisting = join(worktrees, "preexisting");

        mkdirSync(preexisting, { recursive: true });
        writeFileSync(join(preexisting, "precious.txt"), "keep me\n");

        const collisionWithDirectory = await server.app.request(
            `/api/sessions/${sessionOne.id}/worktree`,
            {
                method: "POST",
                headers: WRITE_HEADERS,
                body: JSON.stringify({ path: "preexisting", branch: "dir-branch" }),
            },
        );

        assert.equal(collisionWithDirectory.status, 409);
        assert.equal(existsSync(join(preexisting, "precious.txt")), true);

        const first = await json<Worktree>(
            await server.app.request(`/api/sessions/${sessionOne.id}/worktree`, {
                method: "POST",
                headers: WRITE_HEADERS,
                body: JSON.stringify({ branch: "victim-branch" }),
            }),
        );
        const victimFile = join(first.worktreePath, "README.md");

        assert.equal(existsSync(victimFile), true);

        const collisionWithActiveWorktree = await server.app.request(
            `/api/sessions/${sessionTwo.id}/worktree`,
            {
                method: "POST",
                headers: WRITE_HEADERS,
                body: JSON.stringify({
                    path: first.worktreePath,
                    branch: "collision-branch",
                }),
            },
        );

        assert.equal(collisionWithActiveWorktree.status, 409);
        assert.equal(existsSync(victimFile), true);

        writeFileSync(join(first.worktreePath, "dirty.txt"), "local change\n");

        const dirtyRemove = await server.app.request(`/api/sessions/${sessionOne.id}/worktree`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ remove: true, id: first.id }),
        });

        assert.equal(dirtyRemove.status, 409);
        assert.equal(existsSync(join(first.worktreePath, "dirty.txt")), true);

        const activeRows = await json<Worktree[]>(
            await server.app.request(`/api/sessions/${sessionOne.id}/worktrees`),
        );

        assert.equal(activeRows[0]!.removedAt, null);

        const forcedRemove = await server.app.request(`/api/sessions/${sessionOne.id}/worktree`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ remove: true, id: first.id, force: true }),
        });

        assert.equal(forcedRemove.status, 200);
        assert.equal(existsSync(first.worktreePath), false);
    });

    test("creates and removes managed git worktrees and runs durable cleanup", async () => {
        const repo = makeRepo();
        const worktrees = tempDir("pi-pocket-worktrees-");
        const server = await startServer(worktrees);
        const session = server.sessions.create({ title: "Worktree", cwd: repo });

        const createResponse = await server.app.request(`/api/sessions/${session.id}/worktree`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ branch: "wt-feature" }),
        });

        assert.equal(createResponse.status, 201);
        const worktree = await json<Worktree>(createResponse);

        assert.equal(worktree.sessionId, session.id);
        assert.equal(worktree.branch, "wt-feature");
        assert.equal(worktree.removedAt, null);
        assert.equal(existsSync(worktree.worktreePath), true);
        assert.ok(worktree.worktreePath.startsWith(worktrees));
        assert.ok(git(repo, ["worktree", "list", "--porcelain"]).includes(worktree.worktreePath));

        const listResponse = await server.app.request(`/api/sessions/${session.id}/worktrees`);
        const listed = await json<Worktree[]>(listResponse);

        assert.equal(listed.length, 1);
        assert.equal(listed[0]!.id, worktree.id);

        const removeResponse = await server.app.request(`/api/sessions/${session.id}/worktree`, {
            method: "POST",
            headers: WRITE_HEADERS,
            body: JSON.stringify({ remove: true, id: worktree.id, force: true }),
        });

        assert.equal(removeResponse.status, 200);
        assert.equal(existsSync(worktree.worktreePath), false);

        const futureList = await json<Worktree[]>(
            await server.app.request(`/api/sessions/${session.id}/worktrees`),
        );

        assert.equal(futureList[0]!.removedAt !== null, true);

        const cleanupTasks = (await server.tasks.listActive()).filter(
            (task) => task.kind === "workspace.worktree-cleanup",
        );

        assert.equal(cleanupTasks.length, 1);
        assert.equal(await server.worktrees.sweep(), 1);
    });
});
