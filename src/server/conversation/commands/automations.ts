import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../../kernel/config.ts";
import type { Goal, PrWatch, Schedule, SessionMeta } from "../../docs.ts";
import type { HookView } from "../../execution/hooks.ts";
import type { RepoWatchView } from "../../execution/repo-watches.ts";

export interface AutomationsDeps {
    readonly goals: {
        clear(id: ConversationId): Promise<unknown>;
        set(id: ConversationId, by: string, command: string): Promise<Goal>;
    };
    readonly hooks: {
        add(
            user: User,
            target: ConversationId,
            request: { name?: unknown; instructions?: unknown },
        ): Promise<HookView>;
        list(user: User): Promise<readonly HookView[]>;
        remove(user: User, id: string): Promise<unknown>;
    };
    readonly pip: {
        available(user: User): boolean;
        ensure(user: User): Promise<ConversationId>;
    };
    readonly repoWatches: { list(user: User): Promise<readonly RepoWatchView[]> };
    readonly schedules: {
        add(
            id: ConversationId,
            request: {
                when: string;
                by: User;
                text?: string;
                at?: { next?: number; every?: Repeat };
                zone?: string;
                compactBefore?: boolean;
            },
        ): Promise<Schedule>;
        cancel(id: ConversationId, scheduleId: string): Promise<Schedule | undefined>;
        readonly limits: { readonly repeatMinutes: number };
        pause(
            id: ConversationId,
            scheduleId: string,
            paused: boolean,
            user: User,
        ): Promise<{ schedule: Schedule }>;
        update(
            id: ConversationId,
            scheduleId: string,
            patch: {
                by: User;
                text: string;
                next?: number;
                every?: Repeat;
                zone?: string;
                compactBefore?: boolean;
                version?: string;
            },
        ): Promise<Schedule>;
    };
    readonly spend: { check(user: User, id: ConversationId): void };
    readonly watches: {
        start(
            id: ConversationId,
            personId: string | undefined,
            request?: { pr?: string; byPi?: boolean; key?: string; once?: boolean },
        ): Promise<PrWatch>;
        stop(id: ConversationId): Promise<PrWatch | undefined>;
    };
    readonly access?: { readonly url?: string };
    isActiveSession(id: ConversationId): boolean;
    requireActiveSession(id: ConversationId): void;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
}
import { AppError, describe, optionalFlag, optionalText } from "../../kernel/errors.ts";
import { checkRepeat, knownZone, type Repeat } from "../../execution/when.ts";

export class Automations {
    readonly #app: AutomationsDeps;

    constructor(app: AutomationsDeps) {
        this.#app = app;
    }

    /** Set up a message to Pi for later, or on repeat: `when` is when, then what it says (`in 2h check the deploy`). */
    async schedule(
        id: ConversationId,
        user: User,
        request: {
            when?: unknown;
            text?: unknown;
            next?: unknown;
            every?: unknown;
            zone?: unknown;
            compactBefore?: unknown;
        },
    ): Promise<Schedule> {
        const app = this.#app;

        app.requireActiveSession(id);
        const zone = optionalText(request.zone, "zone");
        const compactBefore = optionalFlag(request.compactBefore, "compactBefore");

        if (zone !== undefined && !knownZone(zone)) {
            throw new AppError("invalid", `Unknown time zone ${zone}`);
        }

        // From the Schedules sheet's editor: the text, and when as data, instead of `when` typed in words.
        const given = request.next !== undefined || request.every !== undefined;
        const at = given ? this.#scheduleTime(request) : undefined;

        app.spend.check(user, id);
        const schedule = await app.schedules.add(id, {
            when: optionalText(request.when, "when") ?? "",
            ...(at === undefined ? {} : { at, text: optionalText(request.text, "text") ?? "" }),
            by: user,
            ...(zone === undefined ? {} : { zone }),
            ...(compactBefore === undefined ? {} : { compactBefore }),
        });

        return schedule;
    }

    /**
     * Change a scheduled message: its text, and when it goes out: `next` (a moment) for one that goes out once, `every`
     * for a repeat (with `next` its first time, for one every so many minutes), in `zone`.
     */
    async updateSchedule(
        id: ConversationId,
        user: User,
        scheduleId: string,
        request: {
            text?: unknown;
            next?: unknown;
            every?: unknown;
            zone?: unknown;
            version?: unknown;
            compactBefore?: unknown;
        },
    ): Promise<Schedule> {
        const app = this.#app;

        app.requireActiveSession(id);
        const zone = optionalText(request.zone, "zone");
        const version = optionalText(request.version, "version");
        const compactBefore = optionalFlag(request.compactBefore, "compactBefore");

        if (zone !== undefined && !knownZone(zone)) {
            throw new AppError("invalid", `Unknown time zone ${zone}`);
        }

        const at = this.#scheduleTime(request);

        app.spend.check(user, id);
        const schedule = await app.schedules.update(id, scheduleId, {
            text: optionalText(request.text, "text") ?? "",
            ...at,
            ...(zone === undefined ? {} : { zone }),
            ...(version === undefined ? {} : { version }),
            ...(compactBefore === undefined ? {} : { compactBefore }),
            by: user,
        });

        return schedule;
    }

