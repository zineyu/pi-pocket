/**
 * Subagent report formatting, anchor/reporter durable tasks, and batched courier delivery.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    AssistantEntry,
    type ConversationId,
    defineTask,
    type EntryId,
    InboxDoc,
    LiveDoc,
    type LiveRun,
    type SettledSubmissionRecord,
    type SubmissionId,
    type SubmissionRecord,
    type TaskRuntime,
    type Tx,
} from "@earendil-works/pi-durable";
import {
    HeldDoc,
    InterruptsDoc,
    type PendingReport,
    REPORT_PREFIX,
    STOPPED,
    SubagentsDoc,
} from "../../docs.ts";
import { describe } from "../../kernel/errors.ts";
import { defang } from "../../infra/fence.ts";
import type { PocketHost } from "../../extension-host/host.ts";
import { requestFor, requestPerson, waitOrWithdrawWhenIdle } from "../../conversation/requests.ts";
import { whyUnanswered } from "../../orchestration/subagent-runs.ts";

const MAX_SUBAGENT_REPORT = 6_000;
const SUBAGENT_REPORT_HEAD = 3_000;
const SUBAGENT_REPORT_TAIL = MAX_SUBAGENT_REPORT - SUBAGENT_REPORT_HEAD;

export function textOf(message: AssistantMessage | undefined): string {
    return (message?.content ?? [])
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
}

/** Bound and fence a subagent's answer so verbose replies keep both start and conclusion and stay framed as data. */
export function formatSubagentAnswer(text: string): string {
    const trimmed = text.trim();
    const bounded =
        trimmed.length > MAX_SUBAGENT_REPORT
            ? `${trimmed.slice(0, SUBAGENT_REPORT_HEAD)}\n… (${String(trimmed.length - MAX_SUBAGENT_REPORT)} middle characters omitted: open the subagent transcript for the rest)\n${trimmed.slice(trimmed.length - SUBAGENT_REPORT_TAIL)}`
            : trimmed;

    return `<subagent-report>\n${defang(bounded)}\n</subagent-report>`;
}

/** Stable key identifying one active run, or `null` when idle. */
export function subagentRunKey(run: LiveRun | undefined): string | null {
    if (run === undefined) {
        return null;
    }

    if (run.first !== undefined) {
        return `e:${run.first}`;
    }

    if (run.inputs[0] !== undefined) {
        return `s:${run.inputs[0]}`;
    }

    return `t:${run.taskId}`;
}

/** Why a report says its subagent went idle: its run ended without taking the message, and none will. */
const IDLE = "went idle without taking the message; send it again";

/**
 * A subagent's conversation is owned by an anchor: a background task that finishes at once. Background tasks are a
 * boundary, so the parent's Esc and idle waits do not reach the subagent, while `abort({ background: true })` still does.
 */
export const Anchor = defineTask<null, { phase: "done" }, null>({
    name: "pocket.subagent-anchor",
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
        done: (_anchor, runtime, context) =>
            runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                context,
            ),
    },
    abort: (_anchor, runtime, context) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** `requestedBy`: whom the parent worked for when it sent the message, whose work the subagent's then is. */
type ReporterInput = {
    name: string;
    conversationId: ConversationId;
    message: string;
    followUp: boolean;
    requestedBy?: string;
};
/**
 * "follow": a Stop took the message out of the queue; it goes again as `request` (`key`: its old submission). `held`:
 * a Stop held it, until a person sends or drops it (else an interrupt sends it again at once).
 */
type ReporterState =
    | { phase: "deliver" }
    | { phase: "report"; report?: string; answerId?: EntryId }
    | { phase: "follow"; request: string; key: string; held?: boolean };

/** How a message to a subagent ended: settled, or dropped by a person from the queue a Stop held it in. */
type Settled =
    | SettledSubmissionRecord
    | { status: "unanswered"; reason: "dropped"; detail?: undefined; type?: undefined };

/** What a reporter concludes from a message that a person took out of the queue for good. */
const DROPPED = { status: "unanswered", reason: "dropped" } as const;

