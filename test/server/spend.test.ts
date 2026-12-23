import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    newSession,
    openApp,
    owner,
    recordCost,
    scriptedModel,
    until,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { afterAll, beforeAll, test } from "vitest";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
    type ConversationId,
    createSession,
    LiveDoc,
    MemoryStorage,
    UsageDoc,
    type UsageState,
} from "@earendil-works/pi-durable";
import { SpendDoc } from "../../src/server/docs.ts";
import { usageCost } from "../../src/server/conversation/projection.ts";
import { Spend } from "../../src/server/models/spend.ts";

/** Usage worth `dollars`, split between a model and a tool. */
const costing = (dollars: number) =>
    ({
        models: { "faux/faux-1": { cost: { total: dollars - 0.25 } } },
        tools: { codemode: { cost: { total: 0.25 } } },
    }) as unknown as UsageState;

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("done")]);
    }

    if (text.endsWith("work slowly")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 5" })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);

let app: App;

beforeAll(async () => {
    app = await openApp(model);
});

afterAll(async () => {
    await app?.close();
    cleanUp();
});

async function say(id: ConversationId, text: string): Promise<void> {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

test("a conversation's spend is everything its models and tools cost", () => {
    assert.equal(usageCost(costing(1.5)), 1.5);
    assert.equal(usageCost(undefined), 0);
});

test("a session's spend is counted once, also when the server stopped before storing it", async () => {
    const id = await newSession(app);

    await say(id, "do something");
    await recordCost(app, id, 1.5);
    await until(() => app.spend.sessionSpent(id) === 1.5, "the spend to be counted");
    await recordCost(app, id, 0.5);
    await until(() => app.spend.sessionSpent(id) === 2, "the new spend to be added");

    await recordCost(app, id, 1);
    await app.close();
    app = await openApp(model);
    assert.equal(app.spend.sessionSpent(id), 3, "counted on the next start, once");
});

test("startup recovery stops a busy run after uncounted usage crosses its session limit", async () => {
    const harness = createSession(new MemoryStorage());
    const aborted: ConversationId[] = [];
    let id: ConversationId;
    const spend = new Spend({
        harness,
        config: { owner: { id: "owner", name: "Owner" } },
        attribution: { requesterOf: () => "owner" },
        rootOf: (id: ConversationId) => id,
        sessionMeta: () => ({ budget: 0.1 }),
        busyConversations: () => [id],
        notice: () => {},
        noteStop: async () => {},
        conversation: async (id: ConversationId) => ({
            abort: async () => {
                aborted.push(id);
            },
        }),
        log: () => {},
    } as unknown as App);

    try {
        id = await harness.commit(async (tx) => {
            const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });

            (await tx.doc(UsageDoc, id)).models["faux/faux-1"] = {
                input: 1,
                output: 1,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 2,
                cost: { input: 0, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.25 },
            };

            return id;
        }, context);

        await spend.load([id]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(spend.heldBack(id), "this session reached its $0.10 spend limit");
        assert.deepEqual(aborted, [id], "the recovered run must stop after totals refresh");
    } finally {
        spend.close();
        await harness.close(context);
    }
});

test("a session's limit refuses new messages and shows its total at once", async () => {
    const id = await newSession(app);

    await recordCost(app, id, 3);
    await until(() => app.spend.sessionSpent(id) === 3, "the spend to be known");
    await assert.rejects(app.spend.setSessionBudget(owner(app), id, -1), { code: "invalid" });
    await app.spend.setSessionBudget(owner(app), id, 2.5);
    assert.throws(() => app.spend.check(owner(app), id), {
        code: "conflict",
        message: "This session reached its $2.50 spend limit. The owner can raise it.",
    });
    await assert.rejects(app.commands.submit(id, owner(app), { text: "more", requestId: "r" }), {
        code: "conflict",
    });
    await app.spend.setSessionBudget(owner(app), id, null);
    app.spend.check(owner(app), id);

    const summary = app.spend.summary();

    assert.ok(summary.total >= 3);
    assert.equal(summary.sessions.find((session) => session.id === Number(id))?.spent, 3);
});

test("compacting asks the model too, so a limit refuses it", async () => {
    const id = await newSession(app);

    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);
    await assert.rejects(app.commands.compact(id, owner(app), undefined), {
        code: "conflict",
        message: /spend limit/,
    });
});

test("normal turns and startup recovery do not write SpendDoc", async () => {
    let spendCommits = 0;
    const watch = app.harness.observeCommits({
        advance(publication) {
            if (
                publication.changes.some(
                    (change) =>
                        change.type === "document" &&
                        change.record.kind === SpendDoc.definition.kind,
                )
            ) {
                spendCommits++;
            }
        },
        end() {},
    });

    try {
        const id = await newSession(app);

        await say(id, "count without SpendDoc");
        await recordCost(app, id, 0.75);
        await until(() => app.spend.sessionSpent(id) === 0.75, "the spend total to update");
        await app.spend.load([id]);
        await new Promise((resolve) => setTimeout(resolve, 300));
        assert.equal(spendCommits, 0);
    } finally {
        watch.detach();
    }
});

test("a run that crosses its session's limit is stopped once, and the owner is told once", async () => {
    const id = await newSession(app);

    await app.spend.setSessionBudget(owner(app), id, 1);
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);
    const stopped = () =>
        tab.events.filter(
            (each) =>
                each.event === "notice" &&
                each.data.message === "Pi stopped: this session reached its $1.00 spend limit.",
        );

    try {
        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: "work slowly",
            requestId: "slow",
        });

        // The model answered once the tool runs: its response costs more than the limit.
        await until(
            async () =>
                (await app.harness.snapshot(LiveDoc, id, context))?.tools?.some(
                    (tool) => tool.status === "running",
                ) === true,
            "the tool to run",
        );
        await recordCost(app, id, 1.25);
        await until(() => stopped().length > 0, "the notice");
        await recordCost(app, id, 0.25);
        const settled = await (await app.harness.submission(submissionId, context))!.wait(context);

        assert.deepEqual(
            settled.status === "unanswered" ? settled.reason : settled.status,
            "aborted",
        );
        const said = JSON.stringify(
            (
                await (await app.harness.conversation(id, context))!.entries(
                    {},
                    50,
                    undefined,
                    context,
                )
            ).items,
        );

        assert.doesNotMatch(
            said,
            /"done"/,
            "the five-second command was cut off, so Pi never answered after it",
        );
        assert.equal(stopped().length, 1);
    } finally {
        app.detach(tab.client);
    }
});
