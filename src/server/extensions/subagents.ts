/**
 * Persistent background subagents that work in their own conversations and report back to the parent session. One `subagent` tool spawns named subagents,
 * messages them, stops them, and lists them. Each subagent is its own conversation, so a user can open it, watch it
 * work, and talk to it. Their answers go back to the parent at its next pause: after a tool call, or, when it is idle,
 * a moment after. Answers that arrive meanwhile wait together, and go as one message, so many subagents cost the
 * parent one extra turn at most rather than one each, and its queue holds one message of theirs at a time.
 *
 * Everything survives a restart: anchors, reporters, and the courier that delivers reports are durable tasks, and
 * request IDs keep a restarted task from delivering a message or a report twice.
 *
 * Models are a person's to choose: with no list of models for subagents (`subagentModels`), a subagent runs on its
 * session's model. With a list, a subagent runs only on a model on it: its session's model when that is listed and Pi
 * names none, else the one Pi names, which must be listed and is required when the session's is not. Thinking is the
 * session's level unless Pi names another, of any height. A subagent its model or provider failed is reported as such,
 * and Pi is told to stop and tell the user, never to try another model.
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import {
    AgentDoc,
    type ConversationId,
    configure,
    defineExtension,
    defineTool,
    type Extension,
    InboxDoc,
    LiveDoc,
    type LiveState,
    type ModelRef,
    section,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import { PlanDoc, type SubagentRecord, SubagentsDoc } from "../docs.ts";
import type { ExtensionWeb, PocketHost } from "../extension-host/host.ts";
import { levelFor } from "../models/models.ts";
import { ACTIVE_LOOP_QUESTIONS, STALL_VERDICT_QUESTIONS } from "../orchestration/stall-facts.ts";
import {
    activeLoopChecksSetting,
    classifierChosen,
    classifyModelSetting,
    classifyVerdict,
    minutesSetting,
    STALLED_MINUTES,
    STOP_MINUTES,
} from "../orchestration/stall-classifier.ts";

/** Pi Pocket's options on a tool definition, beside Pi Durable's own. */
export interface ToolOptions {
    /** Give this tool to every subagent, even one started with a tool list, while its extension runs there. */
    readonly subagents?: "always";
}

// Exclude Agent Teams by name even while it is off; enabling it later must not give nested agents delegation.
const AgentTeams = defineExtension({ name: "pocket-agent-teams" });
// Nor does a subagent ask the person (`ask.ts`): it works for another agent, and nobody reads its chat.
const Ask = defineExtension({ name: "pocket-ask" });
// Nor does it show a card (`surfaces.ts`): nobody reads its chat to tap one.
const Surfaces = defineExtension({ name: "pocket-surfaces" });
// Nor does a subagent reopen its own or parent's transcript (`transcript-recall.ts`).
const TranscriptRecallExt = defineExtension({ name: "pocket-transcript-recall" });

/** Longest subagent answer placed directly into the parent transcript before head+tail clipping. */
import {
    Anchor,
    BACKGROUND,
    courierFor,
    formatSubagentAnswer,
    heldRequest,
    MODEL_FAILED,
    reporterFor,
    subagentRunKey,
    working,
} from "./subagents/reporter.ts";
import {
    allowedModels,
    chosenModel,
    ending,
    guide,
    type HeldSubagentStall,
    keyOf,
    lastActivity,
    MAX_STOPS,
    problemOf,
    same,
    stallWatchFor,
    statusLine,
    type SubagentLoopCheck,
    subagentLoopChecksFor,
    type SubagentVerdictOf,
    subagentVerdictsFor,
    waitingNote,
} from "./subagents/stall-watch.ts";

export {
    formatSubagentAnswer,
    heldRequest,
    MAX_STOPS,
    MODEL_FAILED,
    subagentLoopChecksFor,
    subagentVerdictsFor,
    type HeldSubagentStall,
    type SubagentLoopCheck,
    type SubagentVerdictOf,
};

