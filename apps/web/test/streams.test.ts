import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { createComputed, createRoot } from "solid-js";
import { createStreamHub } from "../src/lib/streams";

describe("stream hub", () => {
    test("stream deltas update only the changed session signal", () => {
        createRoot(() => {
            const hub = createStreamHub();
            let leftRuns = 0;
            let rightRuns = 0;

            createComputed(() => {
                hub.state("left")();
                leftRuns += 1;
            });
            createComputed(() => {
                hub.state("right")();
                rightRuns += 1;
            });

            assert.equal(leftRuns, 1);
            assert.equal(rightRuns, 1);

            hub.append("left", { type: "text", text: "Hello" });
            hub.append("left", { type: "thinking", thinking: "hmm" });
            hub.append("left", { type: "toolCall", contentIndex: 0, delta: '{"path"' });

            const state = hub.state("left")();

            assert.equal(state.text, "Hello");
            assert.equal(state.thinking, "hmm");
            assert.equal(state.toolCalls[0], '{"path"');
            assert.equal(leftRuns, 4);
            assert.equal(rightRuns, 1);

            hub.reset("left");
            assert.equal(hub.state("left")().text, "");
            assert.equal(hub.state("left")().thinking, "");
            assert.deepEqual(hub.state("left")().toolCalls, {});

            hub.clear("left");
            assert.equal(rightRuns, 1);
        });
    });
});
