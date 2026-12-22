// Favorite folders are each person's own: read, changed, and sent only to them, with no star lost to another one.
import { type App, cleanUp, openApp, owner, root, scriptedModel } from "../support/helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";

let app: App;

beforeAll(async () => {
    app = await openApp(scriptedModel());
});

afterAll(async () => {
    await app.close();
    cleanUp();
});
test("stars at the same time keep one another", async () => {
    const me = owner(app);
    const before = await app.folderFavorites.list(me);
    const paths = Array.from({ length: 8 }, (_, i) => join(root, `at-once-${i}`));

    await Promise.all(paths.map((path) => app.folderFavorites.set(me, { path, starred: true })));
    assert.deepEqual(new Set(await app.folderFavorites.list(me)), new Set([...before, ...paths]));
});
