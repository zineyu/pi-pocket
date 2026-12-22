// Scheduled messages: reading times as people write them, and durable tasks that send them later, across restarts.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    scriptedModel,
    until,
} from "../support/helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AuthorsDoc, ScheduleDoc } from "../../src/server/docs.ts";
import { DEFAULT_SCHEDULE_LIMITS } from "../../src/server/execution/schedules.ts";
import {
    checkRepeat,
    describeRepeat,
    nextClockTime,
    parseWhen,
    zonedMoment,
} from "../../src/server/execution/when.ts";

const iso = (moment: number) => new Date(moment).toISOString();
/** Sunday, October 4, 2026, 10:00 in Chicago (15:00 UTC). */
const sunday = Date.UTC(2026, 9, 4, 15, 0);
const chicago = "America/Chicago";

test("times read the way people write them, in their time zone", () => {
    const when = (text: string) => {
        const parsed = parseWhen(text, sunday, chicago);

        return [
            iso(parsed.next),
            parsed.every === undefined ? "once" : describeRepeat(parsed.every),
            parsed.rest,
        ];
    };

    assert.deepEqual(when("in 30m check the build"), [
        "2026-10-04T15:30:00.000Z",
        "once",
        "check the build",
    ]);
    assert.deepEqual(
        when("7:00 x"),
        ["2026-10-05T12:00:00.000Z", "once", "x"],
        "7:00 has passed today: tomorrow",
    );
    assert.deepEqual(when("every weekday 8:00 x"), [
        "2026-10-05T13:00:00.000Z",
        "weekdays at 08:00",
        "x",
    ]);

    for (const [text, problem] of [
        ["every 5m x", /at most every 10 minutes/],
        ["soon x", /Say when/],
    ] as const) {
        assert.throws(() => parseWhen(text, sunday, chicago), problem, text);
    }
});

test("the shortest repeat and the furthest ahead can be set", () => {
    const minutes = (text: string, repeatMinutes?: number) =>
        parseWhen(text, sunday, chicago, repeatMinutes === undefined ? {} : { repeatMinutes });
    const day = 24 * 60 * 60_000;

    assert.deepEqual(minutes("every 2m x", 1).every, { minutes: 2 });
    assert.deepEqual(minutes("every 1m x", 1).every, { minutes: 1 });
    assert.throws(() => minutes("every 5m x", 30), /at most every 30 minutes/);
    assert.throws(() => minutes("every 5m x"), /at most every 10 minutes/, "the default");
    assert.equal(
        parseWhen("in 3d x", sunday, chicago, { aheadMs: 5 * day }).next,
        sunday + 3 * day,
    );
    assert.throws(
        () => parseWhen("in 6d x", sunday, chicago, { aheadMs: 5 * day }),
        /up to 5 days ahead/,
    );
    assert.equal(
        parseWhen("in 400d x", sunday, chicago, { aheadMs: 500 * day }).next,
        sunday + 400 * day,
    );
    assert.throws(() => parseWhen("in 400d x", sunday, chicago), /up to a year ahead/);
    assert.throws(() => parseWhen("every 999999999999m x", sunday, chicago), /366 days/);
    assert.throws(() => checkRepeat({ minutes: 1e15 }), /366 days/, "the editor too");
});

test("clock times hold across daylight saving changes", () => {
    assert.equal(
        iso(zonedMoment(2026, 3, 8, 2, 30, chicago)),
        "2026-03-08T08:30:00.000Z",
        "skipped 2:30 becomes 3:30",
    );
    assert.equal(
        iso(zonedMoment(2026, 11, 1, 1, 30, chicago)),
        "2026-11-01T06:30:00.000Z",
        "a 1:30 that happens twice is the first",
    );
    // Every day at 8:00 in Chicago, from the Saturday before clocks go back.
    const saturday = nextClockTime(Date.UTC(2026, 9, 31, 12), "08:00", undefined, chicago);
    const sundayAfter = nextClockTime(saturday, "08:00", undefined, chicago);

    assert.deepEqual(
        [iso(saturday), iso(sundayAfter)],
        ["2026-10-31T13:00:00.000Z", "2026-11-01T14:00:00.000Z"],
    );
});

/** Pi schedules its own follow-up, lists, and cancels, as the last message asks. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);
    const call = (args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall("schedule", args)], { stopReason: "toolUse" });

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.endsWith("remind yourself")) {
        return call({ action: "add", when: "in 15m", message: "look at the deploy again" });
    }

    if (text.endsWith("list them")) {
        return call({ action: "list" });
    }

    const cancel = /cancel (\w+)$/.exec(text)?.[1];

    if (cancel !== undefined) {
        return call({ action: "cancel", id: cancel });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);
const dataDir = join(root, "data");
let app: App;
/** How far ahead of the real time the server's clock is. */
let ahead = 0;

beforeAll(async () => {
    app = await openApp(model, dataDir);
});

afterAll(async () => {
    await app?.close();
    cleanUp();
});

