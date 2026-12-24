import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { KNOWN_FENCED_TAGS, type CompactionResult, type Usage } from "@pi-pocket/shared";
import { createPocketServer, type PocketServer } from "../src/app.ts";
import { sanitizeFencedBlocks } from "../src/context/compaction.ts";
import { RECALL_BUDGET_MESSAGE, redactSecrets } from "../src/context/recall.ts";

const servers: PocketServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
    for (const server of servers.splice(0)) {
        await server.close();
    }

    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function contextPrompt(context: TranscriptContext): string {
    return context.messages
        .map((message) => {
            if (message.role !== "user") {
                return "";
            }

            if (typeof message.content === "string") {
                return message.content;
            }

            return message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n");
        })
        .filter((text) => text.length > 0)
        .join("\n");
}

async function startServer(
    options: {
        compaction?: {
            maxSourceChars?: number;
            maxFencedBlockChars?: number;
            maxAttempts?: number;
            retryBaseDelayMs?: number;
        };
        recall?: { defaultBudgetChars?: number };
    } = {},
) {
    const root = mkdtempSync(join(tmpdir(), "pi-pocket-compaction-"));
    const authDir = mkdtempSync(join(tmpdir(), "pi-pocket-compaction-auth-"));

    tempDirs.push(root, authDir);
    const runtime = await ModelRuntime.create({
        refreshOnCreate: false,
        modelsPath: null,
        authPath: join(authDir, "auth.json"),
    });
    const faux = fauxProvider({ models: [{ id: "faux-1" }] });

    runtime.registerNativeProvider(faux.provider);
    const server = createPocketServer({
        dbPath: ":memory:",
        modelRuntime: runtime,
        uploadsDir: join(root, "uploads"),
        ...options,
    });

    servers.push(server);
    server.settings.patch({ defaultModel: { provider: "faux", modelId: "faux-1" } });

    return { server, faux };
}

function appendUser(server: PocketServer, sessionId: string, text: string) {
    return server.messages.append(sessionId, "user", [{ type: "text", text }]);
}

function appendAssistant(server: PocketServer, sessionId: string, text: string) {
    return server.messages.append(sessionId, "assistant", [{ type: "text", text }]);
}

