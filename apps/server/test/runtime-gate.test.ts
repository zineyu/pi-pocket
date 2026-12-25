import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type Context,
    type Model,
    type ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { UsageWindow } from "@pi-pocket/shared";
import { openDatabase, type PocketDatabase } from "../src/db/index.ts";
import { LimitGate } from "../src/models/limit-gate.ts";
import { createRequestRuntime, type StreamRuntime } from "../src/models/runtime-gate.ts";

const NOW = 1_800_000_000_000;
const dbs: PocketDatabase[] = [];

afterEach(() => {
    for (const db of dbs.splice(0)) {
        db.close();
    }
});

const MODEL = {
    id: "test-model",
    name: "Test Model",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
    reasoning: false,
} as Model<Api>;

function assistantMessage(model: Model<Api>): AssistantMessage {
    return {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: NOW,
    };
}

function fakeRuntime(
    respond: (
        model: Model<Api>,
        options: ModelsSimpleStreamOptions | undefined,
    ) => Promise<{ status: number; headers: Record<string, string> }>,
    calls: Model<Api>[],
): StreamRuntime {
    return {
        streamSimple(model: Model<Api>, _context: Context, options?: ModelsSimpleStreamOptions) {
            const stream = createAssistantMessageEventStream();

            calls.push(model);
            void (async () => {
                try {
                    const response = await respond(model, options);

                    await options?.onResponse?.(response, model);
                    const message = assistantMessage(model);

                    stream.push({ type: "done", reason: "stop", message });
                    stream.end(message);
                } catch (error) {
                    const message = assistantMessage(model);

                    message.stopReason = "error";
                    message.errorMessage = error instanceof Error ? error.message : String(error);
                    stream.push({
                        type: "error",
                        reason: "error",
                        error: message,
                    });
                    stream.end(message);
                }
            })();

            return stream;
        },
    };
}

async function consume(stream: ReturnType<StreamRuntime["streamSimple"]>) {
    const events = [];

    for await (const event of stream) {
        events.push(event);
    }

    return { events, result: await stream.result() };
}

describe("request runtime", () => {
    test("records usage headers and keeps the gate open on non-limited responses", async () => {
        const db = openDatabase(":memory:");
        const recorded: { provider: string; windows: UsageWindow[]; at?: number }[] = [];
        const calls: Model<Api>[] = [];
        let originalResponseSeen = false;

        dbs.push(db);
        const gate = new LimitGate(db.sqlite, {
            now: () => NOW,
            waitHours: () => 1,
        });
        const runtime = createRequestRuntime(
            fakeRuntime(
                async () => ({
                    status: 200,
                    headers: {
                        "x-ratelimit-limit-tokens": "1000",
                        "x-ratelimit-remaining-tokens": "250",
                        "x-ratelimit-reset-tokens": "60",
                    },
                }),
                calls,
            ),
            {
                limits: gate,
                providers: {
                    recordUsage(provider, windows, at) {
                        recorded.push({ provider, windows, at });
                    },
                },
            },
        );
        const stream = runtime.streamSimple(MODEL, {} as Context, {
            onResponse: async () => {
                originalResponseSeen = true;
            },
        });
        const { result } = await consume(stream);

        assert.equal(result.stopReason, "stop");
        assert.equal(calls.length, 1);
        assert.equal(originalResponseSeen, true);
        assert.equal(recorded.length, 1);
        assert.equal(recorded[0]!.provider, "anthropic");
        assert.equal(recorded[0]!.at, NOW);
        assert.equal(recorded[0]!.windows.length, 1);
        assert.equal(recorded[0]!.windows[0]!.id, "tokens");
        assert.equal(recorded[0]!.windows[0]!.usedPercent, 75);
        assert.equal(recorded[0]!.windows[0]!.resetAt, NOW + 60_000);
        assert.equal(gate.lookup("anthropic"), undefined);
    });

    test("closes the persisted gate on a 429 and rejects waiting requests when waits are disabled", async () => {
        const db = openDatabase(":memory:");
        const calls: Model<Api>[] = [];
        let waitHours = 1;

        dbs.push(db);
        const gate = new LimitGate(db.sqlite, {
            now: () => NOW,
            waitHours: () => waitHours,
        });
        const runtime = createRequestRuntime(
            fakeRuntime(
                async () => ({
                    status: 429,
                    headers: {
                        "x-codex-primary-used-percent": "100",
                        "x-codex-primary-reset-after-seconds": "30",
                    },
                }),
                calls,
            ),
            {
                limits: gate,
                providers: { recordUsage() {} },
            },
        );
        const first = await consume(runtime.streamSimple(MODEL, {} as Context));
        const row = gate.lookup("anthropic");

        assert.equal(first.result.stopReason, "stop");
        assert.equal(calls.length, 1);
        assert.ok(row);
        assert.equal(row.until, NOW + 30_000);
        assert.equal(row.kind, "reset");
        assert.equal(row.reason, "account usage limit");
        assert.equal(row.tries, 1);

        waitHours = 0;
        const secondStream = createRequestRuntime(
            fakeRuntime(async () => ({ status: 200, headers: {} }), calls),
            {
                limits: gate,
                providers: { recordUsage() {} },
            },
        ).streamSimple(MODEL, {} as Context);
        const second = await consume(secondStream);

        assert.equal(calls.length, 1);
        assert.equal(second.result.stopReason, "error");
        assert.match(second.result.errorMessage ?? "", /account usage limit/);
        assert.ok(second.events.some((event) => event.type === "error"));
    });

    test("propagates AbortSignal into the inner model-scoped limit gate", async () => {
        const db = openDatabase(":memory:");
        const calls: Model<Api>[] = [];

        dbs.push(db);
        const gate = new LimitGate(db.sqlite, {
            now: () => NOW,
            waitHours: () => 1,
        });

        gate.close(`${MODEL.provider}/${MODEL.id}`, {
            until: NOW + 60_000,
            kind: "limit",
            reason: "model usage limit",
        });

        const controller = new AbortController();
        const runtime = createRequestRuntime(
            fakeRuntime(async () => ({ status: 200, headers: {} }), calls),
            {
                limits: gate,
                providers: { recordUsage() {} },
            },
        );
        const stream = runtime.streamSimple(MODEL, {} as Context, {
            signal: controller.signal,
        });

        setTimeout(() => controller.abort(), 15);
        const { result } = await consume(stream);

        assert.equal(calls.length, 0);
        assert.equal(result.stopReason, "aborted");
    });
});
