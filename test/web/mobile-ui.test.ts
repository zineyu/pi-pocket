import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../support/helpers.ts";
import { clickNavigation } from "../support/navigation-click.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../../src/server/browser/index.ts";
import { findBrowser } from "../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../src/server/browser/viewport.ts";
import { createHandler } from "../../src/server/http/index.ts";
import { issueUpload } from "../../src/server/artifacts/upload-references.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined,
} as const;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;

/** Run a script in the page and read back the JSON it returns. */
async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

type Where = {
    path: string;
    layers: number;
    sheet: string | null;
    section: string | null;
    files: boolean;
    file: string | null;
};

/** Where the app is: its address, how many layers its history entry stands for, and what is open (a menu's section too). */
const where = () =>
    inPage<Where>(`
        const { store } = await import("/core/store.js");

        return JSON.stringify({
            path: location.pathname,
            layers: history.state?.pocket?.layers ?? 0,
            sheet: store.state.sheet?.type ?? null,
            section: store.state.sheet?.section ?? null,
            files: document.querySelector(".files-tile:not(.leaving)") !== null,
            file: document.querySelector(".ft-view:not(.leaving) .ft-view-name")?.textContent ?? null,
        });
    `);

/** Wait until the app is where `expected` says, in the fields it names. */
async function reach(expected: Partial<Where>, what: string): Promise<void> {
    let last: Where | undefined;

    try {
        await until(async () => {
            last = await where();

            return Object.entries(expected).every(
                ([key, value]) => last![key as keyof Where] === value,
            );
        }, what);
    } catch {
        assert.fail(`${what}: the app is at ${JSON.stringify(last)}`);
    }
}

/** Back, as a phone's back gesture or button does it. */
const back = () => page.evaluate(`history.back()`);

