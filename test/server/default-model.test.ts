// The model and thinking level new sessions start with: the owner's choice, ahead of the last one picked.
import { type App, cleanUp, openApp, owner, work } from "../support/helpers.ts";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";

const faux = fauxProvider({
    models: [{ id: "plain" }, { id: "thinker", reasoning: true }, { id: "other", reasoning: true }],
});

let app: App;

beforeAll(async () => {
    app = await openApp(faux);
});

afterAll(async () => {
    await app?.close();
    cleanUp();
});

/** What a new session of the owner's starts with. */
async function startsWith(): Promise<{ model?: string; thinkingLevel?: string }> {
    const { id } = await app.commands.createSession(owner(app), { cwd: work });
    const agent = await app.agentState(id);

    return { model: agent?.model?.modelId, thinkingLevel: agent?.thinkingLevel };
}

test("new sessions start with the owner's default, whatever was picked since", async () => {
    await app.setDefaultModel(owner(app), {
        provider: "faux",
        modelId: "thinker",
        thinkingLevel: "high",
    });
    assert.deepEqual(await startsWith(), { model: "thinker", thinkingLevel: "high" });
    assert.deepEqual((await app.hello(owner(app))).server.defaultModel, {
        provider: "faux",
        modelId: "thinker",
        thinkingLevel: "high",
    });

    // Picking another model in a session is that session's: the next one still starts with the default.
    const { id } = await app.commands.createSession(owner(app), { cwd: work });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "other" },
        thinkingLevel: "low",
    });
    assert.deepEqual(await startsWith(), { model: "thinker", thinkingLevel: "high" });

    // Cleared, new sessions follow the last model picked again.
    await app.setDefaultModel(owner(app), null);
    assert.equal((await app.hello(owner(app))).server.defaultModel, null);
    assert.deepEqual(await startsWith(), { model: "other", thinkingLevel: "low" });
});
test("a default that is not signed in stays the default: no other model is put in its place", async () => {
    // A model Pi knows, of a provider nobody signed in to here.
    const away = app.models.getModels("anthropic")[0]!;

    app.config.lastModel = { provider: "faux", modelId: "other", thinkingLevel: "low" };
    app.config.defaultModel = { provider: away.provider, modelId: away.id, thinkingLevel: "off" };
    assert.equal(
        (await startsWith()).model,
        away.id,
        "the owner's default, not the last one picked",
    );
    app.config.defaultModel = undefined;
});

test("with no model anyone chose, a new session starts with none, never the first there is", async () => {
    app.config.defaultModel = undefined;
    app.config.lastModel = undefined;
    assert.equal((await startsWith()).model, undefined);
    // The last one picked, once there is one.
    app.config.lastModel = { provider: "faux", modelId: "other", thinkingLevel: "low" };
    assert.deepEqual(await startsWith(), { model: "other", thinkingLevel: "low" });
});

test("a thinking level belongs to its model: a switch takes the level chosen for it, in Pi's map (#283)", async () => {
    const file = join(process.env.PI_CODING_AGENT_DIR!, "settings.json");
    const { id } = await app.commands.createSession(owner(app), { cwd: work });
    const pick = (modelId: string, thinkingLevel?: string) =>
        app.commands.configure(id, owner(app), {
            model: { provider: "faux", modelId },
            ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        });

    // A switch with no level takes the TUI's level for that model, and Pocket never writes the map.
    const map = JSON.stringify({ modelThinkingLevels: { "faux/thinker": "high" } });

    writeFileSync(file, map);
    await pick("other", "low");
    await pick("thinker");
    assert.equal((await app.agentState(id))?.thinkingLevel, "high");
    await pick("thinker", "medium");
    assert.equal(readFileSync(file, "utf8"), map);

    // A new session on the last model picked takes the level set for it in the TUI since.
    app.config.lastModel = { provider: "faux", modelId: "other", thinkingLevel: "low" };
    writeFileSync(file, JSON.stringify({ modelThinkingLevels: { "faux/other": "medium" } }));
    assert.deepEqual(await startsWith(), { model: "other", thinkingLevel: "medium" });
});
