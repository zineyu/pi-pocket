/**
 * Run-end report delivery, retry queue, and startup sweep for `LinkedSessions`.
 */
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type Conversation,
    type ConversationId,
    type Harness,
    InboxDoc,
    LiveDoc,
    type SubmissionId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { AppEventBus } from "../../kernel/app-events.ts";
import type { User } from "../../kernel/config.ts";
import type { RequestActor } from "../../extension-host/request.ts";
import {
    type BackgroundTask,
    RunFailureDoc,
    type RunStop,
    type SessionMeta,
    SessionsDoc,
} from "../../docs.ts";
import { LinkedSessionCallsDoc } from "../linked-session-doc.ts";
import { AppError, describe } from "../../kernel/errors.ts";
import { requestFor, requestPerson } from "../../conversation/requests.ts";
import { afterStops } from "../../conversation/resend.ts";
import { worktreeReportFacts } from "../../workspace/worktrees/index.ts";
import type { WorktreeRuntime } from "../../workspace/worktrees/runtime.ts";
import {
    callKey,
    endOf,
    MAX_REPORT,
    MAX_SWEPT,
    MAX_WITHDRAWN,
    OWED_RETRY_MS,
    recentRuns,
    REPORT_HEAD,
    REPORT_TAIL,
    type RunEnd,
    type RunEntries,
    type StartSettings,
    stoppedWords,
    SWEEP_MS,
} from "./core.ts";

const context = BACKGROUND_CONTEXT;

export interface LinkedSessionsDeliveryDeps {
    readonly worktreeRuntime?: WorktreeRuntime;
    readonly background: {
        list(id: ConversationId): Promise<readonly BackgroundTask[]>;
    };
    readonly commands: {
        gate(tx: Tx, id: ConversationId): Promise<void>;
    };
    readonly events: Pick<AppEventBus, "on">;
    readonly harness: Pick<Harness, "commit" | "snapshot">;
    readonly spend: {
        check(user: User, id: ConversationId): void;
        heldBack(id: ConversationId, requestedBy?: string): string | undefined;
        onLimitsChanged(listener: () => void): () => void;
    };
    classifyRunOutcome(
        id: ConversationId,
        answerId: number,
        answer: string,
    ): Promise<string | undefined>;
    conversation(id: ConversationId): Promise<Conversation>;
    endedBy(id: ConversationId): { at: number; settled: ReadonlySet<number> } | undefined;
    inboxCount(id: ConversationId): number;
    isBusy(id: ConversationId): boolean;
    isClosingError(error: unknown): boolean;
    log(line: string): void;
    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void;
    now(): number;
    requireActiveSession(id: ConversationId): void;
    runFailure(id: ConversationId): string | undefined;
    runStop(id: ConversationId): RunStop | undefined;
    scheduleRoom(id: ConversationId): void;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    sessions(): readonly {
        id: number;
        updatedAt: number;
        archived?: boolean;
        busy?: boolean;
        linkedFrom?: { id: number; by?: string };
    }[];
    activeOwner(id: ConversationId, userId?: string): User | undefined;
}

export type DeliverLinkedMessage = (
    source: ConversationId,
    target: ConversationId,
    user: User,
    message: string,
    steer: boolean,
    token: string,
    record?: () => Promise<void>,
    actor?: RequestActor,
    approved?: StartSettings,
    ended?: "done" | "failed" | { stopped: string },
    outcomeLabel?: string,
    note?: string,
    fast?: { skipExistingCheck?: boolean; replyTo?: string },
) => Promise<void>;

export class LinkedSessionsDelivery {
    readonly #app: LinkedSessionsDeliveryDeps;
    readonly #person: (source: ConversationId, by?: string) => User;
    readonly #jobsLine: (id: ConversationId) => Promise<string>;
    readonly #recordChanged: (source: ConversationId, path: string) => void;
    readonly #deliver: DeliverLinkedMessage;
    readonly #owed = new Map<string, { id: ConversationId; lead: ConversationId; end: RunEnd }>();
    #retrying = false;
    #again = false;

