// The artifacts overview: every artifact in every session a person can see, with its current version.
import {
    type App,
    cleanUp,
    context,
    openApp,
    owner,
    scriptedModel,
    work,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, test } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";
import createArtifacts from "../../src/server/extensions/artifacts.ts";
import type { PocketHost } from "../../src/server/extension-host/host.ts";
import { createHandler } from "../../src/server/http/index.ts";

let app: App;
let server: Server;
let calls = 0;
const tools = createArtifacts({} as PocketHost).tools!;

async function publish(session: ConversationId, args: Record<string, unknown>) {
    // A version's time is the real one: wait, so that each has a time of its own and "newest first" has one answer.
    await new Promise((resolve) => setTimeout(resolve, 5));

    return tools[0]!.execute(
        args as never,
        {
            conversationId: session,
            taskId: 4321,
            callId: String(++calls),
            agent: async () => ({ cwd: work }),
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: app.harness.commit.bind(app.harness),
        } as never,
        context,
    );
}

beforeAll(async () => {
    app = await openApp(scriptedModel());
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("each artifact is one entry, with the number of its latest version and how many versions it has", async () => {
    const { id: first } = await app.commands.createSession(owner(app), { cwd: work });
    const { id: second } = await app.commands.createSession(owner(app), { cwd: work });

    await publish(first, { id: "chart", title: "Chart", content: "<p>1</p>" });
    await publish(first, { id: "chart", title: "Chart", content: "<p>2</p>" });
    await publish(first, { id: "chart", title: "Chart", content: "<p>3</p>" });
    await publish(second, { id: "notes", title: "Notes", type: "markdown", content: "# Hi" });

    const list = await app.artifactOverview(owner(app));
    const chart = list.find((entry) => entry.id === "chart" && entry.session === Number(first));
    const notes = list.find((entry) => entry.id === "notes" && entry.session === Number(second));

    assert.equal(chart?.current, 3);
    assert.equal(chart?.versions, 3);
    assert.equal(notes?.current, 1);
    assert.equal(notes?.type, "markdown");
    assert.equal(list.filter((entry) => entry.id === "chart").length, 1);
    // Newest first: notes was published last.
    assert.ok(list.indexOf(notes!) < list.indexOf(chart!));
});
test("a session whose artifacts cannot be read does not hide the others", async () => {
    const { id: good } = await app.commands.createSession(owner(app), { cwd: work });
    const { id: bad } = await app.commands.createSession(owner(app), { cwd: work });

    await publish(good, { id: "fine", title: "Fine", content: "<p>f</p>" });
    await publish(bad, { id: "doomed", title: "Doomed", content: "<p>d</p>" });

    const snapshot = app.harness.snapshot.bind(app.harness) as (...args: unknown[]) => unknown;
    const log = console.error;

    // The failing read is on purpose: the test keeps its message out of the output.
    console.error = () => {};

    app.harness.snapshot = (async (doc: unknown, id: ConversationId, ...rest: unknown[]) => {
        if (id === bad) {
            throw new Error("unreadable");
        }

        return snapshot(doc, id, ...rest);
    }) as never;

    try {
        const ids = (await app.artifactOverview(owner(app))).map((entry) => entry.id);

        assert.ok(ids.includes("fine"));
        assert.ok(!ids.includes("doomed"));
    } finally {
        app.harness.snapshot = snapshot as never;
        console.error = log;
    }
});