/** What a reporter concludes from a message an interrupt took out of the queue and did not send again. */
const STOPPED_AGAIN = { status: "unanswered", reason: "aborted" } as unknown as Settled;

/** How often a reporter looks at a message a Stop held, until it goes again or is dropped. */
const FOLLOW_MS = 3_000;

/** The request id a message a Stop held goes again under (`commands/queue.ts` `#hold`, `interrupt`). */
export function heldRequest(request: string, submission: SubmissionId | number): string {
    return `${request.replace(/(~\d+)+$/, "")}~${String(submission)}`;
}

/** Whether a message a Stop took out of `conversationId`'s queue still waits to go again: held, or being re-queued. */
async function heldAgain(
    runtime: TaskRuntime<ReporterInput, ReporterState, null, object>,
    conversationId: ConversationId,
    key: string,
    context: Context,
): Promise<{ held: boolean; pending: boolean }> {
    const items = (await runtime.snapshot(HeldDoc, conversationId, context))?.items ?? [];
    const interrupts = (await runtime.snapshot(InterruptsDoc, conversationId, context))?.pending;
    const held = items.some((item) => item.key === key);

    return { held, pending: held || Object.keys(interrupts ?? {}).length > 0 };
}

/** Delivers one message to a subagent, waits for the answer, and reports it to the parent, through `Courier`. */
export function reporterFor(
    Courier: CourierTask,
    host: Pick<PocketHost, "notice" | "classifyRunOutcome" | "canSteer" | "heldBack">,
) {
    /**
     * Report how a message ended, or follow it when a Stop held it to go again (`sent`: its submission and request).
     * A stop is no failure: it says who stopped it. The stall watch reported its own stop already.
     */
    const conclude = async (
        reporter: { input: ReporterInput },
        runtime: TaskRuntime<ReporterInput, ReporterState, null, object>,
        context: Context,
        settled: Settled,
        withdrawn: boolean,
        sent: { id: SubmissionId; request: string } | undefined,
    ): Promise<void> => {
        const { name, conversationId } = reporter.input;
        // A failure of its model or provider (a sign-in, a model that is gone, a quota): named, with the model.
        const modelFailed =
            !withdrawn &&
            settled.status === "unanswered" &&
            modelFailure(settled.reason, settled.detail);
        const ran = modelFailed
            ? (await runtime.snapshot(AgentDoc, conversationId, context))?.model
            : undefined;
        const ranOn = ran === undefined ? "" : `${ran.provider}/${ran.modelId}: `;
        const stopped =
            !withdrawn && settled.status === "unanswered" && settled.reason === "aborted";
        // Only a message still in the queue can be held and sent again: one the run took (`entry`) ended with it.
        const queued = (settled as { entry?: unknown }).entry === undefined;
        const again =
            stopped && queued && sent !== undefined
                ? heldRequest(sent.request, sent.id)
                : undefined;
        const waits =
            again === undefined
                ? { held: false, pending: false }
                : await heldAgain(runtime, conversationId, String(sent!.id), context);

        await runtime.commit(async (tx) => {
            const next = (report?: string, answerId?: EntryId) =>
                ({
                    status: "running",
                    checkpoint: {
                        phase: "report",
                        report,
                        ...(answerId === undefined ? {} : { answerId }),
                    },
                }) as const;
            // Reads first: a commit reads the tables only before it writes one.
            const resent =
                again === undefined
                    ? undefined
                    : await tx.submissionByRequest(conversationId, again);

            if (again !== undefined && (waits.pending || resent !== undefined)) {
                // Held until a person acts, which can take long: the parent hears now that its answer comes later.
                if (waits.held && resent === undefined) {
                    await putReports(tx, runtime.conversationId, Courier, [
                        {
                            name,
                            requestedBy: reporter.input.requestedBy,
                            text: `${REPORT_PREFIX}${name} stopped: a person stopped it. Your message waits, held, until a person sends it or drops it; its answer then comes by itself]`,
                        },
                    ]);
                }

                return {
                    status: "running",
                    checkpoint: {
                        phase: "follow",
                        request: again,
                        key: String(sent!.id),
                        ...(waits.held ? { held: true } : {}),
                    },
                } as const;
            }

            const agent = (await tx.doc(SubagentsDoc, runtime.conversationId)).agents[name];

            if (settled.status === "unanswered") {
                const why = withdrawn
                    ? IDLE
                    : settled.reason === "dropped"
                      ? STOPPED
                      : `${ranOn}${whyUnanswered(settled.reason, settled.detail)}`;
                const by = agent?.stoppedBy;

                if (agent !== undefined) {
                    agent.answeredAt = runtime.now();
                    agent.failed = true;
                    agent.error = why;
                }

                if (settled.reason === "dropped") {
                    return next(
                        `${REPORT_PREFIX}${name} stopped: a person stopped it, and took your message out of its queue]`,
                    );
                }

                // A stop by someone known is no failure; the stall watch reported its own already.
                if (stopped && by !== undefined) {
                    return by === "deadline"
                        ? next()
                        : next(
                              `${REPORT_PREFIX}${name} stopped: ${by === "parent" ? "you stopped it" : "a person stopped it"} before it answered]`,
                          );
                }

                // Pi may be waiting for its answer, and is told none comes. One its model failed tells Pi to stop and
                // tell its person, not to try again on another model.
                return next(
                    `${REPORT_PREFIX}${name} failed: ${why}]${modelFailed ? ` ${MODEL_FAILED}` : ""}`,
                );
            }

            if (settled.type !== "input") {
                return next();
            }

            if (agent === undefined || agent.reported.includes(settled.answer)) {
                return next();
            }

            agent.reported.push(settled.answer);

            if (agent.reported.length > 200) {
                agent.reported.splice(0, agent.reported.length - 200);
            }

            agent.answeredAt = runtime.now();
            agent.failed = false;
            delete agent.error;
            // It answered: the stall watch may stop its work again.
            delete agent.stops;
            const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0] as
                AssistantMessage | undefined;

            return next(
                `${REPORT_PREFIX}${name} answered, no reply needed] ${formatSubagentAnswer(textOf(answer))}`,
                answer?.stopReason === "stop" ? settled.answer : undefined,
            );
        }, context);

        // The people in the session see it at once, as well as in its report.
        if (modelFailed && settled.status === "unanswered") {
            host.notice(
                "warning",
                `Subagent ${name} failed: ${ranOn}${whyUnanswered(settled.reason, settled.detail)}. Pi was told to stop and tell you, not to switch models.`,
                runtime.conversationId,
            );
        }
    };

    return defineTask<ReporterInput, ReporterState, null>({
        name: "pocket.subagent-reporter",
        version: 1,
        initial: () => ({ phase: "deliver" }),
        phases: {
            deliver: async (reporter, runtime, context) => {
                const { conversationId, message, followUp, requestedBy } = reporter.input;
                const subagent = (await runtime.conversation(conversationId, context))!;
                const request = {
                    type: "input",
                    content: message,
                    whenBusy: followUp ? "followUp" : "steer",
                } as const;

                if (
                    requestedBy === undefined ||
                    !host.canSteer?.(runtime.conversationId, requestedBy)
                ) {
                    return runtime.commit(
                        () => ({ status: "terminal", outcome: { status: "aborted" } }),
                        context,
                    );
                }

                const requestId = requestFor(requestedBy, `subagent-${reporter.id}`);
                let existing: SubmissionRecord | undefined;

                await runtime.commit(async (tx) => {
                    existing = await tx.submissionByRequest(conversationId, requestId);

                    return undefined;
                }, context);

                // A spend limit blocks new work, never the collection of an answer for work already submitted.
                if (
                    existing === undefined &&
                    host.heldBack?.(runtime.conversationId) !== undefined
                ) {
                    return runtime.commit(
                        () => ({ status: "terminal", outcome: { status: "aborted" } }),
                        context,
                    );
                }

                const submission = await subagent.submit({ ...request, requestId }, context);
                const { settled, withdrawn } = await waitOrWithdrawWhenIdle(
                    await runtime.watchDoc(LiveDoc, conversationId, context),
                    submission,
                    context,
                );

                await conclude(reporter, runtime, context, settled, withdrawn, {
                    id: submission.id,
                    request: requestId,
                });
            },
            // A message a person's Stop took from the subagent's queue, to go again later under the next request id
            // (`commands.ts`): followed to its answer, which is reported as any other. Dropped, it is reported so.
            follow: async (reporter, runtime, context) => {
                const checkpoint = reporter.state.checkpoint as Extract<
                    ReporterState,
                    { phase: "follow" }
                >;
                const child = reporter.input.conversationId;
                const signals = [runtime.signal, context.abortSignal].filter(
                    (signal): signal is AbortSignal => signal !== undefined,
                );

                let held = checkpoint.held === true;

                for (;;) {
                    let found: SubmissionRecord | undefined;

                    await runtime.commit(async (tx) => {
                        found = await tx.submissionByRequest(child, checkpoint.request);

                        return undefined;
                    }, context);

                    const record = found as SubmissionRecord | undefined;

                    if (record?.status === "done" || record?.status === "unanswered") {
                        return conclude(reporter, runtime, context, record as never, false, {
                            id: record.id,
                            request: checkpoint.request,
                        });
                    }

                    const now = await heldAgain(runtime, child, checkpoint.key, context);

                    held ||= now.held;

                    // Gone: a person dropped what was held; an interrupt that sent nothing again stopped it.
                    if (record === undefined && !now.pending) {
                        return conclude(
                            reporter,
                            runtime,
                            context,
                            held ? DROPPED : STOPPED_AGAIN,
                            false,
                            undefined,
                        );
                    }

                    await pause(FOLLOW_MS, AbortSignal.any(signals));
                }
            },
            // The report waits with the others for the courier, which this starts when none is at work. A batch still in the
            // parent's queue takes it too: it is taken back out, and goes again with this one, so the queue holds one
            // message of reports, with all of them.
            report: async (reporter, runtime, context) => {
                const checkpoint = reporter.state.checkpoint;
                let label: string | undefined;

                if (!host.canSteer?.(runtime.conversationId, reporter.input.requestedBy)) {
                    return runtime.commit(
                        () => ({ status: "terminal", outcome: { status: "aborted" } }),
                        context,
                    );
                }

                if (checkpoint.answerId !== undefined && host.classifyRunOutcome !== undefined) {
                    let answer: AssistantMessage | undefined;

                    await runtime.commit(async (tx) => {
                        const entry = await tx.entry(AssistantEntry, checkpoint.answerId!);

                        answer = entry?.model?.[0] as AssistantMessage | undefined;

                        return undefined;
                    }, context);

                    try {
                        if (!host.canSteer?.(runtime.conversationId, reporter.input.requestedBy)) {
                            return runtime.commit(
                                () => ({ status: "terminal", outcome: { status: "aborted" } }),
                                context,
                            );
                        }

                        label = await host.classifyRunOutcome(
                            reporter.input.conversationId,
                            checkpoint.answerId,
                            textOf(answer),
                        );
                    } catch {
                        // A verdict must never prevent the original report from reaching the parent.
                    }
                }

                return runtime.commit(async (tx) => {
                    const report = checkpoint.report;

                    // Before 0.12 a reporter sent its report itself, under this request: one stopped by a restart (an
                    // upgrade) after sending it, and before it ended, has nothing left to send.
                    const sentBefore =
                        report !== undefined &&
                        (await tx.submissionByRequest(
                            runtime.conversationId,
                            `subagent-report:${reporter.id}`,
                        )) !== undefined;

                    if (report !== undefined && !sentBefore) {
                        await putReports(tx, runtime.conversationId, Courier, [
                            {
                                name: reporter.input.name,
                                requestedBy: reporter.input.requestedBy,
                                text: `${report}${label === undefined ? "" : `\nReported outcome (Run outcomes classifier; not proof of success): ${label}.`}`,
                            },
                        ]);
                    }

                    return { status: "terminal", outcome: { status: "completed", result: null } };
                }, context);
            },
        },
        abort: (_reporter, runtime, context) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });
}