    /** A schedule's time as the editor sends it, its repeat checked: `next` (a moment), `every` (a repeat), or both. */
    #scheduleTime(request: { next?: unknown; every?: unknown }): {
        next?: number;
        every?: Repeat;
    } {
        if (request.next !== undefined && typeof request.next !== "number") {
            throw new AppError("invalid", "next must be a time in milliseconds");
        }

        try {
            return {
                ...(request.next === undefined ? {} : { next: request.next }),
                ...(request.every === undefined || request.every === null
                    ? {}
                    : {
                          every: checkRepeat(request.every, {
                              repeatMinutes: this.#app.schedules.limits.repeatMinutes,
                          }),
                      }),
            };
        } catch (error) {
            throw new AppError("invalid", describe(error));
        }
    }

    /** Pause a scheduled message, or resume it: paused, it sends nothing until someone resumes it. */
    async pauseSchedule(
        id: ConversationId,
        user: User,
        scheduleId: string,
        paused: unknown,
    ): Promise<Schedule> {
        const app = this.#app;

        app.requireActiveSession(id);

        if (typeof paused !== "boolean") {
            throw new AppError("invalid", "paused must be true or false");
        }

        if (!paused) {
            app.spend.check(user, id);
        }

        const { schedule } = await app.schedules.pause(id, scheduleId, paused, user);

        return schedule;
    }

    async cancelSchedule(id: ConversationId, user: User, scheduleId: string): Promise<void> {
        const app = this.#app;

        app.requireActiveSession(id);
        const schedule = await app.schedules.cancel(id, scheduleId);

        if (schedule === undefined) {
            throw new AppError("not_found", "No such scheduled message");
        }
    }

    /** Watch the session's pull request (its branch's, or `pr`): Pi hears of failed checks, conflicts, and reviews. */
    async watchPr(id: ConversationId, user: User, pr: unknown): Promise<{ number: number }> {
        const app = this.#app;

        app.requireActiveSession(id);
        app.spend.check(user, id);
        const asked = optionalText(pr, "pr");
        const watch = await app.watches.start(
            id,
            user.id,
            asked === undefined ? {} : { pr: asked },
        );

        return { number: watch.number };
    }

    /** Stop watching the session's pull request, or clear a watch that ended. */
    async unwatchPr(id: ConversationId, user: User): Promise<void> {
        const app = this.#app;

        app.requireActiveSession(id);
        await app.watches.stop(id);
    }

    /**
     * The webhooks a person may manage, each with where it sends (a session's title, or PiP), and the address other
     * services reach this server at, when it has a public one.
     */
    async hooks(user: User) {
        const app = this.#app;
        const hooks = (await app.hooks.list(user)).map((hook) => {
            const target = hook.target as unknown as ConversationId;
            const meta = app.sessionMeta(target);

            return {
                ...hook,
                // A session the person can no longer open keeps its title to itself.
                targetTitle:
                    meta?.pip !== undefined
                        ? "PiP"
                        : app.isActiveSession(target)
                          ? (meta?.title ?? "New session")
                          : "a session you cannot open",
                pip: meta?.pip !== undefined,
            };
        });

        // Repository watches (`repo-watches.ts`), which PiP sets up: shown with the hooks, to see and remove.
        const repoWatches = (await app.repoWatches.list(user)).map((watch) => {
            const target = watch.target as unknown as ConversationId;
            const meta = app.sessionMeta(target);

            return {
                ...watch,
                targetTitle:
                    meta?.pip !== undefined
                        ? "PiP"
                        : app.isActiveSession(target)
                          ? (meta?.title ?? "New session")
                          : "a session you cannot open",
                pip: meta?.pip !== undefined,
            };
        });

        return { hooks, repoWatches, base: app.access?.url ?? null };
    }

    /** Make a webhook that messages a session (or PiP) for this person. */
    async addHook(
        user: User,
        body: {
            target?: unknown;
            name?: unknown;
            instructions?: unknown;
            signed?: unknown;
            anyone?: unknown;
        },
    ) {
        const app = this.#app;
        // "pip": this person's PiP, made now if they have none yet.
        const target =
            body.target === "pip" && app.pip.available(user)
                ? Number(await app.pip.ensure(user))
                : Number(body.target);

        if (!Number.isSafeInteger(target) || target < 0) {
            throw new AppError("invalid", "Say which session the webhook messages.");
        }

        const id = target as unknown as ConversationId;
        const hook = await app.hooks.add(user, id, body);

        return hook;
    }

    async removeHook(user: User, hookId: string): Promise<void> {
        const app = this.#app;

        await app.hooks.remove(user, hookId);
    }

    /** Pi keeps working until `command` passes, checked after each of its answers. */
    async setGoal(id: ConversationId, user: User, command: unknown): Promise<void> {
        const app = this.#app;

        app.requireActiveSession(id);

        if (app.sessionMeta(id) === undefined) {
            throw new AppError("invalid", "Only sessions can have a goal");
        }

        await app.goals.set(id, user.id, optionalText(command, "command") ?? "");
    }

    /** Drop the goal: Pi stops checking. Anyone who can steer may, as with stopping a run. */
    async clearGoal(id: ConversationId, user: User): Promise<void> {
        const app = this.#app;

        app.requireActiveSession(id);
        await app.goals.clear(id);
    }
}
