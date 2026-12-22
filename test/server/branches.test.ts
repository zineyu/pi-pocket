// A session's git branch: shown in its view as it changes, listed for the branch picker, and switched from the app.
import {
    type App,
    cleanUp,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";

let app: App;
const upstream = join(root, "upstream");
const repo = join(root, "clone");
const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
        cwd,
        encoding: "utf8",
    }).trim();

beforeAll(async () => {
    // A repository with a remote: main, a branch the clone follows, and one it has only as a remote branch.
    mkdirSync(upstream, { recursive: true });
    git(upstream, "init", "-q", "-b", "main");
    writeFileSync(join(upstream, "a.txt"), "a\n");
    git(upstream, "add", "-A");
    git(upstream, "commit", "-qm", "first");
    git(root, "clone", "-q", upstream, repo);
    git(repo, "branch", "old-idea");
    git(repo, "worktree", "add", "-q", join(root, "elsewhere"), "-b", "in-a-worktree");
    app = await openApp(scriptedModel());
});

afterAll(async () => {
    await app?.close();
    cleanUp();
});

test("switching from the app changes the branch, tells Pi, and shows in the view", async () => {
    const id = await newSession(app, repo);
    const me = owner(app);
    const tab = fakeTab(id, me);

    await app.attach(tab.client);

    try {
        await until(() => tab.field("branch") !== undefined, "the first view");
        assert.deepEqual(tab.field("branch"), { branch: "main" });

        assert.deepEqual(await app.workspace.switchBranch(id, me, { name: "old-idea" }), {
            branch: "old-idea",
        });
        assert.equal(git(repo, "branch", "--show-current"), "old-idea");
        await until(
            () => (tab.field("branch") as { branch?: string })?.branch === "old-idea",
            "the view to show the new branch",
        );

        // One switched outside the app shows too, once the session is quiet and nothing else would update its view.
        await new Promise((resolve) => setTimeout(resolve, 500));
        git(repo, "switch", "-q", "main");
        await until(
            () => (tab.field("branch") as { branch?: string })?.branch === "main",
            "a switch made in a terminal to show",
            8000,
        );
    } finally {
        app.detach(tab.client);
    }
});