/** Tasks of a conversation that run beside its work: its Esc and idle waits do not reach them. */
export const BACKGROUND = { ownership: { kind: "conversation" }, background: true } as const;

/**
 * What a provider says when the model or its account is the problem (a sign-in, a model that is gone or refused, a
 * quota or rate limit, an overload), not the request: a context that will not fit, say, is Pi's to work around.
 */
const PROVIDER_TROUBLE =
    /oauth|sign.?in|auth|api.?key|unauthori[sz]ed|forbidden|permission|\b(401|402|403|404|429|503|529)\b|not found|does not exist|no such model|not available|not configured|unsupported model|quota|rate.?limit|insufficient|billing|credit|usage limit|overloaded/i;

/** Whether a run ended unanswered because of its model or provider: no model to use, or the provider's trouble. */
function modelFailure(reason: string, detail: unknown): boolean {
    return (
        reason === "no_model" ||
        (reason === "model_error" && typeof detail === "string" && PROVIDER_TROUBLE.test(detail))
    );
}

/** What a report of a subagent its model failed tells Pi, after why. */
export const MODEL_FAILED =
    "Its model or provider failed. Do not start it again on another model, and do not work around it: stop, and tell the user what failed and why. Only the user chooses models, and signs in again.";

/** The submission of the batch `request`, while it waits in `conversationId`'s queue; undefined once it has left. */
async function queuedBatch(
    tx: Tx,
    conversationId: ConversationId,
    request: string | undefined,
): Promise<SubmissionId | undefined> {
    if (request === undefined) {
        return undefined;
    }

    const record = await tx.submissionByRequest(conversationId, request);

    return record?.status === "queued" ? record.id : undefined;
}

