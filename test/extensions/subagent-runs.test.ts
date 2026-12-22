// Pure unit tests for subagent summary classification, board capping, counting, and unhandled failure selection.
import assert from "node:assert/strict";
import { test } from "vitest";
import {
    boardSubagents,
    countSubagents,
    failedSubagents,
    subagentState,
    type SubagentSummaryEntry,
} from "../../src/server/orchestration/subagent-runs.ts";

function entry(overrides: Partial<SubagentSummaryEntry> = {}): SubagentSummaryEntry {
    return {
        name: "worker",
        conversationId: 1,
        busy: false,
        ...overrides,
    };
}

test("subagentState orders waiting > working > stopped > failed > done", () => {
    assert.equal(
        subagentState(entry({ waiting: true, busy: true, stopped: true, failed: true })),
        "waiting",
    );
    assert.equal(subagentState(entry({ busy: true, stopped: true, failed: true })), "working");
    assert.equal(subagentState(entry({ stopped: true, failed: true })), "stopped");
    assert.equal(subagentState(entry({ failed: true })), "failed");
    assert.equal(subagentState(entry()), "done");
});

test("boardSubagents keeps active, unhandled failed, and reporting entries and caps finished at 24 newest", () => {
    const finished = Array.from({ length: 30 }, (_, index) =>
        entry({
            name: `done-${index}`,
            conversationId: index + 1,
            answeredAt: 100 + index,
        }),
    );
    const dealtFailure = entry({
        name: "dealt-fail",
        conversationId: 90,
        failed: true,
        dealt: true,
        answeredAt: 1,
    });
    const active = entry({ name: "active", conversationId: 91, busy: true, askedAt: 0 });
    const waiting = entry({ name: "waiting", conversationId: 92, waiting: true, askedAt: 0 });
    const unhandled = entry({ name: "unhandled", conversationId: 93, failed: true, answeredAt: 0 });
    const reporting = entry({
        name: "reporting",
        conversationId: 94,
        reporting: true,
        answeredAt: 0,
    });

    const board = boardSubagents([
        ...finished,
        dealtFailure,
        active,
        waiting,
        unhandled,
        reporting,
    ]);
    const names = new Set(board.map((item) => item.name));

    assert.equal(board.length, 28);
    assert.ok(names.has("active"));
    assert.ok(names.has("waiting"));
    assert.ok(names.has("unhandled"));
    assert.ok(names.has("reporting"));
    assert.ok(!names.has("dealt-fail"));
    assert.ok(!names.has("done-0"));
    assert.ok(!names.has("done-5"));
    assert.ok(names.has("done-6"));
    assert.ok(names.has("done-29"));
});

test("countSubagents returns undefined for empty input and counts each state plus dealt failures", () => {
    assert.equal(countSubagents([]), undefined);

    const counts = countSubagents([
        entry({ waiting: true }),
        entry({ busy: true }),
        entry({ stopped: true }),
        entry({ failed: true }),
        entry({ failed: true, dealt: true }),
        entry(),
    ]);

    assert.deepEqual(counts, {
        waiting: 1,
        working: 1,
        stopped: 1,
        failed: 2,
        dealt: 1,
        done: 1,
    });
});

test("failedSubagents selects newest unhandled failures up to 5", () => {
    const items = [
        ...Array.from({ length: 7 }, (_, index) =>
            entry({
                name: `fail-${index}`,
                conversationId: 10 + index,
                failed: true,
                answeredAt: index * 10,
            }),
        ),
        entry({
            name: "dealt",
            conversationId: 99,
            failed: true,
            dealt: true,
            answeredAt: 999,
        }),
        entry({
            name: "busy-fail",
            conversationId: 100,
            busy: true,
            failed: true,
            answeredAt: 999,
        }),
    ];

    assert.deepEqual(failedSubagents(items), [
        { name: "fail-6", conversationId: 16, at: 60 },
        { name: "fail-5", conversationId: 15, at: 50 },
        { name: "fail-4", conversationId: 14, at: 40 },
        { name: "fail-3", conversationId: 13, at: 30 },
        { name: "fail-2", conversationId: 12, at: 20 },
    ]);
});
