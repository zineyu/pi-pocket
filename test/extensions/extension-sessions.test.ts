// Ordinary sessions an extension starts (`extension-sessions.ts`): a top-level session, like New session, made once
// for a key, with the checks of the person Pi works for applied before anything is made.
import {
    type App,
    cleanUp,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";

let app: App;

beforeAll(async () => {
    const model = scriptedModel();

    // Before the app copies the provider: a change after that never reaches the model it starts sessions on.
    Object.assign(
        model.models.find((each) => each.id === "faux-2")!,
        { reasoning: true },
    );
    app = await openApp(model);
});
afterAll(async () => {
    await app?.close();
    cleanUp();
});

/** A session with someone Pi works for: the start acts as them. */
async function source() {
    const id = await newSession(app);

    await say(app, id, "hello");

    return id;
}

/** The messages in `id` that have `words`, without the scripted model's echo of them. */
const told = async (id: ConversationId, words: string) =>
    (await modelTexts(app, id)).filter((text) => text.includes(words) && !text.includes("echo: "));

const row = (id: ConversationId) => app.sessions().find((session) => session.id === Number(id));

test("start makes a top-level session in the given folder, with the given title, model, and thinking", async () => {
    const id = await source();
    const cwd = join(root, "ordinary-folder");

    mkdirSync(cwd);
    // A list for subagents without faux-2: it does not apply here.
    await app.allowSubagentModel(owner(app), "faux/faux-1", true);
    const { session } = await app.extensionSessions.start(
        id,
        { title: "Project", cwd, model: "faux/faux-2", thinking: "high" },
        "placed",
    );
    const listed = row(session);
    const agent = await app.agentState(session);

    assert.equal(app.cwdOf(session), cwd);
    assert.equal(agent?.cwd, cwd);
    assert.equal(agent?.model?.modelId, "faux-2");
    assert.equal(agent?.thinkingLevel, "high");
    assert.equal(listed?.title, "Project");
    assert.equal(listed?.linkedFrom, undefined);
    assert.equal(app.sessionMeta(session)?.linkedFrom, undefined);
    assert.equal(app.cwdOf(id), work);
    await app.setSubagentModels(owner(app), []);

    // No model named: lowered to a level that the default model (faux-1, no reasoning) has.
    const plain = await app.extensionSessions.start(id, { thinking: "xhigh" }, "plain");

    assert.equal((await app.agentState(plain.session))?.thinkingLevel, "off");
});

test("a message is sent as an ordinary input from the person", async () => {
    const id = await source();
    const { session } = await app.extensionSessions.start(
        id,
        { title: "Noted", message: "look here" },
        "noted",
    );

    await until(async () => (await told(session, "look here")).length > 0, "the message");
    const own = await told(session, "look here");

    assert.equal(own.length, 1);
    assert.equal(own[0]?.includes("[via "), false);
    assert.equal(own[0]?.includes("<linked-session-message>"), false);
});
test("an unknown model, a missing folder, or a first message submit refuses leaves no session", async () => {
    const id = await source();
    const count = app.sessions().length;
    const file = join(root, "ordinary-file");

    writeFileSync(file, "file");

    for (const request of [
        { model: "faux/missing" },
        { model: "no-such" },
        { cwd: join(root, "missing-ordinary") },
        { cwd: file },
        { message: "  " },
    ]) {
        await assert.rejects(
            app.extensionSessions.start(id, request, crypto.randomUUID()),
            /not available|isn't there|not a folder|provider\/modelId|empty/,
        );
        assert.equal(app.sessions().length, count);
    }

    const last = app.config.lastModel;

    // No model a new session gets: `Commands.submit` would refuse the message after the session is made.
    app.config.lastModel = undefined;
    await assert.rejects(
        app.extensionSessions.start(id, { message: "hi" }, "none"),
        /Pick a model/,
    );
    app.config.lastModel = last;
    assert.equal(app.sessions().length, count);
});
test("a key also given to linkedSessions.start starts its own ordinary session", async () => {
    const id = await source();
    const linked = await app.linkedSessions.start(id, { message: "a task" }, "shared");
    const { session } = await app.extensionSessions.start(id, { title: "Own" }, "shared");

    assert.notEqual(session, linked.session);
    assert.equal(app.sessionMeta(session)?.linkedFrom, undefined);
});