/** Restart the server with its clock `minutes` further ahead. Returns the server's time as it starts. */
async function restartLater(minutes: number): Promise<number> {
    await app.close();
    ahead += minutes * 60_000;
    const offset = ahead;
    const startsAt = Date.now() + offset;

    app = await openApp(model, dataDir, () => Date.now() + offset);

    return startsAt;
}

async function say(id: ConversationId, text: string, user = owner(app)): Promise<void> {
    const { submissionId } = await app.commands.submit(id, user, {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

async function userTexts(id: ConversationId): Promise<string[]> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        100,
        undefined,
        context,
    );

    return page.items
        .filter((entry) => entry.kind === "pi.user")
        .map((entry) => JSON.stringify(entry.model));
}

const items = async (id: ConversationId) =>
    Object.values((await app.harness.snapshot(ScheduleDoc, id, context))?.items ?? {});

test("a scheduled message goes out at its time, also after a restart, once; a repeat goes back to sleep", async () => {
    const id = await newSession(app);
    const once = await app.commands.schedule(id, owner(app), {
        when: "in 10m check the build",
        zone: "UTC",
    });

    assert.equal(once.text, "check the build");
    assert.equal(once.content, "[scheduled] check the build");
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m ping",
        zone: "UTC",
    });

    const sleeping = async () => (await app.harness.getTask(once.taskId, context))?.state;

    await until(async () => (await sleeping())?.status === "sleeping", "the durable sleep");
    assert.deepEqual(await sleeping(), {
        status: "sleeping",
        until: once.next,
        checkpoint: { phase: "send" },
    });
    await restartLater(1);
    assert.deepEqual(await sleeping(), {
        status: "sleeping",
        until: once.next,
        checkpoint: { phase: "send" },
    });
    assert.equal((await userTexts(id)).length, 0, "no early message after a restart");

    // Eleven minutes on, after another restart: the first goes out, the repeat waits.
    await restartLater(10);
    await until(
        async () =>
            (await userTexts(id)).some((text) => text.includes("[scheduled] check the build")),
        "the scheduled message to go out",
    );
    await until(async () => (await items(id)).length === 1, "the sent one to be done");
    assert.equal((await items(id))[0]?.id, repeat.id);
    // It went out as the owner's message: who set it up.
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        100,
        undefined,
        context,
    );
    const sent = page.items.find(
        (entry) =>
            entry.kind === "pi.user" && JSON.stringify(entry.model).includes("check the build"),
    )!;

    await until(
        async () =>
            (await app.harness.snapshot(AuthorsDoc, id, context))?.entries[String(sent.id)] ===
            owner(app).id,
        "the owner to be its author",
    );
    // A restart in the middle of sending runs that phase again, and it sends with the same request id: Pi Durable
    // takes that message once.
    const conversation = (await app.harness.conversation(id, context))!;

    await conversation.submit(
        {
            type: "input",
            content: once.content,
            whenBusy: "followUp",
            requestId: `u:${owner(app).id}:schedule-${String(once.taskId)}-0`,
        },
        context,
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] check the build")).length,
        1,
    );

    // Ten minutes later: the repeat goes out once and sleeps until 20 minutes after it went out.
    const sentAt = await restartLater(10);

    await until(async () => (await items(id))[0]?.runs === 1, "the repeat to go out");
    const [next] = await items(id);

    assert.ok(
        next!.next >= sentAt + 20 * 60_000,
        "20 minutes after it went out, not after when it was due",
    );
    // Sent while Pi may still be answering, it waits in the queue a moment before it is in the transcript.
    await until(
        async () => (await userTexts(id)).some((text) => text.includes("[scheduled] ping")),
        "the repeat's message",
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] ping")).length,
        1,
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] check the build")).length,
        1,
        "never twice",
    );
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
    assert.deepEqual(await items(id), []);
});

test("a windowed repeat whose window passed while the server was down waits for its next window", async () => {
    const id = await newSession(app);
    const hhmm = (at: number) => new Date(at).toISOString().slice(11, 16);
    const from = Math.ceil((Date.now() + ahead) / 60_000) * 60_000 + 60_000;
    const repeat = await app.commands.schedule(id, owner(app), {
        when: `every 10m between ${hhmm(from)} and ${hhmm(from + 30 * 60_000)} missed`,
        zone: "UTC",
    });

    assert.equal(repeat.next, from);
    const startsAt = await restartLater(60);

    await until(async () => (await items(id))[0]!.next > startsAt, "the next window");
    assert.equal((await items(id))[0]?.runs, 0);
    assert.ok(!(await userTexts(id)).some((text) => text.includes("missed")));
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
});

