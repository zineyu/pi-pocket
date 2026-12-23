import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { LOOP_CHECK, type LoopWatchState } from "../../src/server/orchestration/stall-facts.ts";
import {
    appendVerdictNote,
    evaluateHeldStalls,
    evaluateLoopChecks,
    evaluateStallSpell,
    MAX_STOPS,
    type StallSpell,
    trackActiveProgress,
} from "../../src/server/orchestration/stall-watch-core.ts";

describe("orchestration/stall-watch-core", () => {
    test("trackActiveProgress preserves unchanged timestamps, drops inactive entries, and guards prototype keys", () => {
        const prevLoops: Record<string, LoopWatchState> = {
            a: { epoch: 1, checkedAt: 50, streak: 1 },
            gone: { epoch: 1, checkedAt: 50, streak: 2 },
        };
        const { seen, loops } = trackActiveProgress(
            [
                { name: "a", progress: "p1" },
                { name: "toString", progress: "p2" },
            ],
            (x) => x.name,
            (x) => x.progress,
            { a: { print: "p1", at: 10 }, gone: { print: "x", at: 5 } },
            prevLoops,
            100,
        );

        assert.deepEqual(seen, {
            a: { print: "p1", at: 10 },
            toString: { print: "p2", at: 100 },
        });
        assert.deepEqual(loops, { a: { epoch: 1, checkedAt: 50, streak: 1 } });
    });

    test("evaluateStallSpell drives soft classification, 2x fallback, loop gating, and hard stops", () => {
        const spell: StallSpell = { since: 0 };
        const base = {
            address: "worker",
            waitingOn: "bash",
            callId: "call-1",
            recent: {
                calls: [
                    { tool: "bash", arguments: "ls" },
                    { tool: "read", arguments: "a.ts" },
                    { tool: "grep", arguments: "foo" },
                    { tool: "bash", arguments: "ls" },
                ],
            },
            spell,
            epoch: 1,
            since: 0,
            soft: 1000,
            hardLimit: 3000,
            stops: 0,
            hasClassifier: true,
            checkActiveLoops: true,
        };

        const below = evaluateStallSpell({ ...base, quiet: 500, at: LOOP_CHECK.ms + 1 });

        assert.equal(below.softAction, "none");
        assert.equal(below.checkLoop, true);
        assert.equal(below.hardAction, "none");

        const firstSoft = evaluateStallSpell({ ...base, quiet: 1200, at: 1200 });

        assert.equal(firstSoft.softAction, "classify");
        assert.equal(spell.classified, true);
        assert.equal(spell.told, undefined);

        const held = evaluateStallSpell({ ...base, quiet: 1800, at: 1800 });

        assert.equal(held.softAction, "none");

        const fallback = evaluateStallSpell({ ...base, quiet: 2100, at: 2100 });

        assert.equal(fallback.softAction, "report");
        assert.equal(spell.told, true);

        const hardStop = evaluateStallSpell({ ...base, quiet: 3100, at: 3100 });

        assert.equal(hardStop.hardAction, "stop");
        assert.equal(spell.stopped, true);

        const exhausted = evaluateStallSpell({
            ...base,
            spell: { since: 0 },
            stops: MAX_STOPS,
            quiet: 3100,
            at: 3100,
        });

        assert.equal(exhausted.hardAction, "exhausted");
    });

    test("appendVerdictNote inserts inside closing bracket or appends at end", () => {
        assert.equal(
            appendVerdictNote("[report: stalled]", "looping"),
            "[report: stalled A classifier model reads its recent activity as looping.]",
        );
        assert.equal(
            appendVerdictNote("Linked session a stalled.", "stuck"),
            "Linked session a stalled. A classifier model reads its recent activity as stuck.",
        );
    });

    test("evaluateHeldStalls handles progressing, looping/stuck, failures, and string/object verdicts", async () => {
        const items = [
            { id: "p", state: { id: "p" }, text: "[p]" },
            { id: "l", state: { id: "l" }, text: "[l]" },
            { id: "s", state: { id: "s" }, text: "s." },
            { id: "e", state: { id: "e" }, text: "e." },
        ];
        const { entries, sent } = await evaluateHeldStalls(
            items,
            async (state) => {
                if (state.id === "p") {
                    return { verdict: "progressing", confidence: 0.9 };
                }

                if (state.id === "l") {
                    return "looping";
                }

                if (state.id === "s") {
                    return { verdict: "stuck", confidence: 0.8 };
                }

                throw new Error("timeout");
            },
            (item) => item.text,
        );

        assert.deepEqual(
            sent.map((x) => x.id),
            ["l", "s", "e"],
        );
        assert.equal(
            entries[0]!.text,
            "[l A classifier model reads its recent activity as looping.]",
        );
        assert.equal(entries[1]!.text, "s. A classifier model reads its recent activity as stuck.");
        assert.equal(entries[2]!.text, "e.");
    });

    test("evaluateLoopChecks requires consecutive high-confidence looping verdicts per epoch", async () => {
        const check = [{ name: "w", epoch: 10, state: {} }];
        const first = await evaluateLoopChecks(
            check,
            (x) => x.name,
            undefined,
            1000,
            async () => ({ verdict: "looping", confidence: 0.95 }),
        );

        assert.deepEqual(first.warned, []);

        const second = await evaluateLoopChecks(
            check,
            (x) => x.name,
            first.loops,
            1000 + LOOP_CHECK.ms,
            async () => ({ verdict: "looping", confidence: 0.95 }),
        );

        assert.equal(second.warned.length, 1);

        const third = await evaluateLoopChecks(
            check,
            (x) => x.name,
            second.loops,
            1000 + LOOP_CHECK.ms * 2,
            async () => ({ verdict: "looping", confidence: 0.95 }),
        );

        assert.deepEqual(third.warned, []);
    });
});