/** Take a waiting batch back out of the queue, as withdrawing it does, to send its reports again with more. */
async function unqueue(tx: Tx, conversationId: ConversationId, id: SubmissionId): Promise<void> {
    const items = (await tx.doc(InboxDoc, conversationId)).items;
    const index = items.findIndex((item) => item.id === id);

    if (index !== -1) {
        items.splice(index, 1);
    }

    tx.settleSubmission(id, { status: "unanswered", reason: "merged" });
}

/**
 * Add reports for the parent: they wait with the others for the courier, which this starts when none is at work. A
 * batch still in the parent's queue takes them too: it is taken back out, and goes again with these, so the queue holds
 * one message of reports, with all of them. Reads come first in it: call it before the commit writes a table.
 */
export async function putReports(
    tx: Tx,
    id: ConversationId,
    Courier: CourierTask,
    reports: readonly PendingReport[],
): Promise<void> {
    const state = await tx.doc(SubagentsDoc, id);
    const queued = await queuedBatch(tx, id, state.sending?.request);
    const idle = !(await working(tx, state.courier));
    const taken = queued === undefined ? [] : (state.sending?.reports ?? []);

    if (queued !== undefined) {
        await unqueue(tx, id, queued);
        delete state.sending;
    }

    // Assigned whole: a document keeps its own copy of what is assigned to it.
    state.outbox = [...taken, ...(state.outbox ?? []), ...reports];

    if (idle) {
        state.courier = await tx.createTask(Courier, null, BACKGROUND);
    }
}