test("Pi schedules, lists, and cancels its own messages with its tool", async () => {
    const id = await newSession(app);

    await loadTools(app, id, "schedule");

    await say(id, "remind yourself");
    const [mine] = await items(id);

    assert.equal(mine?.text, "look at the deploy again");
    assert.equal(mine?.by, undefined, "Pi set it");
    await say(id, "list them");
    await say(id, `cancel ${mine!.id}`);
    assert.deepEqual(await items(id), []);
});
test("the limits in force bound what a session can schedule", async () => {
    const id = await newSession(app);
    const limits = app.schedules.limits;

    assert.deepEqual(limits, DEFAULT_SCHEDULE_LIMITS);

    try {
        limits.perSession = 2;
        limits.chars = 100;
        limits.repeatMinutes = 1;
        limits.aheadDays = 2;
        await app.schedules.add(id, {
            requestedBy: owner(app).id,
            when: "every 1m",
            text: "often",
            zone: "UTC",
        });
        await app.schedules.add(id, {
            requestedBy: owner(app).id,
            when: "in 1d",
            text: "tomorrow",
            zone: "UTC",
        });
        await assert.rejects(
            app.schedules.add(id, { requestedBy: owner(app).id, when: "in 1h", text: "third" }),
            {
                code: "conflict",
                message: /2 scheduled messages at most/,
            },
        );
        await assert.rejects(
            app.schedules.add(id, { requestedBy: owner(app).id, when: "in 3d", text: "far" }),
            {
                code: "invalid",
                message: /up to 2 days ahead/,
            },
        );
        await assert.rejects(
            app.schedules.add(id, {
                requestedBy: owner(app).id,
                when: "in 1h",
                text: "x".repeat(101),
            }),
            {
                code: "too_large",
                message: /limited to 100 characters/,
            },
        );
        limits.repeatMinutes = 60;
        await assert.rejects(
            app.schedules.add(id, { requestedBy: owner(app).id, when: "every 30m", text: "often" }),
            {
                code: "invalid",
                message: /at most every 60 minutes/,
            },
        );
    } finally {
        Object.assign(limits, DEFAULT_SCHEDULE_LIMITS);
    }

    for (const each of await items(id)) {
        await app.schedules.cancel(id, each.id);
    }
});

test("archiving a session says how many repeating schedules keep running there", async () => {
    const id = await newSession(app);

    await app.commands.schedule(id, owner(app), { when: "in 10m once", zone: "UTC" });
    await app.commands.schedule(id, owner(app), { when: "every 20m ping", zone: "UTC" });
    assert.deepEqual(await app.commands.updateSession(id, owner(app), { archived: true }), {
        repeating: 1,
    });
    assert.equal((await items(id)).length, 2, "archiving cancels nothing");
});
test("a cancel stops the task an edit gave a schedule, and an edited repeat sends only its new text", async () => {
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "every 10m first text",
        zone: "UTC",
    });

    // A cancel after an edit stops the task the edit started, not only the one it replaced.
    const edited = await app.commands.updateSchedule(id, owner(app), schedule.id, {
        text: "edited",
        every: { minutes: 30 },
    });

    await app.commands.cancelSchedule(id, owner(app), schedule.id);
    await until(
        async () =>
            (await app.harness.getTask(edited.taskId, context))?.state.status === "terminal",
        "the edit's task to end",
    );
    assert.deepEqual(await items(id), []);

    // The edit's message goes out in its place, and the cancelled first text never does.
    const kept = await app.commands.schedule(id, owner(app), {
        when: "every 10m first",
        zone: "UTC",
    });

    await app.commands.updateSchedule(id, owner(app), kept.id, {
        text: "second",
        every: { minutes: 10 },
    });
    await restartLater(11);
    await until(
        async () => (await userTexts(id)).some((text) => text.includes("[scheduled] second")),
        "the edited repeat to go out",
    );
    const sent = (await userTexts(id)).filter((text) => text.includes("[scheduled]"));

    assert.equal(sent.length, 1, `only the edited text, once: ${sent.join(", ")}`);
});

test("a schedule id is only ever one of the session's own", async () => {
    const id = await newSession(app);

    for (const name of ["__proto__", "constructor", "toString"]) {
        await assert.rejects(
            app.commands.updateSchedule(id, owner(app), name, {
                text: "x",
                next: app.now() + 60_000,
            }),
            { code: "not_found" },
        );
        assert.equal(await app.schedules.cancel(id, name), undefined);
    }

    assert.equal(
        ({} as Record<string, unknown>).taskId,
        undefined,
        "nothing reached Object.prototype",
    );
    assert.equal(({} as Record<string, unknown>).text, undefined);
});
test("a repeating schedule survives a spend limit by skipping its occurrence instead of being deleted", async () => {
    const id = await newSession(app);

    await app.commands.schedule(id, owner(app), { when: "every 10m repeat check", zone: "UTC" });
    await app.spend.setSessionBudget(owner(app), id, 1);
    await recordCost(app, id, 2);
    await until(() => app.spend.sessionSpent(id) === 2, "the spend to be known");

    await restartLater(11);
    await until(
        async () => (await items(id)).some((each) => (each.skipped ?? 0) >= 1),
        "the repeating schedule skipped instead of deleted",
    );
    const kept = await items(id);

    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.skipped, 1);
    assert.ok(kept[0]!.next > app.now(), "next time moved forward");
});