    constructor(
        app: LinkedSessionsDeliveryDeps,
        person: (source: ConversationId, by?: string) => User,
        jobsLine: (id: ConversationId) => Promise<string>,
        recordChanged: (source: ConversationId, path: string) => void,
        deliver: DeliverLinkedMessage,
    ) {
        this.#app = app;
        this.#person = person;
        this.#jobsLine = jobsLine;
        this.#recordChanged = recordChanged;
        this.#deliver = deliver;
    }

    watch(): () => void {
        const app = this.#app;
        const offEnded = app.events.on("run.ended", (run) => {
            const id = run.conversationId as unknown as ConversationId;
            const lead = run.conversationId === run.session ? this.reportsTo(id) : undefined;

            // The lead's own stop gets no report: its result said it all.
            if (lead === undefined || run.stop?.by === "lead") {
                return;
            }

            // Capture the settled inputs synchronously from `#endedBy` (recorded before `run.ended` emitted) so a fast
            // following run cannot overwrite them before `#ended` runs.
            const settled = app.endedBy(id)?.settled;

            return this.#ended(id, lead, run.outcome, run.failure, run.stop, settled)
                .then(async (found) => {
                    if (found !== undefined) {
                        await this.#report(id, lead, found.end, found).catch((error: unknown) =>
                            this.#refused(id, lead, run.outcome, error, found.end),
                        );
                    }
                })
                .catch((error: unknown) => this.#refused(id, lead, run.outcome, error));
        });

        const retry = () => {
            void this.#retryOwed();
        };

        const offLimits = app.spend.onLimitsChanged(retry);
        const timer = setInterval(retry, OWED_RETRY_MS);

        timer.unref();

        return () => {
            offEnded();
            offLimits();
            clearInterval(timer);
        };
    }

    /**
     * At start, after the harness resumes: send the reports of recent runs of idle linked sessions that their lead does
     * not have (a crash came between a run's end and its report, or a restart while it was owed).
     */
    async sweep(): Promise<void> {
        await this.#sweep();
    }

    /** The lead that takes `id`'s run-end reports now: none when it has no lead, or the lead is gone, archived, or off. */
    reportsTo(id: ConversationId): ConversationId | undefined {
        const lead = this.#app.sessionMeta(id)?.linkedFrom?.id as ConversationId | undefined;
        const meta = lead === undefined ? undefined : this.#app.sessionMeta(lead);

        // A lead removed from the app (`session-cleanup.ts`) has no entry: it takes no reports, as an archived one.
        return meta === undefined || meta.archived === true || meta.linkedReports === false
            ? undefined
            : lead;
    }

