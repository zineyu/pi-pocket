// What an artifact's page saves for the person using it (#89): one JSON value per artifact, person, and session, over
// HTTP as the viewer's bridge asks for it; a schema label, limits, forks, and who may read and save.
import {
    type App,
    cleanUp,
    context,
    openApp,
    owner,
    say,
    scriptedModel,
    work,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, test } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";
import createArtifacts from "../../src/server/extensions/artifacts.ts";
import type { PocketHost } from "../../src/server/extension-host/host.ts";

let app: App;
let server: Server;
let port = 0;
let calls = 0;

beforeAll(async () => {
    app = await openApp(scriptedModel());

    const { createHandler } = await import("../../src/server/http/index.ts");

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
});

afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

/** A session with the artifact `calc` in it. */
async function sessionWithArtifact(): Promise<ConversationId> {
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id } = await app.commands.createSession(owner(app), { cwd: work });
    const tool = createArtifacts({} as PocketHost).tools![0]!;

    await tool.execute(
        { id: "calc", title: "Calculator", content: "<h1>calc</h1>" } as never,
        {
            conversationId: id,
            taskId: 7000 + (calls += 1),
            callId: "publish",
            agent: async () => ({ cwd: work }),
            snapshot: app.harness.snapshot.bind(app.harness),
            commit: app.harness.commit.bind(app.harness),
        } as never,
        context,
    );

    return id;
}

/** Read (no body) or save (a body) as the person with `token`: the status and the JSON. */
async function call(token: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
}

test("limits: size, schema, saves in a row, and only the session's own artifacts", async () => {
    const id = await sessionWithArtifact();
    const me = app.config.ownerToken;
    const path = `c/${id}/artifact-state/calc`;

    assert.equal((await call(me, path, { state: "x".repeat(17 * 1024) })).status, 413);
    assert.equal((await call(me, path, { state: 1, schema: "no spaces" })).status, 400);
    assert.equal((await call(me, `c/${id}/artifact-state/nope`, { state: 1 })).status, 404);
    assert.equal((await call(me, `c/${id}/artifact-state/__proto__`)).status, 404);

    const statuses: number[] = [];

    for (let index = 0; index < 22; index++) {
        statuses.push((await call(me, path, { state: index })).status);
    }

    assert.equal(statuses.filter((status) => status === 200).length, 20);
    assert.equal(statuses.at(-1), 429, "past 20 saves in 10 seconds");
});
test("a fork starts with no saved state, and the original keeps its own", async () => {
    const id = await sessionWithArtifact();
    const me = app.config.ownerToken;

    await call(me, `c/${id}/artifact-state/calc`, { state: { kept: 1 } });

    await say(app, id, "hello");
    const last = (await app.transcripts.allEntries(id, false)).at(-1)!;
    const fork = await app.commands.fork(id, owner(app), { entryId: last.id });

    assert.equal((await call(me, `c/${fork.id}/artifact-state/calc`)).json.state, null);
    assert.deepEqual((await call(me, `c/${id}/artifact-state/calc`)).json.state, { kept: 1 });
});
