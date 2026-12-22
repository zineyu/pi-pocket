// Changes: Pi's edits from its tool calls, and a repository's uncommitted changes with their diffs.
import {
    type App,
    cleanUp,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";

/** The model edits one file and writes another, as asked. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("done")]);
    }

    if (text.endsWith("edit it")) {
        return fauxAssistantMessage(
            [fauxToolCall("edit", { path: "keep.txt", edits: [{ oldText: "b", newText: "c" }] })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("write notes")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "notes/todo.md", content: "- one\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("write outside")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "../outside.txt", content: "x\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("script it")) {
        return fauxAssistantMessage(
            [
                fauxToolCall("codemode", {
                    code: 'await tools.write({ path: "scripted.txt", content: "x\\n" });\nawait tools.write({ path: "../scripted-outside.txt", content: "y\\n" });',
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;
const repo = join(root, "repo");
const gitIn = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });

beforeAll(async () => {
    mkdirSync(repo, { recursive: true });
    gitIn("init", "-q");
    gitIn("config", "user.email", "t@example.com");
    gitIn("config", "user.name", "T");
    writeFileSync(join(repo, "keep.txt"), "a\nb\n");
    writeFileSync(join(repo, "other.txt"), "untouched by Pi\n");
    gitIn("add", "-A");
    gitIn("commit", "-qm", "init");
    app = await openApp(scriptedModel(route));
});

afterAll(async () => {
    await app?.close();
    cleanUp();
});
test("diffs read the same whatever a person's git config says", async () => {
    const id = await newSession(app, repo);

    writeFileSync(join(repo, "fresh.txt"), "new\n");
    writeFileSync(join(repo, "other.txt"), "changed by a person\n");
    gitIn("config", "diff.mnemonicPrefix", "true");
    gitIn("config", "color.diff", "always");

    try {
        const changed = await app.workspace.changeDiff(id, owner(app), "other.txt");
        const added = await app.workspace.changeDiff(id, owner(app), "fresh.txt");

        assert.match(changed, /^diff --git a\/other\.txt b\/other\.txt$/m);
        assert.match(added, /^\+\+\+ b\/fresh\.txt$/m);
        assert.ok(!`${changed}${added}`.includes("\u001b"), "no colors");
    } finally {
        gitIn("config", "--unset", "diff.mnemonicPrefix");
        gitIn("config", "--unset", "color.diff");
        rmSync(join(repo, "fresh.txt"));
        writeFileSync(join(repo, "other.txt"), "untouched by Pi\n");
    }
});

test("files a codemode script wrote are Pi's too, shown at the reply that ran it", async () => {
    const id = await newSession(app, repo);

    await say(app, id, "script it");
    const changes = await app.workspace.changes(id, owner(app));

    assert.equal(changes.files.find((file) => file.path === "scripted.txt")?.byPi, true);
    assert.equal(changes.more, 0);
    const [outside] = changes.piOnly.filter((each) => each.path === "../scripted-outside.txt");

    assert.equal((await app.transcripts.fullEntry(id, outside!.entryId))?.kind, "assistant");
});

/** A repository of its own, with one commit of `files`. */
function repository(name: string, files: Record<string, string>): string {
    const folder = join(root, name);

    for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(folder, path, ".."), { recursive: true });
        writeFileSync(join(folder, path), text);
    }

    const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
            cwd: folder,
        });

    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "init");

    return folder;
}

test("a renamed file's diff is what changed in it, under both its names", async () => {
    const moved = repository("moved", { "café.txt": "one\ntwo\nthree\n" });

    execFileSync("git", ["mv", "café.txt", "thé.txt"], { cwd: moved });
    writeFileSync(join(moved, "thé.txt"), "one\ntwo\nthree\nfour\n");
    const id = await newSession(app, moved);
    const [file] = (await app.workspace.changes(id, owner(app))).files;
    const diff = await app.workspace.changeDiff(id, owner(app), "thé.txt");

    assert.deepEqual([file?.path, file?.kind, file?.added], ["thé.txt", "renamed", 1]);
    assert.match(diff, /^rename from "caf\\303\\251\.txt"$/m);
    assert.match(diff, /^\+four$/m);
    assert.doesNotMatch(diff, /^\+one$/m, "not the whole file as new");
});

test("each look finds Pi's edits since the last one, in a fork too", async () => {
    const folder = repository("looks", { "keep.txt": "a\nb\n" });
    const id = await newSession(app, folder);

    const byPi = async (session: ConversationId) => {
        const changes = await app.workspace.changes(session, owner(app));

        return [
            ...changes.files.filter((file) => file.byPi).map((file) => file.path),
            ...changes.piOnly.map((each) => each.path),
        ];
    };

    await say(app, id, "edit it");
    assert.deepEqual(await byPi(id), ["keep.txt"]);
    await say(app, id, "write notes");
    assert.deepEqual(await byPi(id), ["keep.txt", "notes/todo.md"]);

    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: last.id });

    assert.deepEqual(await byPi(fork), ["keep.txt", "notes/todo.md"]);
    await say(app, fork, "write outside");
    assert.deepEqual(await byPi(fork), ["keep.txt", "notes/todo.md", "../outside.txt"]);
});