    /**
     * What `id`'s run that just ended left for its report: its answer when done, whether `lead` already has it, and the
     * entry that names the run. The inputs its last commit settled (`settled`) say which they are, so a run that starts
     * next changes nothing; without them, the transcript says.
     */
    async #ended(
        id: ConversationId,
        lead: ConversationId,
        outcome: RunEnd["outcome"],
        failure: string | undefined,
        stop: RunStop | undefined,
        settled: ReadonlySet<number> | undefined,
    ): Promise<{ end: RunEnd; sent: boolean; answer: AssistantMessage | undefined } | undefined> {
        const user = this.#person(id);

        return this.#app.harness.commit(async (tx) => {
            let run: RunEntries | undefined;

            for (const each of [...(settled ?? [])].sort((a, b) => b - a)) {
                const record = await tx.submission(each as never);

                if (
                    record?.type === "continue" ||
                    (record?.type === "input" && record.entry !== undefined)
                ) {
                    run = {
                        ...(record.entry === undefined ? {} : { input: Number(record.entry) }),
                        ...(record.status === "done" ? { answer: Number(record.answer) } : {}),
                    };
                    break;
                }
            }

            run ??= (await recentRuns(tx, id, 0, 1))[0] ?? {};

            const latest = await tx.latestEntryId(id);

            if (latest === undefined) {
                return undefined;
            }

            const end = endOf(run, outcome, failure, stop, Number(latest), false);

            if (end === undefined) {
                return undefined;
            }

            const sent = await this.#sentIn(tx, id, lead, user.id, end);
            const answer =
                sent || end.answer === undefined
                    ? undefined
                    : ((await tx.entry(end.answer as never))?.model?.[0] as
                          AssistantMessage | undefined);

            return { end, sent, answer };
        }, context);
    }

    /**
     * For the sweep: the reports of `id`'s newest completed runs of the last day that `lead` does not have yet, oldest
     * first. While a run is in flight (`live.run`), only earlier completed runs are checked; if the newest run was
     * stopped by its lead, that run alone is skipped while earlier missed runs still report.
     */
    async #swept(
        id: ConversationId,
        lead: ConversationId,
        failure: string | undefined,
        stop: RunStop | undefined,
    ): Promise<RunEnd[]> {
        const app = this.#app;
        const user = this.#person(id);

        return app.harness.commit(async (tx) => {
            const latest = await tx.latestEntryId(id);

            if (latest === undefined) {
                return [];
            }

            const live = await tx.doc(LiveDoc, id);
            const suppressed = new Set((await tx.doc(RunFailureDoc, id)).suppressed ?? []);
            const activeFirst = live.run === undefined ? undefined : Number(live.run.first ?? 0);
            const runs = await recentRuns(tx, id, app.now() - SWEEP_MS, MAX_SWEPT);
            const ends = runs.flatMap((run, at) => {
                // Skip the in-flight run (its own `run.ended` will report it), but still check earlier completed runs.
                if (live.run !== undefined) {
                    if (
                        run.input === undefined ||
                        (activeFirst !== undefined && run.input >= activeFirst)
                    ) {
                        return [];
                    }

                    const end = endOf(run, undefined, undefined, undefined, Number(latest), false);

                    if (
                        end === undefined ||
                        (end.outcome === "aborted" && suppressed.has(end.anchor))
                    ) {
                        return [];
                    }

                    return [end];
                }

                // Skip only the lead-stopped newest run; earlier runs before it still report if missed.
                if (at === 0 && stop?.by === "lead") {
                    return [];
                }

                const end =
                    at === 0
                        ? endOf(
                              run,
                              failure !== undefined
                                  ? "failed"
                                  : stop !== undefined
                                    ? "aborted"
                                    : undefined,
                              failure,
                              stop,
                              Number(latest),
                              true,
                          )
                        : endOf(run, undefined, undefined, undefined, Number(latest), false);

                if (
                    end === undefined ||
                    (end.outcome === "aborted" && suppressed.has(end.anchor))
                ) {
                    return [];
                }

                return [end];
            });
            const missing: RunEnd[] = [];

            for (const end of ends) {
                if (await this.#sentIn(tx, id, lead, user.id, end)) {
                    continue;
                }

                missing.unshift(end);
            }

            return missing;
        }, context);
    }

    /** Whether `lead` has `id`'s report `end` already in `tx`: under its key, or (`latest`) the key before 0.33.0. */
    async #sentIn(
        tx: Tx,
        id: ConversationId,
        lead: ConversationId,
        userId: string,
        end: RunEnd,
    ): Promise<boolean> {
        const keys = [
            `run-end:${end.outcome}:${String(end.anchor)}`,
            ...(end.latest === undefined ? [] : [`run-end:${end.outcome}:${String(end.latest)}`]),
        ];

        for (const key of keys) {
            if (
                (await tx.submissionByRequest(lead, requestFor(userId, callKey(id, key)))) !==
                undefined
            ) {
                return true;
            }
        }

        return false;
    }

    /**
     * Withdraw `lead`'s messages that wait in the queue of `id`, idle after a failed run, for the report of that run
     * (`anchor`). Pi Durable keeps a failed run's queue until the next input, so they would wait there, and come back
     * with the work the lead sends again. How many in all for this report: the count is kept with the withdrawal, so a
     * report tried again (after a 409 or a restart) still names the messages an earlier try withdrew.
     */
    async #unstrand(id: ConversationId, lead: ConversationId, anchor: number): Promise<number> {
        return this.#app.harness.commit(async (tx) => {
            const record = await tx.doc(RunFailureDoc, id);
            const key = String(anchor);
            const before = record.withdrawn?.[key] ?? 0;
            const live = await tx.doc(LiveDoc, id);

            // Only while the failed run is the newest and nothing runs: an input since then took the queue with it.
            if (live.run !== undefined || live.runFailure === undefined) {
                return before;
            }

            const inbox = await tx.doc(InboxDoc, id);
            const calls = (await tx.doc(LinkedSessionCallsDoc, lead)).items;
            const taken = new Set<SubmissionId>();

            for (const item of inbox.items) {
                const requestId =
                    item.mode === "write" ? undefined : (await tx.submission(item.id))?.requestId;
                // A message held by a Stop and sent again carries `~<id>` (`commands/queue.ts`).
                const token = /^p:[^:]+:(.+?)(?:~\d+)*$/.exec(requestId ?? "")?.[1];

                if (token !== undefined && calls[token]?.conversationId === Number(id)) {
                    taken.add(item.id);
                }
            }

            if (taken.size === 0) {
                return before;
            }

            inbox.items = inbox.items.filter((item) => !taken.has(item.id));

            for (const item of taken) {
                tx.settleSubmission(item, { status: "unanswered", reason: "aborted" });
            }

            const kept = Object.entries(record.withdrawn ?? {}).filter(([at]) => at !== key);

            record.withdrawn = Object.fromEntries([
                ...kept.slice(-(MAX_WITHDRAWN - 1)),
                [key, before + taken.size],
            ]);

            return before + taken.size;
        }, context);
    }

    /** The report of `id`'s run to `lead`, keyed by the entry that names the run, so a run reports once. */
    async #report(
        id: ConversationId,
        lead: ConversationId,
        end: RunEnd,
        loaded?: { sent: boolean; answer: AssistantMessage | undefined },
    ): Promise<void> {
        const app = this.#app;
        const user = this.#person(id);
        const token = callKey(id, `run-end:${end.outcome}:${String(end.anchor)}`);

        app.requireActiveSession(lead);

        const owed = `${String(id)}:${token}`;

        if (!app.activeOwner(id, user.id) || !app.activeOwner(lead, user.id)) {
            this.#owed.delete(owed);

            return;
        }

        const { sent, answer } =
            loaded ??
            (await app.harness.commit(async (tx) => {
                const already = await this.#sentIn(tx, id, lead, user.id, end);
                const message =
                    already || end.answer === undefined
                        ? undefined
                        : ((await tx.entry(end.answer as never))?.model?.[0] as
                              AssistantMessage | undefined);

                return { sent: already, answer: message };
            }, context));

        if (sent) {
            this.#owed.delete(owed);

            return;
        }

        // The lead's checks, before the classifier reads the answer: a report that waits costs no call.
        app.spend.check(user, lead);

        // Only once the lead can take the report: a report that waits leaves the queue as it is.
        const stranded = end.outcome === "failed" ? await this.#unstrand(id, lead, end.anchor) : 0;

        const text = (answer?.content ?? [])
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("")
            .trim();
        const reportRef = end.answer === undefined ? undefined : `r-${String(end.answer)}`;
        const readHint =
            reportRef === undefined
                ? `call team read with from=${String(REPORT_HEAD)}`
                : `call team read with report="${reportRef}" from=${String(REPORT_HEAD)}`;
        const body =
            end.outcome === "done"
                ? text === ""
                    ? "(no final answer: open the session for what it did)"
                    : text.length > MAX_REPORT
                      ? `${text.slice(0, REPORT_HEAD)}\n… (${String(text.length - MAX_REPORT)} middle characters omitted, offsets ${String(REPORT_HEAD)}..${String(text.length - REPORT_TAIL)} of ${String(text.length)}; ${readHint} for the rest, or open the session)\n${text.slice(text.length - REPORT_TAIL)}`
                      : text
                : end.outcome === "failed"
                  ? (end.failure ?? "its run failed")
                  : `its run was stopped${await this.#jobsLine(id)}`;
        const worktree = app.sessionMeta(id)?.worktree;
        let worktreeNote =
            worktree === undefined
                ? undefined
                : `Its work is on branch ${worktree.branch} in ${worktree.path}.`;

        if (worktree !== undefined && end.outcome === "done") {
            const facts = await worktreeReportFacts(worktree, app.worktreeRuntime?.git.run);

            if (facts !== undefined) {
                for (const file of facts.files) {
                    this.#recordChanged(id, join(worktree.path, file));
                }

                if (facts.mergeNote !== undefined) {
                    worktreeNote = `${worktreeNote} ${facts.mergeNote}`;
                }
            }
        }

        if (stranded > 0) {
            const what = stranded === 1 ? "1 message" : `${String(stranded)} messages`;
            const strandedNote = `It did not take ${what} from you that waited in its queue: ${stranded === 1 ? "it was" : "they were"} withdrawn, so send that work again too.`;

            worktreeNote =
                worktreeNote === undefined ? strandedNote : `${worktreeNote} ${strandedNote}`;
        }

        const label =
            end.outcome === "done" && answer?.stopReason === "stop" && end.answer !== undefined
                ? await app.classifyRunOutcome(id, end.answer, text)
                : undefined;

        await this.#deliver(
            id,
            lead,
            user,
            body,
            true,
            token,
            undefined,
            undefined,
            undefined,
            end.outcome === "aborted" ? { stopped: stoppedWords(end.stop) } : end.outcome,
            label,
            worktreeNote,
            { skipExistingCheck: true },
        );

        if (this.#owed.delete(owed)) {
            app.scheduleRoom?.(lead);
        }
    }

    /** Why linked-session reports to `lead` are currently held back (spend limit), or undefined if none wait. */
    heldFor(lead: ConversationId): string | undefined {
        for (const owed of this.#owed.values()) {
            if (owed.lead === lead) {
                return this.#app.spend.heldBack(lead);
            }
        }

        return undefined;
    }

    /**
     * A report the lead did not take. One it may take later (a spend limit, someone else's turn: a 409) is owed and
     * tried again, with one notice; any other is lost, with a notice.
     */
    #refused(
        id: ConversationId,
        lead: ConversationId,
        outcome: string,
        error: unknown,
        end?: RunEnd,
    ): void {
        if (this.#app.isClosingError?.(error)) {
            return;
        }

        const what = outcome === "done" ? "finished" : outcome;

        const retryable = error instanceof AppError && error.code === "conflict";

        if (!retryable || end === undefined) {
            this.#app.notice(
                "warning",
                `A linked session ${what}, but its report was not taken: ${describe(error)}`,
                lead,
            );

            return;
        }

        const key = `${String(id)}:${callKey(id, `run-end:${end.outcome}:${String(end.anchor)}`)}`;

        const had = this.#owed.has(key);

        if (!had) {
            this.#app.notice(
                "info",
                `A linked session ${what}; its report waits until this session can take it: ${describe(error)}`,
                lead,
            );
        }

        this.#owed.set(key, { id, lead, end });

        if (!had) {
            this.#app.scheduleRoom?.(lead);
        }
    }

    /**
     * Try the owed reports again, one try at a time: a call while one runs makes it go round again. One whose lead no
     * longer takes reports is dropped.
     */
    async #retryOwed(): Promise<void> {
        if (this.#retrying) {
            this.#again = true;

            return;
        }

        this.#retrying = true;

        try {
            do {
                this.#again = false;

                for (const [key, { id, lead, end }] of [...this.#owed]) {
                    if (this.reportsTo(id) !== lead) {
                        this.#owed.delete(key);
                        continue;
                    }

                    await this.#report(id, lead, end).catch((error: unknown) => {
                        if (!(error instanceof AppError && error.code === "conflict")) {
                            this.#owed.delete(key);
                            this.#refused(id, lead, end.outcome, error);
                        }
                    });
                }

                // In the loop: a limit raised while it wakes the sessions goes round again.
                await this.#wakeKept();
            } while (this.#again);
        } finally {
            this.#retrying = false;
        }
    }

    /**
     * Start a run in each session whose reports wait in its queue after a stop that kept them (its spend limit's), once
     * it can take them: idle after a stopped run, its worker there or not. The run takes the reports, as a message would,
     * so it passes the checks a message passes: after a Stop or an Interrupt under way, each report's person still
     * steers, drives, and is not past a limit, nor is the session.
     */
    async #wakeKept(): Promise<void> {
        const app = this.#app;

        for (const session of app.sessions()) {
            const id = session.id as unknown as ConversationId;

            // The in-memory queue count first: most sessions have nothing queued.
            if (session.archived === true || app.isBusy(id) || app.inboxCount(id) === 0) {
                continue;
            }

            await afterStops(async () => {
                const conversation = await app.conversation(id);

                await app.harness.commit(async (tx) => {
                    // Read again in the commit that starts the run: archived or removed while the wake waited, it starts none.
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta === undefined || meta.archived === true) {
                        return;
                    }

                    const live = await tx.doc(LiveDoc, id);
                    const items = (await tx.doc(InboxDoc, id)).items.filter(
                        (item) => item.mode !== "write",
                    );

                    // A failed run keeps its whole queue for the person's next message: only a stopped run's is woken.
                    if (
                        !items.some((item) => item.onAbort === "keep") ||
                        live.run !== undefined ||
                        (live.runFailure !== undefined && live.runFailure.reason !== "aborted") ||
                        app.spend.heldBack(id) !== undefined
                    ) {
                        return;
                    }

                    // The run takes every queued message: each one's person must be able to send it now.
                    for (const item of items) {
                        const userId = requestPerson(
                            (await tx.submission(item.id))?.requestId,
                        )?.userId;
                        const user = userId === undefined ? undefined : app.activeOwner(id, userId);

                        if (user === undefined || app.spend.heldBack(id, user.id) !== undefined) {
                            return;
                        }

                        try {
                        } catch {
                            return;
                        }
                    }

                    await app.commands.gate(tx, id);
                    await conversation.admit(tx, { type: "continue" });
                }, context);
            }, context).catch((error: unknown) => {
                if (!app.isClosingError?.(error)) {
                    app.log(
                        `could not take the reports that wait in ${String(id)}: ${describe(error)}`,
                    );
                }
            });
        }
    }

    /**
     * At start: the linked sessions idle, not archived, and used in the last day each send the reports of their newest
     * runs that their lead does not have (a crash came between a run's end and its report, or a restart while it was
     * owed). The keys find those sent.
     */
    async #sweep(): Promise<void> {
        const app = this.#app;
        const since = app.now() - SWEEP_MS;

        for (const session of app.sessions()) {
            const id = session.id as unknown as ConversationId;
            const lead = session.linkedFrom === undefined ? undefined : this.reportsTo(id);

            if (lead === undefined || session.archived === true || !(session.updatedAt >= since)) {
                continue;
            }

            const failure = app.runFailure(id);
            const stop = failure === undefined ? app.runStop(id) : undefined;

            // Undelivered runs in the bounded sweep window, oldest first, even if a newer run already delivered.
            const missing = await this.#swept(id, lead, failure, stop).catch(() => []);

            for (const end of missing) {
                await this.#report(id, lead, end).catch((error: unknown) =>
                    this.#refused(id, lead, end.outcome, error, end),
                );
            }
        }

        await this.#wakeKept();
    }

    /**
     * Call `start` with the lead of a session that starts a run, whoever woke it, when the lead takes its answers and is
     * not archived (as `watch`): for a stall watch, with a commit to start one. Until the returned function is called.
     */
}
