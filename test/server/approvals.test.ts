// Who may allow a risky call, and what the approval notification lets each person do.
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    scriptedModel,
    offerSubagents,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { afterAll, beforeAll, test } from "vitest";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../../src/server/kernel/config.ts";

/** Asked to, Pi starts a helper subagent, which takes two seconds over its work; anything else is echoed. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

    if (role === "user" && text.endsWith("start a helper")) {
        return call("subagent", { action: "spawn", name: "helper", message: "look around" });
    }

    if (role === "user" && text === "look around") {
        return call("bash", { command: "sleep 2" });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);

let app: App;

beforeAll(async () => {
    app = await openApp(model);
    offerSubagents(app);
});

afterAll(async () => {
    await app?.close();
    cleanUp();
});

/** Send a message as `user` and wait for the answer, so they are the one who asked for what Pi does next. */
async function sayAs(user: User, id: ConversationId, text: string): Promise<void> {
    const { submissionId } = await app.commands.submit(id, user, {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

let calls = 0;

/** Ask for approval of a bash call, as Lancet Guard does. Resolves with the answer. */
function ask(id: ConversationId, subject: string) {
    const request = {
        id: `approval-${++calls}`,
        conversationId: id,
        taskId: calls as never,
        callId: `call-${calls}`,
        tool: "bash",
        subject,
        reason: "risky",
        createdAt: Date.now(),
    };

    return { request, answered: app.approvals.request(request, context) };
}

test("a call inside a codemode script, whose approval id has a slash, is answered through the route", async () => {
    const { createServer } = await import("node:http");
    const { createHandler } = await import("../../src/server/http/index.ts");
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    const id = await newSession(app);

    await sayAs(owner(app), id, "test the approval");
    // As the guard names a codemode call: the task, then the script's call id and its call's number.
    const request = { ...ask(id, "rm x").request, id: "7:toolu_01/1" };
    const answered = app.approvals.request(request, context);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
        const port = (server.address() as { port: number }).port;
        const response = await fetch(
            `http://127.0.0.1:${port}/api/approvals/${encodeURIComponent(request.id)}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "content-type": "application/json",
                    "x-pocket": "1",
                },
                body: JSON.stringify({ allow: true }),
            },
        );

        assert.equal(response.status, 200);
        assert.equal((await answered).allow, true);
    } finally {
        server.close();
    }
});