/** Whether a task is there and can still take reports. */
export async function working(tx: Tx, task: number | undefined): Promise<boolean> {
    if (task === undefined) {
        return false;
    }

    const status = (await tx.task(task as never))?.state.status;

    // One completing has taken its last reports already. A sleeping one (the stall watch between its looks) is there.
    return (
        status === "pending" ||
        status === "running" ||
        status === "waiting" ||
        status === "sleeping"
    );
}

/** Wait until the submission `id` has left `conversationId`'s queue: placed, withdrawn, or aborted. */
async function leftQueue(
    runtime: TaskRuntime<null, CourierState, null, object>,
    conversationId: ConversationId,
    id: SubmissionId,
    context: Context,
): Promise<void> {
    const queued = (value: { items?: readonly { id: SubmissionId }[] } | null) =>
        (value?.items ?? []).some((item) => item.id === id);
    const watch = await runtime.watchDoc(InboxDoc, conversationId, context);

    if (watch === undefined || !queued(watch.value)) {
        await watch?.stop();

        return;
    }

    try {
        await new Promise<void>((resolve, reject) => {
            watch.start(async (call) => {
                if (call.kind === "value" && !queued(call.value)) {
                    resolve();
                }
            });
            // The watch ends with the invocation (a restart, say): the phase runs again then.
            void watch.closed.then(() => reject(new Error("The queue's watch ended")), reject);
        });
    } finally {
        await watch.stop();
    }
}

