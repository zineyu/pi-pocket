/**
 * Lead-only lifecycle actions (`reports`, `stop`, `archive`) for `LinkedSessions`.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, Harness } from "@earendil-works/pi-durable";
import type { User } from "../../kernel/config.ts";
import { type BackgroundTask, type SessionMeta, SessionsDoc } from "../../docs.ts";
import { LinkedSessionCallsDoc } from "../linked-session-doc.ts";
import { AppError } from "../../kernel/errors.ts";
import { snippet } from "../../conversation/projection.ts";
import {
    callKey,
    type CallOutcome,
    type CallRecord,
    recordOf,
    running,
    type StoppedJob,
} from "./core.ts";

const context = BACKGROUND_CONTEXT;

export interface LinkedSessionsManageDeps {
    readonly app: {
        readonly background: {
            list(id: ConversationId): Promise<readonly BackgroundTask[]>;
            stop(id: ConversationId, jobId: string, by?: "pi" | "person"): Promise<unknown>;
        };
        readonly commands: {
            abort(
                id: ConversationId,
                user: User,
                options?: { by?: "lead" | "person"; note?: string },
            ): Promise<{ withdrawn: number }>;
        };
        conversation(id: ConversationId): Promise<Conversation>;
        readonly harness: Pick<Harness, "commit" | "snapshot">;
        readonly schedules: {
            list(id: ConversationId): Promise<readonly { every?: unknown; paused?: unknown }[]>;
        };
        isBusy(id: ConversationId): boolean;
        now(): number;
        requireActiveSession(id: ConversationId): void;
        sessionMeta(id: ConversationId): SessionMeta | undefined;
        activeOwner(id: ConversationId, userId?: string): User | undefined;
    };
    caller(source: ConversationId, previous?: { by?: string }): User;
    claim(
        source: ConversationId,
        token: string,
        target: ConversationId,
        user: User,
        result: CallOutcome,
    ): Promise<{ fresh: boolean; result: CallOutcome }>;
    maySend(source: ConversationId, user: User): Promise<void>;
    mayAct(source: ConversationId, target: ConversationId, user: User): Promise<void>;
    addressed(
        source: ConversationId,
        to: string,
        key: string,
    ): Promise<{
        id: ConversationId;
        user: User;
        token: string;
        repeat: CallRecord["result"] | undefined;
    }>;
}

/**
 * Set whether `source`, as a lead, takes the run-end answers of the sessions it started. The switch is on the lead
 * (`linkedReports` in its meta), so it holds for every one: old, new, archived. The checks of `archive`, on `source`
 * itself. A repeat with the same `key` changes nothing again, and returns what the first call set.
 */
export async function setLinkedReports(
    deps: LinkedSessionsManageDeps,
    source: ConversationId,
    request: { take: boolean },
    key: string,
): Promise<{ take: boolean }> {
    const take = (request as { take?: unknown } | undefined)?.take;

    if (typeof take !== "boolean") {
        throw new TypeError("reports needs `take`: true or false.");
    }

    const app = deps.app;
    const token = callKey(source, key);
    const previous = (await app.harness.snapshot(LinkedSessionCallsDoc, source, context))?.items[
        token
    ];
    const user = deps.caller(source, previous);

    if (previous?.conversationId !== undefined && previous.conversationId !== Number(source)) {
        throw new AppError("conflict", "This call already refers to another linked session.");
    }

    if (previous?.result !== undefined && "take" in previous.result) {
        return { take: previous.result.take };
    }

    await deps.maySend(source, user);

    // The switch and its receipt are one commit: a crash leaves neither.
    return app.harness.commit(async (tx) => {
        const record = recordOf(await tx.doc(LinkedSessionCallsDoc, source), token, app.now());

        if (record.conversationId !== undefined && record.conversationId !== Number(source)) {
            throw new AppError("conflict", "This call already refers to another linked session.");
        }

        if (record.result !== undefined && !("take" in record.result)) {
            throw new AppError("conflict", "This call already did something else.");
        }

        if (record.result !== undefined) {
            return { take: record.result.take };
        }

        const meta = (await tx.doc(SessionsDoc)).items[String(source)];

        if (meta === undefined) {
            throw new AppError("not_found", "Not a session");
        }

        if (take) {
            delete meta.linkedReports;
        } else {
            meta.linkedReports = false;
        }

        record.conversationId = Number(source);
        record.by ??= user.id;
        record.result = { take };

        return { take };
    }, context);
}

/**
 * Stop the run of the linked session at address `to`, as the session that started it: no other may. It needs the
 * person Pi works for to see and steer both, but no turn and no room under a spend limit: stopping is the safe
 * direction. Messages that agents queued there are withdrawn, and people's own are held, as a person's Stop holds
 * them. Its background jobs stop too, unless `keepJobs`. Its lead gets no report of this run's end. A repeat with
 * the same `key` stops nothing again, and returns what the first call did.
 */
