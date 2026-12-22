// A file of a session's folder as a download: for whom the file viewer lets read it, never past a link or the folder.
import { type App, cleanUp, newSession, openApp, scriptedModel, work } from "../support/helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";

let app: App;
let server: Server;
let port = 0;
let id: ConversationId;
/** Windows allows no quote or line break in a file name. */
const odd = process.platform === "win32" ? undefined : 'exports/odd "name"\n.png';

beforeAll(async () => {
    app = await openApp(scriptedModel());

    const { createHandler } = await import("../../src/server/http/index.ts");

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    id = await newSession(app);
    mkdirSync(join(work, "exports"), { recursive: true });
    writeFileSync(join(work, "exports", "deck-v2.pptx"), Buffer.from([0x50, 0x4b, 3, 4, 0, 255]));

    if (odd !== undefined) {
        writeFileSync(join(work, odd), "png");
    }
});

afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

function download(path: string, token = app.config.ownerToken) {
    return fetch(`http://127.0.0.1:${port}/api/c/${id}/download?path=${encodeURIComponent(path)}`, {
        headers: { authorization: `Bearer ${token}` },
    });
}

test("a session file downloads as it is, as an attachment that no browser runs", async () => {
    const response = await download("exports/deck-v2.pptx");

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "application/octet-stream");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(
        response.headers.get("content-disposition")!,
        /^attachment; filename="deck-v2.pptx"/,
    );
    assert.deepEqual(
        Buffer.from(await response.arrayBuffer()),
        Buffer.from([0x50, 0x4b, 3, 4, 0, 255]),
    );

    // No quote or line break of a name gets into the header.
    if (odd !== undefined) {
        const answer = await download(odd);

        assert.equal(answer.status, 200);
        assert.doesNotMatch(answer.headers.get("content-disposition")!, /\n|"name"/);
    }
});
