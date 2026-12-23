// The work bar (web/team-bar.js): a lead's workers above its message box, at phone width, in a real Chromium. A worker
// at work shows its step and the minutes left; Stop asks once in the row, and the row then says who stopped it; a
// worker's job stops from its row; the team tool's stop line names the worker; a list from an older server draws.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../../src/server/browser/index.ts";
import { findBrowser } from "../../src/server/browser/discovery.ts";
import type { BrowserPage } from "../../src/server/browser/page.ts";
import { VIEWPORTS } from "../../src/server/browser/viewport.ts";
import { SurfacesDoc } from "../../src/server/surfaces/doc.ts";
import { createHandler } from "../../src/server/http/index.ts";

const real = {
    skip: findBrowser() === undefined,
};

/** A worker asked to HOLD stays at work until it is stopped; a lead asked for a TEAM_CALL makes it; else "Done.". */
const route: FauxResponseStep = (request, options) => {
    const { text, role } = lastText(request as never);
    const call = /TEAM_CALL (\{.*\})/.exec(text);

    if (role === "user" && call !== null) {
        return fauxAssistantMessage([fauxToolCall("team", JSON.parse(call[1]!))], {
            stopReason: "toolUse",
        });
    }

    if (role === "user" && text.includes("HOLD")) {
        return new Promise((resolve) => {
            options?.signal?.addEventListener("abort", () =>
                resolve(fauxAssistantMessage([fauxText("cut")], { stopReason: "aborted" })),
            );
        });
    }

    return fauxAssistantMessage([fauxText("Done.")]);
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (script: string, what: string, timeoutMs = 10_000) =>
    until(async () => (await inPage<boolean>(script)) === true, what, timeoutMs);

const text = (selector: string) =>
    inPage<string | null>(
        `return JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.innerText ?? null)`,
    );

const click = (selector: string) =>
    inPage(`document.querySelector(${JSON.stringify(selector)}).click(); return "null"`);

beforeAll(async () => {
    if (real.skip) {
        return;
    }

    app = await openApp(scriptedModel(route));
    const appHandler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });
    const isolatedHtml = readFileSync(
        join(import.meta.dirname, "../../web/index.html"),
        "utf8",
    ).replace('<script type="module" src="/app.js"></script>', "");

    server = createServer((req, res) => {
        // Test-only isolated shell: real stylesheets + importmap without `/app.js` / live SSE.
        if (req.url === "/__test/team-bar") {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(isolatedHtml);

            return;
        }

        appHandler(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "team-bar-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await see(
        `return JSON.stringify((await import("/core/store.js")).store.state.me != null)`,
        "signed in",
    );
});

afterAll(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});
test(
    "a worker waiting on a card shows Open card in the bar and Open in Needs you",
    real,
    async () => {
        const lead = (await newSession(app)) as ConversationId;

        await say(app, lead, "Lead another team");
        const { session: worker } = await app.linkedSessions.start(
            lead,
            { title: "Release notes", message: "HOLD until card" },
            "card-worker",
        );

        await until(() => app.isBusy(worker), "the card worker at work");

        try {
            // Commit a real waiting surface card on the worker so SSE session broadcasts carry it durably across navigation.
            await app.harness.commit(async (tx) => {
                const now = Date.now();

                (await tx.doc(SurfacesDoc, worker)).items["card-1"] = {
                    v: 1,
                    id: "card-1",
                    title: "Publish 0.33.0",
                    status: "open",
                    who: "owner",
                    by: owner(app).id,
                    taskId: "1",
                    callId: "c1",
                    createdAt: now,
                    updatedAt: now,
                    rev: 1,
                    pv: 1,
                    root: "root",
                    components: { root: { type: "text", text: "Publish 0.33.0?" } },
                    data: {},
                    wait: { taskId: "1", key: "card-1.1", gen: 1 },
                };
            }, context);

            await page.setViewport(VIEWPORTS.mobile);
            await page.navigate(`${base}/s/${lead}`);
            await see(
                `return JSON.stringify(document.querySelector(".team-bar .agents-summary") !== null)`,
                "the Team bar with waiting card",
            );
            await click(".team-bar .agents-summary");
            await see(
                `return JSON.stringify(document.querySelector(".team-row.waiting .team-ask")?.textContent.includes("card: Publish 0.33.0") === true)`,
                "the card in the row",
            );
            assert.equal(await text(".team-row.waiting .team-acts .button"), "Open card");

            // Needs you, in the Priority list: the card's row opens where it waits.
            await click('[aria-label^="Back to sessions"]');
            await see(
                `return JSON.stringify([...document.querySelectorAll('[role="tab"]')].some((tab) => tab.textContent.trim().startsWith("Priority")))`,
                "the session list",
            );
            await inPage(
                `[...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent.trim().startsWith("Priority")).click(); return "null"`,
            );
            await see(
                `return JSON.stringify(document.querySelector('.session-row[data-id="${Number(worker)}"] [data-part="session-card"]')?.textContent.trim() === "Open")`,
                "the card's Open in Needs you",
            );
        } finally {
            await app.harness.commit(async (tx) => {
                const card = (await tx.doc(SurfacesDoc, worker)).items["card-1"];

                if (card !== undefined) {
                    card.status = "closed";
                    delete card.wait;
                }
            }, context);
            await app.commands.abort(worker, owner(app)).catch(() => {});
            await until(() => !app.isBusy(worker), "the card worker stopped");
        }
    },
);