export async function stopLinkedSession(
    deps: LinkedSessionsManageDeps,
    source: ConversationId,
    request: { to: string; reason?: string; keepJobs?: boolean },
    key: string,
): Promise<{ busy: boolean; withdrawn: number; jobs: StoppedJob[] }> {
    const app = deps.app;
    const { id, user, token, repeat } = await deps.addressed(source, request.to, key);
    const done = (result: { busy: boolean; withdrawn?: number; jobs?: StoppedJob[] }) => ({
        busy: result.busy,
        withdrawn: result.withdrawn ?? 0,
        jobs: result.jobs ?? [],
    });

    requireLead(deps.app, source, id);

    if (repeat !== undefined && "busy" in repeat && repeat.stopping !== true) {
        return done(repeat);
    }

    app.requireActiveSession(id);

    if (app.activeOwner(id, user.id) === undefined) {
        throw new AppError("forbidden", "The person Pi works for cannot steer that session.");
    }

    // The receipt is stored with the busy state, marked `stopping`, before the run stops, and marked done after.
    // A repeat that finds it done stops nothing. One that finds `stopping` (a crash came between) stops again,
    // which is safe, and finishes it. A key for another session is refused here.
    const claimed = await deps.claim(source, token, id, user, {
        busy: app.isBusy(id),
        stopping: true,
    });

    if (!("busy" in claimed.result)) {
        throw new AppError("conflict", "This call already did something else.");
    }

    if (!claimed.fresh && claimed.result.stopping !== true) {
        return done(claimed.result);
    }

    const { busy } = claimed.result;
    const reason = request.reason?.replace(/\s+/g, " ").trim().slice(0, 200);
    // Stop background jobs BEFORE aborting the run so a job finishing in between cannot re-wake the stopped worker.
    const jobs: StoppedJob[] = [];

    if (request.keepJobs !== true) {
        for (const job of (await app.background.list(id)).filter(running)) {
            await app.background.stop(id, job.id, "pi");
            jobs.push({ id: job.id, command: snippet(job.command, 120) });
        }
    }

    // The stop a person gets, then awaited, so the caller sees the run stopped.
    const { withdrawn } = await app.commands.abort(id, user, {
        by: "lead",
        ...(reason ? { note: reason } : {}),
    });

    await (await app.conversation(id)).abort(context);

    await app.harness.commit(async (tx) => {
        recordOf(await tx.doc(LinkedSessionCallsDoc, source), token, app.now()).result = {
            busy,
            withdrawn,
            jobs,
        };
    }, context);

    return { busy, withdrawn, jobs };
}

/** Only the session that started `target` may stop or archive it: not the target itself, nor a sibling. */
function requireLead(
    app: LinkedSessionsManageDeps["app"],
    source: ConversationId,
    target: ConversationId,
): void {
    if (app.sessionMeta(target)?.linkedFrom?.id !== Number(source)) {
        throw new AppError(
            "forbidden",
            "Only the session that started a linked session can stop or archive it.",
        );
    }
}

/**
 * Archive the linked session at address `to`, or bring it back. The same checks as `send`. A repeat with the same
 * `key` changes nothing again, and returns the state the first call left.
 */
export async function archiveLinkedSession(
    deps: LinkedSessionsManageDeps,
    source: ConversationId,
    request: { to: string; archived?: boolean },
    key: string,
): Promise<{ archived: boolean; repeating: number }> {
    const app = deps.app;
    const { id, user, token, repeat } = await deps.addressed(source, request.to, key);
    const archived = request.archived !== false;

    requireLead(deps.app, source, id);

    if (repeat !== undefined && "archived" in repeat) {
        return repeat;
    }

    await deps.mayAct(source, id, user);
    const repeating = archived
        ? (await app.schedules.list(id)).filter(
              (item) => item.every !== undefined && item.paused === undefined,
          ).length
        : 0;

    // The archive and its receipt are one commit: a crash leaves neither, and a key for another session is refused
    // before this one changes. The activity line follows, as it does for a person's own archive.
    const { result } = await app.harness.commit(async (tx) => {
        const record = recordOf(await tx.doc(LinkedSessionCallsDoc, source), token, app.now());

        if (record.conversationId !== undefined && record.conversationId !== Number(id)) {
            throw new AppError("conflict", "This call already refers to another linked session.");
        }

        if (record.result !== undefined && !("archived" in record.result)) {
            throw new AppError("conflict", "This call already did something else.");
        }

        if (record.result !== undefined && "archived" in record.result) {
            return {
                result: {
                    archived: record.result.archived,
                    repeating: record.result.repeating,
                },
                changed: false,
            };
        }

        const sessions = await tx.doc(SessionsDoc);
        const meta = sessions.items[String(id)];

        if (meta === undefined) {
            throw new AppError("not_found", "Not a session");
        }

        const before = meta.archived === true;

        meta.archived = archived;
        record.conversationId = Number(id);
        record.by ??= user.id;
        record.result = { archived, repeating };

        return { result: { archived, repeating }, changed: archived !== before };
    }, context);

    return result;
}