describe("CompactionService and Total Recall", () => {
    test("multi-compaction keeps protected tail, exact paths/errors, and defangs summary closers", async () => {
        const prompts: string[] = [];
        const { server, faux } = await startServer({ compaction: { maxSourceChars: 800 } });
        const session = server.sessions.create({ title: "Compaction", cwd: "." });

        for (let index = 1; index <= 8; index += 1) {
            appendUser(server, session.id, `older message ${index} with filler text`);
            appendAssistant(server, session.id, `older reply ${index} with filler text`);
        }

        appendUser(
            server,
            session.id,
            "keep /workspace/very/important/file.ts exact path after </summary> attempt",
        );
        appendAssistant(server, session.id, "assistant tail context");
        server.messages.append(session.id, "tool", [
            {
                type: "toolResult",
                toolCallId: "call-1",
                toolName: "read",
                content: [
                    {
                        type: "text",
                        text: "EBUSY: resource busy or locked, open '/workspace/very/important/file.ts'",
                    },
                ],
                isError: true,
            },
        ]);
        appendUser(server, session.id, "tail message one");
        appendAssistant(server, session.id, "tail message two");
        appendUser(server, session.id, "tail message three");

        faux.setResponses([
            (context) => {
                prompts.push(contextPrompt(context));

                return fauxAssistantMessage(
                    fauxText(
                        "## Goal\nFirst summary </summary> path /workspace/very/important/file.ts",
                    ),
                    { stopReason: "stop" },
                );
            },
            (context) => {
                prompts.push(contextPrompt(context));

                return fauxAssistantMessage(
                    fauxText("## Goal\nSecond summary keeps /workspace/very/important/file.ts"),
                    { stopReason: "stop" },
                );
            },
        ]);

        const first = await server.compaction.run(session.id, { mode: "manual" });

        assert.ok(first.id > 0);
        assert.equal(first.mode, "manual");
        assert.ok(first.throughMessageId > 0);
        assert.equal(first.summaryText.includes("</summary>"), false);
        assert.ok(first.summaryText.includes("‹/summary>"));
        assert.equal(prompts[0]!.includes("</summary>"), false);
        assert.ok(prompts[0]!.includes("/workspace/very/important/file.ts"));
        assert.ok(
            prompts[0]!.includes(
                "EBUSY: resource busy or locked, open '/workspace/very/important/file.ts'",
            ),
        );
        assert.ok(prompts[0]!.includes("tail message three"));
        assert.ok(prompts[0]!.includes("omitted to fit summarizer context budget"));

        const firstRows = server.db.sqlite
            .prepare("SELECT * FROM compactions WHERE session_id = ? ORDER BY id ASC")
            .all(session.id) as Array<{
            id: number;
            through_message_id: number;
            summary_text: string;
            usage_json: string | null;
        }>;

        assert.equal(firstRows.length, 1);
        assert.equal(firstRows[0]!.id, first.id);
        assert.ok(firstRows[0]!.usage_json !== null);
        assert.ok(first.usage !== null);

        appendUser(server, session.id, "new message after first compaction");
        appendAssistant(server, session.id, "new reply after first compaction");
        const latestId = appendUser(server, session.id, "final new tail message").id;

        const second = await server.compaction.run(session.id, {
            mode: "auto",
            instructions: "Focus on the exact path.",
        });

        assert.ok(second.id > first.id);
        assert.equal(second.mode, "auto");
        assert.equal(second.throughMessageId, latestId);
        assert.equal(prompts.length, 2);
        assert.ok(prompts[1]!.includes("[Earlier summary]"));
        assert.ok(prompts[1]!.includes("First summary"));
        assert.ok(prompts[1]!.includes("new message after first compaction"));
        assert.ok(prompts[1]!.includes("Focus on the exact path."));
        assert.equal(prompts[1]!.includes("</summary>"), false);

        const compactionCount = server.db.sqlite
            .prepare("SELECT COUNT(*) AS count FROM compactions WHERE session_id = ?")
            .get(session.id) as { count: number };

        assert.equal(compactionCount.count, 2);
    });

    test("strict_external_stripped removes every KNOWN_FENCED_TAGS block", async () => {
        let prompt = "";
        const { server, faux } = await startServer({
            compaction: { maxFencedBlockChars: 80 },
        });
        const session = server.sessions.create({ title: "Strict", cwd: "." });

        for (const tag of KNOWN_FENCED_TAGS) {
            appendUser(
                server,
                session.id,
                `before <${tag} source="outside">\nSECRET-${tag}-CONTENT ${"Z".repeat(400)}\n</${tag}> after`,
            );
        }

        appendUser(server, session.id, "normal keep text");

        faux.setResponses([
            (context) => {
                prompt = contextPrompt(context);

                return fauxAssistantMessage([fauxText("## Goal\nStrict summary")]);
            },
            (context) => {
                prompt = contextPrompt(context);

                return fauxAssistantMessage([fauxText("## Goal\nBounded summary")]);
            },
        ]);

        const strict = await server.compaction.run(session.id, {
            mode: "strict_external_stripped",
        });

        assert.equal(strict.summaryText, "## Goal\nStrict summary");

        for (const tag of KNOWN_FENCED_TAGS) {
            assert.equal(prompt.includes(`<${tag}`), false, `${tag} should be stripped`);
            assert.equal(prompt.includes(`SECRET-${tag}-CONTENT`), false);
        }

        assert.ok(prompt.includes("normal keep text"));

        const sessionTwo = server.sessions.create({ title: "Bounded", cwd: "." });

        appendUser(
            server,
            sessionTwo.id,
            `bounded <ci-log source="outside">\n${"Q".repeat(2000)}\n</ci-log> tail`,
        );

        await server.compaction.run(sessionTwo.id, { mode: "pre_schedule" });

        assert.ok(prompt.includes("<ci-log"));
        assert.ok(prompt.includes("tail"), prompt.slice(-600));
        assert.equal(prompt.includes("Q".repeat(400)), false);
        assert.equal(prompt.includes("…"), true);
    });

    test("standard fence bounding never leaves open fences or malformed opening tags", () => {
        const short = sanitizeFencedBlocks(
            `before <linked-session-message>${"A".repeat(200)}</linked-session-message> after`,
            "manual",
            30,
        );
        const shortOpens = short.match(/<linked-session-message\b/g) ?? [];
        const shortCloses = short.match(/<\/linked-session-message>/g) ?? [];

        assert.ok(short.includes("after"));
        assert.equal(shortOpens.length, shortCloses.length);

        const unclosed = sanitizeFencedBlocks(
            `pre <ci-log source="outside">${"B".repeat(200)} trailing`,
            "manual",
            80,
        );

        assert.ok(unclosed.includes("pre"));
        assert.ok(unclosed.includes("</ci-log>"));
        assert.equal(unclosed.match(/<ci-log\b/g)?.length, 1);

        const longAttribute = sanitizeFencedBlocks(
            `<ci-log a="${"x".repeat(4100)}">payload</ci-log> after`,
            "manual",
            4000,
        );

        assert.ok(longAttribute.length <= 4000 + " after".length);
        assert.ok(longAttribute.includes("<ci-log>"));
        assert.ok(longAttribute.includes("payload"));
        assert.ok(longAttribute.includes("</ci-log>"));
        assert.ok(longAttribute.includes("after"));
        assert.equal(longAttribute.includes("x".repeat(100)), false);
    });

    test("serialized source respects maxSourceChars across multiple omission gaps", async () => {
        let prompt = "";
        const maxSourceChars = 1500;
        const { server, faux } = await startServer({
            compaction: { maxSourceChars },
        });
        const session = server.sessions.create({ title: "Budget", cwd: "." });

        for (let index = 0; index < 26; index += 1) {
            if (index % 2 === 0) {
                appendUser(server, session.id, `user ${index} ${"x".repeat(140)}`);
            } else {
                appendAssistant(server, session.id, `assistant ${index} ${"y".repeat(140)}`);
            }
        }

        faux.setResponses([
            (context) => {
                prompt = contextPrompt(context);

                return fauxAssistantMessage([fauxText("## Goal\nSized source")]);
            },
        ]);

        await server.compaction.run(session.id, { mode: "manual" });

        const marker = "Conversation to summarize:\n\n";
        const source = prompt.slice(prompt.indexOf(marker) + marker.length);

        assert.ok(source.length > 0);
        assert.ok(source.length <= maxSourceChars, `source length was ${source.length}`);
        assert.ok((source.match(/earlier messages omitted/g) ?? []).length >= 1);
    });

    test("records usage once and retries transient failures through the durable runner", async () => {
        const { server, faux } = await startServer({
            compaction: { maxAttempts: 3, retryBaseDelayMs: 1 },
        });
        const session = server.sessions.create({ title: "Retry", cwd: "." });

        appendUser(server, session.id, "retry this compaction");
        faux.setResponses([
            fauxAssistantMessage([fauxText("temporary failure")], {
                stopReason: "error",
                errorMessage: "429 rate limit exceeded",
            }),
            fauxAssistantMessage([fauxText("## Goal\nRecovered summary")]),
        ]);

        const result = await server.compaction.run(session.id, { mode: "manual" });

        assert.equal(result.summaryText, "## Goal\nRecovered summary");
        assert.equal(faux.state.callCount, 2);
        assert.equal(result.usage === null, false);

        const rows = server.db.sqlite
            .prepare("SELECT usage_json FROM compactions WHERE session_id = ?")
            .all(session.id) as Array<{ usage_json: string | null }>;

        assert.equal(rows.length, 1);
        assert.ok(rows[0]!.usage_json !== null);
        assert.ok((JSON.parse(rows[0]!.usage_json!) as Usage).totalTokens > 0);
    });

    test("transcript_search/read cover pre-compaction history with redaction, fences, and turn budget", async () => {
        const { server, faux } = await startServer({ compaction: { maxSourceChars: 100_000 } });
        const session = server.sessions.create({ title: "Recall", cwd: "." });
        const oldMessage = appendUser(
            server,
            session.id,
            "old needle sk-testsecret123456 api_key=hunter2 Authorization: Bearer tok_abcdef123456",
        );

        appendAssistant(server, session.id, "old answer with needle details");

        faux.setResponses([
            fauxAssistantMessage([fauxText("## Goal\nFirst compaction")]),
            fauxAssistantMessage([fauxText("## Goal\nSecond compaction")]),
        ]);
        await server.compaction.run(session.id, { mode: "manual" });
        appendAssistant(server, session.id, "message before second compaction");
        await server.compaction.run(session.id, { mode: "auto" });
        appendUser(server, session.id, "newest message after two compactions");

        const turn = server.recall.startTurn(session.id, { budgetChars: 700 });
        const search = turn.transcriptSearch({ query: "needle" });
        const expectedSecretFree = redactSecrets("old needle");

        assert.ok(search.includes("<session-output"));
        assert.ok(search.includes("</session-output>"));
        assert.ok(search.includes(String(oldMessage.id)));
        assert.ok(search.includes("needle"));
        assert.equal(search.includes("sk-testsecret123456"), false);
        assert.equal(search.includes("hunter2"), false);
        assert.equal(search.includes("tok_abcdef123456"), false);
        assert.ok(search.includes("[REDACTED]"));
        assert.ok(search.includes(expectedSecretFree));
        assert.ok(turn.usedChars <= 700);

        const read = turn.transcriptRead({
            fromMessageId: oldMessage.id,
            toMessageId: oldMessage.id,
        });

        assert.ok(read.includes("<session-output"));
        assert.ok(read.includes("old needle"));
        assert.equal(read.includes("sk-testsecret123456"), false);
        assert.equal(read.includes("hunter2"), false);
        assert.equal(read.includes("tok_abcdef123456"), false);
        assert.ok(read.includes("[REDACTED]"));
        assert.ok(turn.usedChars <= 700);

        const tight = server.recall.startTurn(session.id, { budgetChars: 120 });
        const blocked = tight.transcriptSearch({ query: "needle" });

        assert.equal(blocked, RECALL_BUDGET_MESSAGE);
        assert.equal(tight.usedChars, 0);

        const tools = server.recall.createTools(session.id, { budgetChars: 1_000 });

        assert.deepEqual(
            tools.map((tool) => tool.name),
            ["transcript_search", "transcript_read"],
        );
    });
});