/**
 * `batch` and `text`: where an earlier build kept the batch, for a courier it left in "send". "hold": a spend limit
 * holds the reports back.
 */
type CourierState =
    | { phase: "gather" }
    | { phase: "next" }
    | { phase: "hold" }
    | { phase: "send"; batch?: number; text?: string };

/** What the courier asks Pi Pocket about spend limits. */
export type Limits = Pick<PocketHost, "heldBack" | "onLimitsChanged" | "notice" | "canSteer">;

export type CourierTask = ReturnType<typeof courierFor>;

/**
 * How long reports a limit holds back wait before the courier looks again, at most: a changed limit wakes it at once,
 * and this catches the rest (someone else, with spend left, now pays there).
 */
const HOLD_MS = 30_000;

/** How long a courier that met something unexpected waits before it tries again. */
const RETRY_MS = 5_000;

/**
 * What became of the batch a courier took (`state.sending`), from its submission, settled in `state`: kept while it is
 * still to send or waits in the parent's queue; gone once Pi has it. Taken out of the queue before Pi had it, it is
 * gone if a person did that (the queue's ×, or Stop, which mark it `discarded`), and otherwise (a spend limit's stop, a
 * new context) its reports wait again, first.
 */
function settleBatch(
    state: { outbox?: PendingReport[]; sending?: { reports: PendingReport[]; discarded?: true } },
    record: SubmissionRecord | undefined,
): void {
    const sending = state.sending;

    if (sending === undefined || record === undefined || record.status === "queued") {
        return;
    }

    if (
        record.status === "unanswered" &&
        record.entry === undefined &&
        sending.discarded !== true
    ) {
        state.outbox = [...sending.reports, ...(state.outbox ?? [])];
    }

    delete state.sending;
}

/** How long a courier waits, for a parent that is idle, for more reports to go with the first. */
const GATHER_MS = 2_000;

/** Wait `ms`, or until `signal` ends the wait, as Pi Durable's own waits do. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();

    return new Promise((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };

        const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
        }, ms);

        signal.addEventListener("abort", stop, { once: true });
    });
}

/**
 * Takes all the reports waiting and sends them to the parent as one message, to steer it at its next pause, or to wake
 * it when it is idle, after a moment for others. It sends the next ones only once that message has left the parent's
 * queue, so the queue holds one at a time; reports that arrive meanwhile join it there, or go in the next. It ends
 * when none are waiting. The batch it took stays in `sending` until it has left the queue, so a courier that stops
 * early loses none: the next sends it, once. While the parent's session, or whoever pays there, is past a spend limit,
 * the reports wait (saying why, in `held`) rather than start a turn nobody may pay for, and go once the limit is raised.
 */