test(
    "one bar holds workers and subagents: one list by state, finished work in one line",
    real,
    async () => {
        const lead = (await newSession(app)) as ConversationId;

        await say(app, lead, "Lead a mixed team");
        await page.setViewport(VIEWPORTS.mobile);
        await page.navigate(`${base}/s/${lead}`);
        await see(
            `return JSON.stringify(document.querySelector(".composer textarea") !== null)`,
            "the lead",
        );
        // What the server sends for a worker at work and the lead's subagents: one at work, one waiting, one done.
        await inPage(`
        const { store } = await import("/core/store.js");
        const now = Date.now();
        const agent = (name, id, extra) => ({ name, conversationId: id, busy: false, waiting: false, askedAt: now - 60000, ...extra });
        store.set({
            teamOpen: ${Number(lead)},
            sessions: [
                ...store.state.sessions.map((session) => session.id === ${Number(lead)} ? { ...session, waiting: true, approval: { id: "ask-1", conversationId: 987658, tool: "bash", subject: "npm publish --tag next", reason: "It publishes.", at: now, count: 1 } } : session),
                { id: 987656, title: "Build it", cwd: "/w", linkedFrom: { id: ${Number(lead)} }, busy: true, waiting: false, runAt: now - 120000, step: { text: "Building the app", at: now - 60000 }, updatedAt: now, createdAt: now },
            ],
            view: { ...store.state.view, subagents: [
                agent("runner", 987657, { busy: true }),
                agent("checker", 987658, { busy: true, waiting: true, approval: { tool: "bash", subject: "npm publish --dry-run" } }),
                agent("quick", 987659, { answeredAt: now - 30000 }),
            ] },
        });
        return "null";
    `);
        await see(
            `return JSON.stringify(document.querySelectorAll(".team-row").length === 3)`,
            "three rows",
        );
        const bar = await inPage<{
            bars: number;
            count: string;
            rows: string[];
            finished: string;
        }>(`
        return JSON.stringify({
            bars: document.querySelectorAll(".dock .agents-bar").length,
            count: document.querySelector(".agents-count").textContent.trim(),
            rows: [...document.querySelectorAll(".team-row")].map((row) => row.querySelector(".team-kind") ? "session:" + row.querySelector(".agent-name").textContent.trim() : "subagent:" + row.querySelector(".agent-name").textContent.trim()),
            finished: document.querySelector(".team-finished-words").textContent.replace(/\\s+/g, " ").trim(),
        });
    `);

        assert.equal(bar.bars, 1, "one bar");
        assert.equal(bar.count, "1 waits for you · 2 work");
        // What waits first; then the newest at work.
        assert.deepEqual(bar.rows, ["subagent:checker", "subagent:runner", "session:Build it"]);
        assert.equal(bar.finished, "Finished: 1 done");
        // Expanding Finished must render FinishedRow cleanly without ReferenceError.
        await click(".team-finished .team-link");
        await see(
            `return JSON.stringify(document.querySelector(".team-fin-row .team-fin-name")?.textContent?.trim() === "quick")`,
            "finished row rendered",
        );
        // A subagent's row shows the call that Allow answers: the session list's, when it is that subagent's.
        assert.equal(await text(".team-row.waiting .team-ask code"), "bash npm publish --tag next");
        assert.deepEqual(
            await inPage<string[]>(
                `return JSON.stringify([...document.querySelectorAll(".team-row.waiting .team-acts .button")].map((button) => button.textContent.trim()))`,
            ),
            ["Deny", "Allow"],
        );

        // With nothing waiting, the folded line names the newest step, not only the newest at work.
        await inPage(`
            const { store } = await import("/core/store.js");
            store.set({
                teamOpen: null,
                sessions: store.state.sessions.map((session) => session.id === ${Number(lead)} ? { ...session, waiting: false, approval: undefined } : session),
                view: { ...store.state.view, subagents: store.state.view.subagents.filter((agent) => agent.name !== "checker") },
            });
            return "null";
        `);
        await see(
            `return JSON.stringify(/Build it: Building the app$/.test(document.querySelector(".team-bar .agents-summary").getAttribute("aria-label")))`,
            "the newest step on the folded line",
        );

        // Overdue step ETA shows "+Xm over", 15 workers cap at 10 rows with a toggle, spend & linkedReportsHeld show.
        await inPage(`
            const { store } = await import("/core/store.js");
            const now = Date.now();
            const many = Array.from({ length: 15 }, (_, i) => ({
                id: 988000 + i,
                title: "Worker " + i,
                cwd: "/w",
                linkedFrom: { id: ${Number(lead)} },
                busy: true,
                waiting: false,
                runAt: now - 120000,
                spend: 0.25,
                ...(i === 0 ? { step: { text: "Overdue step", at: now - 60000, eta: now - 5 * 60000 } } : {}),
                updatedAt: now - i,
                createdAt: now - i,
            }));
            store.set({
                teamOpen: ${Number(lead)},
                sessions: [...store.state.sessions.filter((s) => s.linkedFrom?.id !== ${Number(lead)}), ...many],
                view: { ...store.state.view, subagents: [], subagentsHeld: null, linkedReportsHeld: "session reached its $5.00 spend limit" },
            });
            return "null";
        `);
        await see(
            `return JSON.stringify(document.querySelectorAll(".team-row").length === 10)`,
            "capped at 10 active rows",
        );
        const capInfo = await inPage<{
            eta: string | null;
            spend: string | null;
            held: string | null;
            toggle: string | null;
        }>(`
            return JSON.stringify({
                eta: document.querySelector(".team-row .team-eta")?.textContent ?? null,
                spend: document.querySelector(".team-spend")?.textContent ?? null,
                held: document.querySelector(".agents-held")?.textContent ?? null,
                toggle: document.querySelector(".team-fin-more .team-link")?.textContent ?? null,
            });
        `);

        assert.equal(capInfo.eta, "+5m over");
        assert.equal(capInfo.spend, "$3.75");
        assert.match(capInfo.held ?? "", /Reports wait: session reached its \$5\.00 spend limit/);
        assert.equal(capInfo.toggle, "Show all 15 rows");
    },
);