const tap = async (selector: string) => {
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(selector)}) !== null)`,
            )) === true,
        selector,
    );
    await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};

const row = (id: ConversationId) => `.home-list .session-row[data-id="${id}"] .session`;

/** Open the Files tile from the menu's tiles, where the top bar keeps it while it is closed. */
async function openFiles(): Promise<void> {
    await tap('.topbar [aria-label="Menu"]');
    await reach({ sheet: "menu" }, "the menu");
    await tap('.place[data-place="files"]');
}

/** The session list, freshly loaded at phone size with no panel open: each test starts from here. */
async function fresh(): Promise<void> {
    await page.setViewport(VIEWPORTS.mobile);
    await page.evaluate(`
        for (const key of Object.keys(sessionStorage)) {
            if (/^pocket\.(files|browser)/.test(key)) {
                sessionStorage.removeItem(key);
            }
        }
    `);
    await page.evaluate(`(await import("/core/store.js")).closeSheet()`);
    await until(async () => (await where()).layers === 0, "the layers closed", 10_000);
    await page.navigate(`${base}/`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
}

/** Go to a session from inside the app, as a peek tile or a subagent's link does. */
const goTo = (id: ConversationId) =>
    page.evaluate(`(await import("/core/store.js")).navigate(${Number(id)})`);

beforeAll(async () => {
    if (chromium === undefined) {
        return;
    }

    writeFileSync(join(work, "README.md"), "# Hello\n\nA file to read.\n");
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "mobile-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    first = await newSession(app);
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.mobile);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            (await inPage<boolean>(
                `return JSON.stringify(document.querySelector(${JSON.stringify(row(first))}) !== null)`,
            )) === true,
        "the session list",
        20_000,
    );
});

afterAll(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("the served SVG icon decodes as an image", real, async () => {
    const [width, height] = await inPage<[number, number]>(`
        const image = new Image();

        image.src = "/icon.svg";
        await image.decode();

        return JSON.stringify([image.naturalWidth, image.naturalHeight]);
    `);

    assert.ok(width > 0 && height > 0, "the icon has image dimensions");
});

test("a sheet enters once per opening, not on a new level or Back", real, async () => {
    // Read the CSS names even if a slow browser has already finished the animations.
    const entrance = () =>
        inPage<string[]>(`
            const sheet = document.querySelector('.sheet-host .sheet');
            const scrim = sheet.closest('.overlay');

            return JSON.stringify([getComputedStyle(scrim).animationName, getComputedStyle(sheet).animationName]);
        `);

    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await tap('.topbar [aria-label="Menu"]');
    await reach({ sheet: "menu", layers: 1 }, "the menu");
    const initial = await entrance();

    assert.ok(initial.every((name) => name !== "none"));
    await clickNavigation(page, { row: "Appearance" });
    await reach({ sheet: "appearance", layers: 2 }, "Appearance over the menu");
    assert.deepEqual(await entrance(), ["none", "none"]);
    await back();
    await reach({ sheet: "menu", layers: 1 }, "back to the menu");
    assert.deepEqual(await entrance(), ["none", "none"]);
    assert.equal(
        await page.evaluate("return document.activeElement.textContent.trim()"),
        "Appearance",
    );

    await page.evaluate(`
        const { closeSheet, openSheet } = await import('/core/store.js');

        closeSheet();
        openSheet({ type: 'menu' });
    `);
    assert.deepEqual(await entrance(), initial);
    await back();
    await reach({ sheet: null, layers: 0, path: `/s/${first}` }, "back to the conversation");
});

test(
    "Pocket Models fits a phone and pairs the cards under Assistant on desktop",
    real,
    async () => {
        await fresh();
        await page.setViewport({ ...VIEWPORTS.mobile, width: 320 });
        await page.evaluate(`(await import("/core/store.js")).openSheet({ type: "models" })`);
        assert.ok(await page.waitFor({ selector: ".models-go" }));

        const layout = () =>
            inPage<{ rows: number[]; fits: boolean; full: boolean }>(`
                await document.fonts.ready;
                const body = document.querySelector(".models-sheet .sheet-body");
                const hero = body.querySelector(".models-hero");
                const cards = [...body.querySelectorAll(".models-card")];
                const fields = [body, ...body.querySelectorAll("dd")];

                return JSON.stringify({
                    rows: cards.map(card => card.offsetTop),
                    fits: fields.every(el => el.scrollWidth <= el.clientWidth),
                    full: hero.offsetWidth === body.querySelector(".models-cards").offsetWidth,
                });
            `);
        const phone = await layout();

        assert.ok(phone.fits && phone.full);
        assert.equal(new Set(phone.rows).size, 4);
        await page.setViewport(VIEWPORTS.desktop);
        const desktop = await layout();

        assert.ok(desktop.fits && desktop.full);
        const [hush, voice, pulse, guard] = desktop.rows;

        assert.equal(hush, voice);
        assert.equal(pulse, guard);
        assert.ok(hush! < pulse!);
        await page.evaluate(`(await import("/core/store.js")).closeSheet()`);
        await page.setViewport(VIEWPORTS.mobile);
    },
);

test("back closes the open file, then the Files tile, then leaves the session", real, async () => {
    await fresh();
    await tap(row(first));
    await reach({ path: `/s/${first}` }, "the session");
    await openFiles();
    await reach({ files: true, layers: 1 }, "the Files tile");
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file, over the tree");

    await back();
    await reach({ files: true, file: null, layers: 1 }, "back to the tree");
    await back();
    await reach({ files: false, layers: 0, path: `/s/${first}` }, "back to the conversation");
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("Alt+E sends typing to Go to file and returns to the selected draft", real, async () => {
    const id = await newSession(app);
    const draft = "Compare these steps";

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the session");
    await page.setViewport(VIEWPORTS.desktop);
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    await page.type({ selector: ".composer textarea" }, draft);
    await page.evaluate(`document.activeElement.setSelectionRange(8, 13)`);
    await page.press("Alt+E");
    await reach({ files: true, layers: 0 }, "the Files dock");
    await page.type(undefined, "read", { append: true });
    assert.equal(await page.evaluate(`return document.activeElement.value`), "read");
    assert.ok(await page.waitFor({ selector: '.ft-row.match[title="README.md"]' }));
    await page.press("Alt+E");
    await reach({ files: false }, "back to the draft");
    const restored = await inPage(`
        const box = document.activeElement;

        return JSON.stringify([box.value, box.selectionStart, box.selectionEnd]);
    `);

    assert.deepEqual(restored, [draft, 8, 13]);
});

test("Mention returns from the file and tree to the visible draft", real, async () => {
    const id = await newSession(app);

    await fresh();
    await tap(row(id));
    await reach({ path: `/s/${id}` }, "the session");
    assert.ok(await page.waitFor({ selector: ".composer textarea" }));
    await page.type({ selector: ".composer textarea" }, "Read the opening of ");
    await openFiles();
    await tap('.ft-row[data-path$="/README.md"]');
    await reach({ file: "README.md", layers: 2 }, "the file over the tree");
    await tap('.file-tools [title="Mention it in the message box"]');
    await reach({ path: `/s/${id}`, files: false, layers: 0 }, "back to the conversation");
    await until(
        () =>
            inPage<boolean>(`
                const box = document.querySelector(".composer textarea");
                const r = box.getBoundingClientRect();

                return JSON.stringify(document.activeElement === box &&
                    document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === box &&
                    box.value === "Read the opening of @README.md " &&
                    box.selectionStart === box.value.length && box.selectionEnd === box.value.length);
            `),
        "one mention in the visible message box, with the caret after it",
    );
    await back();
    await reach({ path: "/" }, "back to the list");
});

test("Assistant opens with the focused setup action in view on a short phone", real, async () => {
    await fresh();

    try {
        await page.setViewport({ ...VIEWPORTS.mobile, width: 568, height: 320 });
        await tap('[data-assistant-trigger="rail"]');
        assert.ok(await page.waitFor({ selector: ".assistant-overlay.is-open" }));
        const visible = await inPage<boolean>(`
            const action = document.querySelector(".assistant-notice button");
            const rect = action.getBoundingClientRect();
            const x = rect.left + rect.width / 2;

            return JSON.stringify(document.activeElement === action &&
                action.contains(document.elementFromPoint(x, rect.top + 2)) &&
                action.contains(document.elementFromPoint(x, rect.bottom - 2)));
        `);

        assert.ok(visible, "the setup action has focus and is visible from top to bottom");
    } finally {
        await page.evaluate(`(await import("/pip/assistant-mode.js")).closeAssistant()`);
        await fresh();
    }
});
test("the sanitizer still takes out what is unsafe, every time", real, async () => {
    await fresh();
    await goTo(first);
    await until(
        () =>
            inPage<boolean>(
                `return JSON.stringify((await import("/core/store.js")).store.state.view.conversation?.id === ${Number(first)})`,
            ),
        "the session's view",
    );

    const unsafe = [
        "<script>window.hit = 1</script>",
        '<img src="x" onerror="window.hit = 2">',
        '<a href=" JaVaScRiPt:window.hit = 3">a</a>',
        '<div data-part="approval" class="sheet" style="position:fixed" id="app">b</div>',
        "![shot](file:///tmp/shot.png)",
    ].join("\n\n");
    const drawn = await inPage<{ first: string; second: string }>(`
        const { h, render } = await import("preact");
        const { Markdown } = await import("/core/ui.js");
        const draw = () => {
            const box = document.createElement("div");

            render(h(Markdown, { text: ${JSON.stringify(unsafe)}, cache: false }), box);

            return box.innerHTML;
        };
        return JSON.stringify({ first: draw(), second: draw() });
    `);

    assert.equal(drawn.second, drawn.first, "the same result each time");

    for (const gone of ["<script", "onerror", "JaVaScRiPt", "data-part=", "position:fixed"]) {
        assert.ok(!drawn.first.includes(gone), `${gone} is taken out`);
    }

    assert.match(drawn.first, /<img[^>]+src="\/api\/c\/\d+\/file\?path=%2Ftmp%2Fshot\.png"/);
    assert.equal(await inPage<unknown>(`return JSON.stringify(window.hit ?? null)`), null);
});

test("a sent HEIC photo shows the JPEG the model got", real, async () => {
    const id = await newSession(app);

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-vision" },
    });
    const photo = readFileSync(new URL("../fixtures/photo.heic", import.meta.url));
    const path = join(app.workspace.uploadDirectory(id), "photo.heic");
    const file = { path, name: "photo.heic", mime: "image/heic", size: photo.length };

    writeFileSync(path, photo);
    await issueUpload(app, id, file);
    await say(app, id, "look at this", [file]);

    await fresh();
    await goTo(id);
    await until(
        async () =>
            (await inPage<string>(
                `return JSON.stringify(document.querySelector(".thumbs .thumb img")?.alt ?? "")`,
            )) === "photo.heic",
        "the HEIC photo's thumbnail",
    );
    const thumbnail = await inPage<{ path: string; width: number }>(`
        const image = document.querySelector(".thumbs .thumb img");

        await image.decode();

        return JSON.stringify({ path: new URL(image.src).pathname, width: image.naturalWidth });
    `);

    assert.match(thumbnail.path, /\/image\/\d+\/0$/, "the image stored in the message");
    assert.ok(thumbnail.width > 0);
});