export function courierFor(limits: Limits) {
    // A server older than this module has neither: extension modules reload into the running server, while the
    // server's own part waits for a restart. Then nothing is held back, as before limits held reports.
    const { heldBack, onLimitsChanged } = limits as Partial<Limits>;
    const heldFor = (id: ConversationId) =>
        typeof heldBack === "function" ? heldBack(id) : undefined;

    const whenLimitsChange = (listener: () => void) =>
        typeof onLimitsChanged === "function" ? onLimitsChanged(listener) : () => {};

    // Couriers that said so already: a courier that keeps meeting a problem says it once.
    const told = new Set<string>();

    /**
     * Run a phase; if it meets something unexpected, say so once, wait, and start over from "gather" rather than end with the
     * reports left waiting (the next courier starts only with the next report). A fixed module reloads into the running
     * server, and the courier carries on with it.
     */
    const orRetry = async (
        courier: { id: string | number },
        runtime: TaskRuntime<null, CourierState, null, object>,
        context: Context,
        phase: () => Promise<void>,
    ) => {
        const signals = [runtime.signal, context.abortSignal].filter(
            (signal): signal is AbortSignal => signal !== undefined,
        );

        try {
            await phase();
        } catch (error) {
            if (signals.some((signal) => signal.aborted)) {
                throw error;
            }

            if (!told.has(String(courier.id))) {
                told.add(String(courier.id));
                limits.notice?.("warning", `Subagents' reports wait: ${describe(error)}`);
            }

            await pause(RETRY_MS, AbortSignal.any(signals));
            // From "gather", not the phase that failed: committing the same step again is no progress, which faults.
            await runtime.commit(
                () => ({ status: "running", checkpoint: { phase: "gather" } }),
                context,
            );
        }
    };

    return defineTask<null, CourierState, null>({
        name: "pocket.subagent-courier",
        version: 1,
        initial: () => ({ phase: "gather" }),
        phases: {
            // A parent that is idle would start a turn for the first report alone: subagents started together often finish
            // a moment apart, so it waits that moment for theirs. A busy parent takes the batch at its next pause, and
            // reports that come meanwhile join it in its queue.
            gather: async (_courier, runtime, context) => {
                const live = await runtime.snapshot(LiveDoc, runtime.conversationId, context);

                if (live?.run === undefined) {
                    // Ended by the invocation's signal, or the phase's own, as Pi Durable's waits are.
                    const signals = [runtime.signal, context.abortSignal].filter(
                        (signal): signal is AbortSignal => signal !== undefined,
                    );

                    await pause(GATHER_MS, AbortSignal.any(signals));
                }

                await runtime.commit(
                    () => ({ status: "running", checkpoint: { phase: "next" } }),
                    context,
                );
            },
            next: (courier, runtime, context) =>
                orRetry(courier, runtime, context, async () => {
                    await runtime.commit(async (tx) => {
                        const state = await tx.doc(SubagentsDoc, runtime.conversationId);
                        // Reads first: a commit reads the tables only before it writes one.
                        const record =
                            state.sending === undefined
                                ? undefined
                                : await tx.submissionByRequest(
                                      runtime.conversationId,
                                      state.sending.request,
                                  );

                        delete state.delivering;

                        // A batch an earlier courier sent that still waits in Pi's queue: see it leave first. It is
                        // Pi's already, whatever the limits say now.
                        if (record?.status === "queued") {
                            return { status: "running", checkpoint: { phase: "send" } };
                        }

                        settleBatch(state, record);

                        if (state.outbox?.length) {
                            state.outbox = state.outbox.filter((item) =>
                                limits.canSteer?.(runtime.conversationId, item.requestedBy),
                            );
                        }

                        if (state.sending === undefined && (state.outbox ?? []).length === 0) {
                            delete state.courier;
                            delete state.held;

                            return {
                                status: "terminal",
                                outcome: { status: "completed", result: null },
                            };
                        }

                        // Past a spend limit, the parent may start no turn for them: they wait, and say why.
                        const held = heldFor(runtime.conversationId);

                        if (held !== undefined) {
                            if (state.held !== held) {
                                state.held = held;
                            }

                            return { status: "running", checkpoint: { phase: "hold" } };
                        }

                        delete state.held;

                        // A batch taken and not sent yet goes first, under its own id.
                        if (state.sending === undefined) {
                            const outbox = state.outbox!;
                            const by = outbox[0]!.requestedBy!;
                            const reports = outbox.filter((item) => item.requestedBy === by);
                            const batch = (state.batches ?? 0) + 1;

                            state.batches = batch;
                            state.outbox = outbox.filter((item) => item.requestedBy !== by);
                            state.sending = {
                                request: requestFor(by, `subagent-reports-${courier.id}-${batch}`),
                                reports,
                            };
                        }

                        return { status: "running", checkpoint: { phase: "send" } };
                    }, context);
                }),
            // Until a limit changes (the owner raised it) or a while passes, then look again.
            hold: async (_courier, runtime, context) => {
                const signals = [runtime.signal, context.abortSignal].filter(
                    (signal): signal is AbortSignal => signal !== undefined,
                );
                const changed = new AbortController();
                const stop = whenLimitsChange(() => changed.abort());

                try {
                    await pause(HOLD_MS, AbortSignal.any([...signals, changed.signal]));
                } catch (error) {
                    // A changed limit ends the wait early; anything else (the task stopping) is the task's to handle.
                    if (!changed.signal.aborted) {
                        throw error;
                    }
                } finally {
                    stop();
                }

                await runtime.commit(
                    () => ({ status: "running", checkpoint: { phase: "next" } }),
                    context,
                );
            },
            send: (courier, runtime, context) =>
                orRetry(courier, runtime, context, async () => {
                    const checkpoint = courier.state.checkpoint as Extract<
                        CourierState,
                        { phase: "send" }
                    >;
                    const parentId = runtime.conversationId;
                    const sending =
                        checkpoint.text === undefined
                            ? (await runtime.snapshot(SubagentsDoc, parentId, context))?.sending
                            : {
                                  request: `subagent-reports:${courier.id}:${checkpoint.batch}`,
                                  reports: [{ name: "", text: checkpoint.text }],
                              };

                    if (sending !== undefined) {
                        const parent = (await runtime.conversation(parentId, context))!;
                        const by = requestPerson(sending.request)?.userId;

                        if (!limits.canSteer?.(parentId, by)) {
                            return runtime.commit(async (tx) => {
                                const state = await tx.doc(SubagentsDoc, parentId);

                                if (state.sending?.request === sending.request) {
                                    const queued = await queuedBatch(tx, parentId, sending.request);

                                    if (queued !== undefined) {
                                        await unqueue(tx, parentId, queued);
                                    }

                                    delete state.sending;
                                }

                                return { status: "running", checkpoint: { phase: "next" } };
                            }, context);
                        }

                        // Under its own id: a batch sent before is not sent again, and its submission is what it was.
                        const submission = await parent.submit(
                            {
                                type: "input",
                                content: sending.reports.map((report) => report.text).join("\n\n"),
                                whenBusy: "steer",
                                requestId: sending.request,
                            },
                            context,
                        );

                        await leftQueue(runtime, parentId, submission.id, context);
                    }

                    await runtime.commit(async (tx) => {
                        const state = await tx.doc(SubagentsDoc, parentId);
                        // Reads first: a commit reads the tables only before it writes one.
                        const record =
                            sending === undefined
                                ? undefined
                                : await tx.submissionByRequest(parentId, sending.request);

                        if (
                            state.sending !== undefined &&
                            state.sending.request === sending?.request
                        ) {
                            settleBatch(state, record);
                        }

                        delete state.delivering;

                        return { status: "running", checkpoint: { phase: "next" } };
                    }, context);
                }),
        },
        // Stopped with its conversation: what waits, and the batch it took, stay for the next courier.
        abort: (_courier, runtime, context) =>
            runtime.commit(async (tx) => {
                delete (await tx.doc(SubagentsDoc, runtime.conversationId)).courier;

                return { status: "terminal", outcome: { status: "aborted" } };
            }, context),
    });
}
