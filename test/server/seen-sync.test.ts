// When a person last looked at a session is theirs: sent to their own tabs and devices, never to anyone else's, and
// only when it reads the session's last run.
import {
    type App,
    cleanUp,
    fakeTab,
    newSession,
    openApp,
    owner,
    say,
    scriptedModel,
    until,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, test } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../src/server/http/index.ts";
import { MAX_SEEN_ITEMS } from "../../src/server/conversation/seen.ts";

let app: App;
let server: Server;
let base = "";

beforeAll(async () => {
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

type Tab = ReturnType<typeof fakeTab>;

const seen = (tab: Tab) =>
    tab.events.filter((each) => each.event === "seen").map((each) => each.data);

/** Run one turn in a session and wait for its end, which a look is compared with. */
async function run(id: ConversationId): Promise<number> {
    const before = app.endedAt(id);

    await say(app, id, "hello");
    await until(() => (app.endedAt(id) ?? 0) !== (before ?? 0), "the run's end");

    return app.endedAt(id)!;
}

/** A session with one run that ended. */
async function finished(): Promise<{ id: ConversationId; ended: number }> {
    const id = await newSession(app);

    return { id, ended: await run(id) };
}

/** Tabs attached for `use`, and what an earlier test left in them cleared. */
async function withTabs(tabs: Tab[], use: () => Promise<void>): Promise<void> {
    for (const tab of tabs) {
        await app.attach(tab.client);
        tab.events.length = 0;
    }

    try {
        await use();
    } finally {
        for (const tab of tabs) {
            app.detach(tab.client);
        }
    }
}

test("only the first look that reads the last run counts, cut to the server's now", async () => {
    const me = owner(app);
    const { id, ended } = await finished();
    const tab = fakeTab(undefined, me);

    await withTabs([tab], async () => {
        app.seen.add(me, [{ id: Number(id), at: ended - 1 }]);
        assert.deepEqual(seen(tab), [], "a look from before the run ended reads nothing");

        const now = Date.now();

        app.seen.add(me, [{ id: Number(id), at: now + 3_600_000 }]);

        const first = (seen(tab).at(-1) as Record<number, number>)[Number(id)]!;

        assert.ok(first >= now && first <= Date.now(), "the future is cut to the server's now");

        app.seen.add(me, [{ id: Number(id), at: Date.now() }]);
        assert.equal(seen(tab).length, 1, "a later look at the same run says nothing");

        const next = await run(id);

        app.seen.add(me, [{ id: Number(id), at: next }]);
        assert.deepEqual(seen(tab).at(-1), { [Number(id)]: next }, "the next run is read anew");
    });
});
const post = (body: unknown) =>
    fetch(`${base}/api/seen`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${app.config.ownerToken}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });

test("a request that is not a list of looks is refused, and a look that is not whole is left out", async () => {
    const { id, ended } = await finished();
    const tab = fakeTab(undefined, owner(app));

    await withTabs([tab], async () => {
        assert.equal((await post({})).status, 400);
        assert.equal((await post({ items: "no" })).status, 400);
        assert.equal(
            (await post({ items: Array.from({ length: MAX_SEEN_ITEMS + 1 }, () => ({})) })).status,
            400,
            "more than the limit is refused whole",
        );

        const response = await post({
            items: [
                { id: -1, at: ended },
                { id: Number(id), at: 1.5 },
                { id: "x", at: ended },
                null,
                7,
                { id: Number(id), at: ended },
            ],
        });

        assert.equal(response.status, 200);
        assert.deepEqual(seen(tab), [{ [Number(id)]: ended }], "the whole look still counts");
    });
});

test("forgetSession and prune drop stale seen entries for removed or re-run sessions", async () => {
    const me = owner(app);
    const first = await finished();
    const second = await finished();

    app.seen.add(me, [
        { id: Number(first.id), at: first.ended },
        { id: Number(second.id), at: second.ended },
    ]);
    app.seen.forgetSession(Number(first.id));
    await run(second.id);
    app.seen.prune();

    const tab = fakeTab(undefined, me);

    await app.attach(tab.client);

    try {
        const looks = (seen(tab).at(-1) as Record<number, number> | undefined) ?? {};

        assert.equal(looks[Number(first.id)], undefined, "forgotten session look was dropped");
        assert.equal(looks[Number(second.id)], undefined, "stale re-run look was pruned");
    } finally {
        app.detach(tab.client);
    }
});
