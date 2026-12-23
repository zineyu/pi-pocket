import assert from "node:assert/strict";
import { test } from "vitest";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { PocketApp } from "../../src/server/app/index.ts";
import { Commands } from "../../src/server/conversation/commands/index.ts";
import { LinkedSessionPeersDoc, PlanDoc } from "../../src/server/docs.ts";
import { LinkedSessionCallsDoc } from "../../src/server/orchestration/linked-session-doc.ts";
import { ExtensionSessions } from "../../src/server/orchestration/extension-sessions.ts";
import { LinkedSessions } from "../../src/server/orchestration/linked-sessions/index.ts";
import { TurnNotes } from "../../src/server/conversation/turn-notes.ts";

type Delivery = "send" | "report" | "extension first message";
const lead = 1 as unknown as ConversationId;
const child = 2 as unknown as ConversationId;
const user = { id: "writer", role: "owner", name: "Writer" };

/** Use the real delivery and admission paths with an in-memory destination. */
function delivery(kind: Delivery) {
    const source = kind === "report" ? child : lead;
    const target = source === child ? lead : child;
    const allowed = new Set([source, target]);
    const plan = new Set<ConversationId>();
    const entered = Promise.withResolvers<void>();
    const annotation = Promise.withResolvers<string | undefined>();
    const messages: string[] = [];
    const notices: string[] = [];
    const calls = { items: {} };
    const sessions = [{ id: lead }, { id: child, linkedFrom: { id: lead } }];

    const doc = (kind: unknown, id: ConversationId) => {
        if (kind === PlanDoc) {
            return { on: plan.has(id) };
        }

        if (kind === LinkedSessionPeersDoc) {
            return { peers: { peer: Number(id === lead ? child : lead) } };
        }

        if (kind === AgentDoc) {
            return { model: {} };
        }

        return kind === LinkedSessionCallsDoc ? calls : { items: [], pending: {} };
    };

    const tx = {
        doc,
        submissionByRequest: () => undefined,
        latestEntryId: () => 1,
        scanEntries: () => ({ items: [] }),
    };
    let inCommit = false;
    let report!: (event: object) => Promise<void>;
    const app = {
        now: () => 1,
        hidden: { replace: (text: string) => text },
        sessions: () => sessions,
        sessionMeta: (id: ConversationId) => sessions.find((session) => session.id === id),
        attribution: { requesterOf: () => user.id },
        activeOwner: (id: ConversationId, by: string) =>
            allowed.has(id) && by === user.id ? user : undefined,
        requireActiveSession: (id: ConversationId) => assert.ok(allowed.has(id)),
        requireSteer: () => {},
        rootOf: (id: ConversationId) => id,
        parentOf: () => undefined,
        isBusy: () => false,
        isIsolatedWorkspace: () => false,
        isIsolatedConversation: () => false,
        spend: { check: () => {}, onLimitsChanged: () => () => {} },
        endedBy: () => undefined,
        pip: { ownerOf: () => undefined },
        config: { subagentModels: [], users: [user], userById: () => undefined },
        agentState: () => ({ model: { provider: "fixture", modelId: "fixture" } }),
        models: { getModel: () => ({ input: ["text"] }) },
        events: {
            emit: () => {},
            on: (_event: string, callback: typeof report) => {
                report = callback;

                return () => {};
            },
        },
        notice: (_level: string, text: string) => notices.push(text),
        harness: {
            snapshot: (kind: unknown, id: ConversationId) => {
                assert.equal(inCommit, false, "use the active transaction for policy reads");

                return doc(kind, id);
            },
            commit: async (change: (transaction: typeof tx) => unknown) => {
                assert.equal(inCommit, false, "do not nest transactions");
                inCommit = true;

                try {
                    return await change(tx);
                } finally {
                    inCommit = false;
                }
            },
            submission: () => ({ id: 1, wait: async () => ({ status: "answered" }) }),
        },
        conversation: (id: ConversationId) => ({
            id,
            entries: () => ({ items: [] }),
            admit: (transaction: unknown, draft: { content: string }) => {
                assert.equal(transaction, tx);
                assert.equal(id, target);
                messages.push(draft.content);

                return 1;
            },
        }),
    } as unknown as PocketApp;
    const linked = new LinkedSessions(app);
    const notes = new TurnNotes(app);
    const commands = new Commands(app);

    Object.assign(app, { commands, turnNotes: notes });
    Object.assign(commands, {
        createSession: async (
            _user: unknown,
            _request: unknown,
            options: { init: (transaction: typeof tx, id: ConversationId) => Promise<void> },
        ) => {
            await options.init(tx, child);

            return { id: child };
        },
    });
    notes.add("fixture", () => {
        entered.resolve();

        return annotation.promise;
    });

    const run = () => {
        if (kind === "report") {
            linked.watch();

            return report({ conversationId: source, session: source, outcome: "done" });
        }

        if (kind === "send") {
            return linked.send(source, { to: "peer", message: "hello" }, "send");
        }

        return new ExtensionSessions(app).start(source, { message: "hello" }, "start");
    };

    return {
        run,
        entered: entered.promise,
        annotation,
        allowed,
        plan,
        source,
        target,
        messages,
        notices,
    };
}

for (const kind of ["send", "report", "extension first message"] as const) {
    for (const change of ["source access", "source plan", "target plan"] as const) {
        // A run-end report is the source's output: only the target's checks hold it (since 0.33.0).
        const rejected =
            change === "source access" || (kind === "send" && change === "source plan");

        test(`${kind}: ${change} during annotation ${rejected ? "blocks" : "permits"} delivery`, async () => {
            const f = delivery(kind);
            const result = f.run();

            await Promise.race([
                f.entered,
                result.then(() => assert.fail("delivery did not reach annotation")),
            ]);

            switch (change) {
                case "source access":
                    f.allowed.delete(f.source);
                    break;
                case "source plan":
                case "target plan":
                    f.plan.add(change === "source plan" ? f.source : f.target);
                    break;
            }

            f.annotation.resolve("fixture note");

            if (rejected && kind !== "report") {
                await assert.rejects(result, {
                    code: change === "source access" ? "forbidden" : "conflict",
                });
            } else {
                await result;
            }

            assert.equal(f.messages.length, rejected ? 0 : 1, f.notices.join("\n"));
            assert.equal(f.notices.length, rejected && kind === "report" ? 1 : 0);

            if (rejected && kind === "report") {
                // Someone else's turn in the lead passes: the report waits for it. Lost access does not.
                assert.match(f.notices[0]!, /report was not taken.*where Pi works for someone/);
            } else if (kind === "report") {
                assert.match(f.messages[0]!, /finished its run/);
            }
        });
    }
}

for (const kind of ["send"] as const) {
    test(`${kind}: the plain transaction rejects a policy change when an annotator returns no note`, async () => {
        const f = delivery(kind);
        const result = f.run();

        await Promise.race([f.entered, result.then(() => assert.fail("no annotation"))]);

        f.plan.add(f.source);

        f.annotation.resolve(undefined);
        await assert.rejects(result, { code: "conflict" });
        assert.deepEqual(f.messages, []);
    });
}