/** The config key whose change rebuilds this module: the subagent tool's model parameter. */
export const refreshOn = ["subagentModels"];

export default function createSubagents(host: PocketHost, web?: ExtensionWeb) {
    // The guide, for tool search to show where this section never does: when Pi calls subagent through codemode.
    web?.provide({ guide: (model: ModelRef | undefined) => guide(host, model) });

    web?.settings([
        {
            name: "stalledMinutes",
            label: "Stalled after (minutes)",
            description:
                "Marks a quiet subagent stalled and notifies its parent without stopping it.",
            type: "number",
            default: STALLED_MINUTES,
            min: 1,
            max: 10080,
        },
        {
            name: "stopMinutes",
            label: "Stop a stalled call after (minutes)",
            description:
                "Stops a stuck call or run (max 2 times before leaving it to you). 0: never stop.",
            type: "number",
            default: STOP_MINUTES,
            min: 0,
            max: 10080,
        },
        classifyModelSetting(),
        activeLoopChecksSetting(),
    ]);

    const minutes = (name: string, fallback: number) => minutesSetting(web, name, fallback);
    const verdictOf: SubagentVerdictOf = (state) =>
        classifyVerdict(host, web, "subagents", state, STALL_VERDICT_QUESTIONS);
    const loopVerdictOf: SubagentVerdictOf = (state) =>
        classifyVerdict(host, web, "subagents", state, ACTIVE_LOOP_QUESTIONS);

    const stalledMs = () => minutes("stalledMinutes", STALLED_MINUTES);
    const Courier = courierFor(host);
    const Reporter = reporterFor(Courier, host);
    const StallWatch = stallWatchFor(
        Courier,
        host,
        () => ({
            soft: stalledMs(),
            hard: minutes("stopMinutes", STOP_MINUTES),
        }),
        verdictOf,
        () => classifierChosen(host, web),
        () => web?.setting("activeLoopChecks") === true,
        loopVerdictOf,
    );
    // Read as the module is built: the app builds it again when the owner changes the models subagents may use, so the
    // tool offers Pi a model only while some are allowed. Its call checks the list as it is then, whatever it offered.
    const choosing = allowedModels(host).length > 0;
    const base = {
        action: StringEnum(["spawn", "send", "stop", "status"] as const),
        name: opt(str({ description: "Short kebab-case name, for example test-runner." })),
        message: opt(
            str({
                description: "spawn, send: the full brief.",
            }),
        ),
        followUp: opt(bool()),
        thinking: opt(
            StringEnum(host.thinkingLevels, {
                description:
                    "spawn only: its thinking level; left out, yours. One its model lacks becomes the nearest lower one it has, else its lowest.",
            }),
        ),
        tools: opt(
            arr(str(), {
                description: "spawn only: the tool names it may use. Default: yours.",
            }),
        ),
    };
    const offered = obj(
        {
            ...base,
            model: opt(
                str({
                    description:
                        "spawn only: provider/modelId, one on the user's list. Left out: yours; required when yours is not listed.",
                }),
            ),
        },
        { open: true },
    );
    // Without a choice, no model parameter at all. A model passed anyway is still refused.
    const parameters = choosing
        ? offered
        : (obj(base, { open: true }) as unknown as typeof offered);

    const subagent = defineTool({
        name: "subagent",
        description:
            "Hand a review, a second opinion, or a small task to background subagents (bigger work only if you cannot start linked sessions). Actions: spawn (name, message; optional " +
            (choosing
                ? "model, only one on the user's list (left out: yours; you must name one if yours is not listed), "
                : "") +
            "thinking, tools" +
            (choosing ? "" : "; it runs on your model") +
            "), send (name, message; followUp: true queues it after the current answer, else steers), stop (name), " +
            "status (name; all for every one; none for those at work, each with its last activity, and a count of the rest). " +
            "Reports come back by themselves; do not poll.",
        parameters,
        // Every mutating action is idempotent across restarts: stop memoizes its result, and spawn/send key their
        // reporter by `taskId:callId` so a replay returns without duplicating work or stopping newer runs.
        replay: "safe",
        execute: async (args, api, context) => {
            const { action, name, message, followUp } = args;
            const requestedBy = host.requesterOf(api.conversationId);
            const reply = (text: string, conversationId?: ConversationId) => ({
                output: [{ type: "text" as const, text }],
                ...(conversationId === undefined || name === undefined
                    ? {}
                    : {
                          details: {
                              action,
                              name,
                              conversationId,
                              ...(message === undefined ? {} : { message }),
                          },
                      }),
            });
            const registry = (await api.snapshot(SubagentsDoc, api.conversationId, context)) ?? {
                agents: {},
                reporters: {},
            };

            if (action === "status") {
                const names =
                    name === undefined || name === "all" ? Object.keys(registry.agents) : [name];
                const shown: {
                    name: string;
                    record: SubagentRecord;
                    waiting: string;
                    live?: LiveState;
                }[] = [];
                // Without a name, only those at work: a session's finished subagents can be many.
                const rest: Partial<Record<ReturnType<typeof ending>, number>> = {};

                for (const each of names) {
                    const found = Object.hasOwn(registry.agents, each)
                        ? registry.agents[each]
                        : undefined;

                    if (found === undefined) {
                        continue;
                    }

                    const live = await api.snapshot(LiveDoc, found.conversationId, context);
                    const waiting = waitingNote(
                        await api.snapshot(InboxDoc, found.conversationId, context),
                    );

                    if (name === undefined && live?.run === undefined && waiting === "") {
                        rest[ending(found)] = (rest[ending(found)] ?? 0) + 1;
                        continue;
                    }

                    shown.push({ name: each, record: found, waiting, ...(live ? { live } : {}) });
                }

                if (name !== undefined && name !== "all" && shown.length === 0) {
                    return reply(`No subagent named ${name}.`);
                }

                const lastAt = await api.commit(async (tx) => {
                    const found = new Map<string, number | undefined>();

                    for (const each of shown) {
                        if (each.live?.run !== undefined) {
                            found.set(
                                each.name,
                                await lastActivity(tx, each.record.conversationId),
                            );
                        }
                    }

                    return found;
                }, context);
                const now = api.now();
                const lines = shown.map(
                    (each) =>
                        statusLine(
                            each.name,
                            each.record,
                            each.live,
                            host.approvals
                                .forConversation(each.record.conversationId)
                                .map((call) => call.tool),
                            lastAt.get(each.name),
                            now,
                            stalledMs(),
                        ) + each.waiting,
                );
                const counted = Object.entries(rest).map(([how, count]) => `${count} ${how}`);

                if (counted.length > 0) {
                    lines.push(
                        `${lines.length === 0 ? "None at work" : "Not at work"}: ${counted.join(", ")}. status with name "all" lists them.`,
                    );
                }

                return reply(lines.length === 0 ? "No subagents." : lines.join("\n"));
            }

            if (name === undefined || name.trim() === "") {
                return reply(`${action} needs a name.`);
            }

            const agent = Object.hasOwn(registry.agents, name) ? registry.agents[name] : undefined;

            if (action !== "spawn" && agent === undefined) {
                return reply(`No subagent named ${name}.`);
            }

            if (action === "stop") {
                const stopKey = `subagent.stop.${api.callId}`;
                const stoppedBefore = await api.memo<string>(stopKey, context);

                if (stoppedBefore !== undefined) {
                    return reply(stoppedBefore, agent!.conversationId);
                }

                const targetKey = `subagent.stop.target.${api.callId}`;
                let target = await api.memo<{ run: string | null; queued: number[] }>(
                    targetKey,
                    context,
                );

                if (target === undefined) {
                    // Read both LiveDoc and InboxDoc in one commit so a submission moving from inbox to live cannot be missed.
                    const snap = await api.commit(async (tx) => {
                        const live = await tx.doc(LiveDoc, agent!.conversationId);
                        const inbox = await tx.doc(InboxDoc, agent!.conversationId);

                        return {
                            run: subagentRunKey(live.run),
                            queued: inbox.items
                                .filter((item) => item.mode !== "write")
                                .map((item) => Number(item.id)),
                        };
                    }, context);

                    target = await api.memo(targetKey, snap, context);
                }

                const current = await api.commit(async (tx) => {
                    const live = await tx.doc(LiveDoc, agent!.conversationId);
                    const inbox = await tx.doc(InboxDoc, agent!.conversationId);

                    return {
                        run: subagentRunKey(live.run),
                        inputs: live.run?.inputs.map((item) => Number(item)) ?? [],
                        queued: inbox.items
                            .filter((item) => item.mode !== "write")
                            .map((item) => Number(item.id)),
                    };
                }, context);
                const targetQueued = new Set(target.queued);
                const queuedStarted = current.inputs.some((item) => targetQueued.has(item));
                const queuedStillWaiting = current.queued.some((item) => targetQueued.has(item));
                const shouldAbort =
                    (target.run !== null && current.run === target.run) ||
                    queuedStarted ||
                    (current.run === null && queuedStillWaiting);

                if (shouldAbort) {
                    // Its report says the parent stopped it, not a person.
                    await api.commit(async (tx) => {
                        const record = (await tx.doc(SubagentsDoc, api.conversationId)).agents[
                            name
                        ];

                        if (record !== undefined) {
                            record.stoppedBy = "parent";
                        }
                    }, context);
                    await (await api.conversation(agent!.conversationId, context))!.abort(context);
                }

                const done = await api.memo(stopKey, `Stopped ${name}.`, context);

                return reply(done, agent!.conversationId);
            }

            if (message === undefined || message.trim() === "") {
                return reply(`${action} needs a message.`);
            }

            const parent = await api.agent(context);

            // Work goes to a subagent only on a model the owner's list holds, or, with no list, this session's own: one
            // on a model the owner no longer allows (or that a person set there) gets none.
            if (action === "send") {
                const runs = (await api.snapshot(AgentDoc, agent!.conversationId, context))?.model;

                const listed = allowedModels(host);

                // With a list, work goes only to a subagent on a listed model, this session's own included; without
                // one, only to a subagent on this session's own.
                if (listed.length > 0 && runs === undefined) {
                    throw new Error(
                        `${name} has no model, so it cannot be checked against the models the user allows for subagents (${listed.join(", ")}). Do not send it work: start a new subagent, or ask the user.`,
                    );
                }

                if (
                    runs !== undefined &&
                    (listed.length === 0
                        ? !same(runs, parent.model)
                        : !listed.includes(keyOf(runs)))
                ) {
                    throw new Error(
                        listed.length === 0
                            ? `${name} runs on ${keyOf(runs)}, which is neither this session's model nor one the user allows for subagents. Do not send it work: start a new subagent, which runs on this session's model, or ask the user.`
                            : `${name} runs on ${keyOf(runs)}, which is not one of the models the user allows for subagents (${listed.join(", ")}). Do not send it work: start a new subagent, or ask the user.`,
                    );
                }

                if (runs !== undefined && !same(runs, parent.model)) {
                    const problem = await problemOf(host, runs, true);

                    if (problem !== undefined) {
                        throw new Error(
                            `${name} runs on ${keyOf(runs)}, which cannot be used now: ${problem}. Stop and tell the user; do not use another model instead.`,
                        );
                    }
                }
            }

            // Resolve spawn options before the commit, so a refused model fails without side effects.
            const model =
                action === "spawn"
                    ? await chosenModel(host, (args as { model?: unknown }).model, parent.model)
                    : undefined;
            // Tools that wait for a search (`tool-search.ts`) can be asked for too: the subagent is offered them. So can
            // tools that only scripts call (codemode's Only mode): the subagent gets codemode with them.
            const parentTools =
                action === "spawn" && args.tools !== undefined
                    ? [
                          ...new Map(
                              [...parent.tools, ...parent.deferred, ...parent.callable].map(
                                  (tool) => [tool.name, tool],
                              ),
                          ).values(),
                      ]
                    : [];
            const removed = [SubagentTools, AgentTeams, Ask, Surfaces, TranscriptRecallExt];
            // Marked tools this session enables, of the extensions a subagent keeps: a tool it disabled stays out.
            const kept = new Set(
                parent.extensions
                    .filter((extension) => !removed.some((each) => each.name === extension.name))
                    .flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name)),
            );
            const always = parentTools.filter(
                (tool) =>
                    kept.has(tool.name) &&
                    (tool as ToolRegistration & ToolOptions).subagents === "always",
            );
            const tools =
                args.tools === undefined
                    ? undefined
                    : [...new Set(args.tools)].map((tool) => {
                          const found = parentTools.find((each) => each.name === tool);

                          if (found === undefined) {
                              throw new Error(
                                  `Unknown tool ${tool}. Available: ${parentTools.map((each) => each.name).join(", ")}`,
                              );
                          }

                          return found;
                      });

            if (tools !== undefined) {
                for (const tool of always) {
                    if (!tools.some((each) => each.name === tool.name)) {
                        tools.push(tool);
                    }
                }
            }

            const codemode = parentTools.find((tool) => tool.name === "codemode");

            if (
                codemode !== undefined &&
                tools?.some((tool) => tool.callers?.includes("model") === false) === true &&
                !tools.some((tool) => tool.name === codemode.name)
            ) {
                tools.push(codemode);
            }

            // Every tool given that waits for a search, also one this session loaded: the subagent has no search.
            const waiting = (tools ?? []).filter((tool) => tool.deferred === true);
            // The levels are a list, not a tuple, so the schema gives no type; the schema itself checks the value.
            const asked = args.thinking as ModelThinkingLevel | undefined;
            const wanted = asked ?? parent.thinkingLevel ?? "off";
            const notes: string[] = [];
            let thinking: ModelThinkingLevel | undefined;

            // The level wanted; when its model lacks that level, the nearest lower one it has, else its lowest.
            if (action === "spawn" && (asked !== undefined || model !== undefined)) {
                const ref = model ?? parent.model;
                const found =
                    ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);

                thinking = found === undefined ? wanted : levelFor(found, wanted);

                if (thinking !== wanted) {
                    notes.push(`its model has no ${wanted}`);
                }
            }

            // A subagent at work takes a message only at its next boundary: Pi is told when, so it does not take the
            // message as read.
            const atWork =
                action === "send" &&
                (await api.snapshot(LiveDoc, agent!.conversationId, context))?.run !== undefined;
            const reporterKey = `${String(api.taskId)}:${api.callId}`;
            const result = await api.commit(async (tx) => {
                const state = await tx.doc(SubagentsDoc, api.conversationId);
                // Reads first: a commit reads the tables only before it writes one.
                const watched = await working(tx, state.stallWatch);

                if (Object.hasOwn(state.reporters, reporterKey)) {
                    return action === "send"
                        ? `Sent to ${name}.`
                        : `Started ${name}. Its report comes by itself: carry on with your own part, or finish your reply.`;
                }

                if (!host.canSteer?.(api.conversationId, requestedBy)) {
                    throw new Error("A subagent needs someone who can steer here.");
                }

                const held = host.heldBack?.(api.conversationId);

                if (held !== undefined) {
                    throw new Error(held);
                }

                if (action === "spawn") {
                    if (Object.hasOwn(state.agents, name)) {
                        return `${name} already exists; use send.`;
                    }

                    const anchor = await tx.createTask(Anchor, null, BACKGROUND);
                    // Owned by a task of this conversation, so it starts as a copy of this agent.
                    const child = await tx.createConversation({
                        ownership: { kind: "task", taskId: anchor },
                    });

                    // With a tool list, keep a fixed list and this session's choices: the tools it names, and the
                    // marked ones, come from this session's extensions. Without one, the host's defaults, as before.
                    const inherited =
                        tools === undefined
                            ? undefined
                            : (await tx.doc(AgentDoc, child.id)).extensions;
                    const extensions = Array.isArray(inherited)
                        ? inherited
                              .filter((name) => !removed.some((each) => each.name === name))
                              .map((name) => ({ name }))
                        : {
                              ...(inherited?.add === undefined
                                  ? {}
                                  : { add: inherited.add.map((name) => ({ name })) }),
                              remove: [
                                  ...(inherited?.remove ?? []).map((name) => ({ name })),
                                  ...removed,
                              ],
                          };

                    await configure(tx, child.id, {
                        extensions,
                        instructions: `You are the subagent "${name}". You work for another agent, not directly for a person, although a person may open your conversation and talk to you. Answer requests completely but concisely: your final answer is what gets reported back.`,
                        ...(model === undefined ? {} : { model }),
                        ...(thinking === undefined ? {} : { thinkingLevel: thinking }),
                        ...(tools === undefined ? {} : { tools }),
                        ...(waiting.length === 0
                            ? {}
                            : { modelTools: { remove: [], add: waiting } }),
                    });
                    const plan = await tx.doc(PlanDoc, api.conversationId);

                    if (plan.on) {
                        Object.assign(await tx.doc(PlanDoc, child.id), plan);
                    }

                    state.agents[name] = { conversationId: child.id, reported: [] };
                }

                const record = state.agents[name]!;
                const conversationId = record.conversationId;

                // For the subagents bar: what it works on now, and since when.
                record.asked = message.trim().slice(0, 300);
                record.askedAt = api.now();
                delete record.stoppedBy;
                delete record.hiddenAt;

                if (!watched) {
                    state.stallWatch = await tx.createTask(StallWatch, null, BACKGROUND);
                }

                const input = {
                    name,
                    conversationId,
                    message,
                    followUp: action === "send" && followUp === true,
                    ...(requestedBy === undefined ? {} : { requestedBy }),
                };

                state.reporters[reporterKey] = await tx.createTask(Reporter, input, BACKGROUND);

                const reporterKeys = Object.keys(state.reporters);

                if (reporterKeys.length > 64) {
                    for (const oldKey of reporterKeys.slice(0, reporterKeys.length - 64)) {
                        delete state.reporters[oldKey];
                    }
                }

                if (action === "send") {
                    if (!atWork) {
                        return `Sent to ${name}.`;
                    }

                    return followUp === true
                        ? `Queued for ${name}: it is at work, and gets the message only when its current run ends. Until then it works on what it had; status shows what waits.`
                        : `Queued for ${name}: it is at work, and gets the message at its next pause, after its current tool call or when its run ends. status shows what waits.`;
                }

                const runs = model ?? parent.model;
                const on = runs === undefined ? "" : ` on ${keyOf(runs)}`;

                const later =
                    " Its report comes by itself: carry on with your own part, or finish your reply.";

                return notes.length === 0
                    ? `Started ${name}${on}.${later}`
                    : `Started ${name}${on}, thinking at ${thinking}: ${notes.join(", and ")}.${later}`;
            }, context);
            const current = (await api.snapshot(SubagentsDoc, api.conversationId, context))?.agents[
                name
            ];

            return reply(result, current?.conversationId);
        },
    });

    const SubagentTools: Extension = defineExtension({
        name: "pocket-subagents",
        tasks: [Anchor, Reporter, Courier, StallWatch],
        tools: [subagent],
        sections: [section("subagents", ({ agent }) => guide(host, agent.model))],
    });

    return SubagentTools;
}
