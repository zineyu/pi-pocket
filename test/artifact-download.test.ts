// Local artifact downloads: ZIP conflict avoidance, HTTP API, access control, and browser UI.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { buildArtifactDownload } from "../src/server/artifact-download.ts";
import type { ArtifactType } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import * as h from "./helpers.ts";

let app: h.App;
let server: Server;
let shareRequests = 0;

before(async () => {
    app = await h.openApp(h.scriptedModel());
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const handle = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((req, res) => {
        if (req.url?.includes("/shares")) {
            shareRequests += 1;
        }

        handle(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

after(async () => {
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    h.cleanUp();
});

function unzip(buf: Buffer): Map<string, Buffer> {
    const eocd = buf.length - 22;

    assert.equal(buf.readUInt32LE(eocd), 0x06054b50, "ZIP EOCD");

    const out = new Map<string, Buffer>();
    let off = buf.readUInt32LE(eocd + 16);

    for (let i = 0; i < buf.readUInt16LE(eocd + 10); i += 1) {
        const method = buf.readUInt16LE(off + 10);
        const size = buf.readUInt32LE(off + 20);
        const nameLen = buf.readUInt16LE(off + 28);
        const local = buf.readUInt32LE(off + 42);
        const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf8");
        const data = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const raw = buf.subarray(data, data + size);

        assert.equal(out.has(name), false, `duplicate entry: ${name}`);
        out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
        off += 46 + nameLen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
    }

    return out;
}

function unpack(id: string, type: ArtifactType, content: string, assets: [string, string][]) {
    const entries = unzip(
        buildArtifactDownload(id, {
            meta: { type },
            version: 1,
            content,
            assets: assets.map(([name, text]) => ({ name, bytes: Buffer.from(text) })),
        }).bytes,
    );
    const files = new Set([...entries.keys()].map((name) => name.toLowerCase()));

    for (const name of entries.keys()) {
        const parts = name.split("/");

        for (let i = 1; i < parts.length; i += 1) {
            const dir = parts.slice(0, i).join("/").toLowerCase();

            assert.equal(files.has(dir), false, `path conflict: ${dir} vs ${name}`);
        }
    }

    return entries;
}

test("ZIP main-entry avoids file and directory-prefix conflicts on primary and fallback names", () => {
    const fileClash = unpack("demo", "html", "<p>main</p>", [
        ["index.html", "a"],
        ["demo.html", "b"],
    ]);

    assert.equal(fileClash.get("demo-1.html")!.toString("utf8"), "<p>main</p>");
    assert.equal(fileClash.get("index.html")!.toString("utf8"), "a");

    const dirClash = unpack("demo", "html", "<p>dir</p>", [
        ["index.html/style.css", "s1"],
        ["INDEX.HTML/c.js", "s2"],
        ["demo.html/a.css", "s3"],
        ["demo-1.html/b.css", "s4"],
    ]);

    assert.equal(dirClash.get("demo-2.html")!.toString("utf8"), "<p>dir</p>");
    assert.equal(dirClash.get("index.html/style.css")!.toString("utf8"), "s1");
    assert.equal(dirClash.get("INDEX.HTML/c.js")!.toString("utf8"), "s2");
    assert.equal(dirClash.get("demo.html/a.css")!.toString("utf8"), "s3");
    assert.equal(dirClash.get("demo-1.html/b.css")!.toString("utf8"), "s4");

    const md = unpack("notes", "markdown", "# Main", [["notes.md/x.txt", "x"]]);
    const svg = unpack("chart", "svg", "<svg/>", [["chart.svg/y.txt", "y"]]);

    assert.equal(md.get("notes-1.md")!.toString("utf8"), "# Main");
    assert.equal(md.get("notes.md/x.txt")!.toString("utf8"), "x");
    assert.equal(svg.get("chart-1.svg")!.toString("utf8"), "<svg/>");
    assert.equal(svg.get("chart.svg/y.txt")!.toString("utf8"), "y");
});
