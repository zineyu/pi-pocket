import {
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
    type App,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import { defineDoc } from "@earendil-works/pi-durable";

// What the commands' handlers changed: how many times each ran, in its session.
const Runs = defineDoc<{ count: number }>({
    kind: "x.counter.runs",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "current",
    checkpointWhen: () => false,
    initial: () => ({ count: 0 }),
});

const FILE = "counter.ts";
const MODULE = `/** Counts. */
import { defineDoc } from "@earendil-works/pi-durable";
const Runs = defineDoc({
    kind: "x.counter.runs", version: 1, scope: "conversation", history: "latest", fork: "current",
    checkpointWhen: () => false,
    initial: () => ({ count: 0 }),
});
const count = (ctx) => ctx.commit(async (tx) => { (await tx.doc(Runs, ctx.conversationId)).count++; });
export default (_host, web) => {
    web.command("count-here", {
        description: "Count", scope: "conversation",
        handler: async (args, ctx) => {
            if (args === "throw") {
                throw new Error("a secret path");
            }
            await count(ctx);
            if (args === "hold") {
                await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
            }
            return args === "card"
                ? { type: "card", output: "CARD_SENTINEL" }
                : { type: "toast", level: "info", message: "Counted." };
        },
    });
    web.command("count-all", {
        description: "Count for the owner", scope: "global",
        handler: async (_args, ctx) => {
            await count(ctx);
            return { type: "toast", level: "info", message: "Counted." };
        },
    });
};
`;

const model = scriptedModel();
let app: App;

beforeAll(async () => {
    app = await openApp(model);
    writeFileSync(join(app.dataDir, "extensions", FILE), MODULE);
    await app.setExtensionEnabled(owner(app), FILE, true);
});

afterAll(async () => {
    await app.close();
    cleanUp();
});

const commandId = (name: string) => app.webs.commands().find((each) => each.name === name)?.id;
const runs = async (id: Parameters<App["conversation"]>[0]) =>
    (await app.harness.snapshot(Runs, id, context))?.count ?? 0;
const request = (name: string, args = "") => ({
    commandId: commandId(name),
    args,
    requestId: crypto.randomUUID(),
});

test("a retried request runs its handler once, and a restart does not run it again", async () => {
    const id = await newSession(app);
    const once = request("count-here");
    const [first, second] = await Promise.all([
        app.extensionCommands.run(id, owner(app), once),
        app.extensionCommands.run(id, owner(app), once),
    ]);

    assert.deepEqual(second, first);
    assert.equal(await runs(id), 1);

    // A handler that changed something, cut off by a restart, comes back interrupted and is not run again.
    const held = request("count-here", "hold");

    void app.extensionCommands.run(id, owner(app), held).catch(() => {});
    await until(async () => (await runs(id)) === 2, "the held command");
    await app.close();
    app = await openApp(model, app.dataDir);

    const resumed = await app.extensionCommands.run(id, owner(app), held);

    assert.equal(resumed.status, "interrupted");
    assert.equal(await runs(id), 2);
});

test("a run that ended with no result answers that it failed, and runs again", async () => {
    const id = await newSession(app);
    const wait = app.harness.waitForTask;

    // Its task ended with no result, as a failure in Pi Durable leaves it.
    app.harness.waitForTask = (async (...args: Parameters<typeof wait>) => {
        app.harness.waitForTask = wait;
        const done = await wait.apply(app.harness, args);

        return { ...done, state: { ...done.state, outcome: { status: "failed" } } };
    }) as typeof wait;
    assert.equal(
        (await app.extensionCommands.run(id, owner(app), request("count-here"))).status,
        "failed",
    );
    // An answer: the browser sends the same command again as a new request, and it runs.
    await app.extensionCommands.run(id, owner(app), request("count-here"));
    assert.equal(await runs(id), 2);
});
test("a failed reload keeps the commands, and turning the module off takes them away", async () => {
    const before = commandId("count-here");

    // A version that registers, then fails: what it registered never counts.
    writeFileSync(
        join(app.dataDir, "extensions", FILE),
        `export default (_host, web) => {
            web.command("count-here", { description: "Count", scope: "global", handler() {} });
            throw new Error("broken");
        };`,
    );
    await assert.rejects(app.loader.reload(FILE));
    assert.equal(commandId("count-here"), before);

    writeFileSync(join(app.dataDir, "extensions", FILE), MODULE);
    await app.setExtensionEnabled(owner(app), FILE, false);
    // The built-in Design module has a command of its own: what the drop-in had is gone.
    assert.deepEqual(
        app.webs.commands().filter((each) => each.name !== "design-open"),
        [],
    );

    const id = await newSession(app);

    await assert.rejects(
        app.extensionCommands.run(id, owner(app), { ...request("count-here"), commandId: before }),
        { code: "not_found" },
    );
});
