import { copyJson } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import {
    type Conversation,
    type ConversationId,
    type Harness,
    UsageDoc,
    type UsageState,
} from "@earendil-works/pi-durable";
import type { ConfigStore, User } from "../kernel/config.ts";
import { type SessionMeta, SessionsDoc } from "../docs.ts";

export interface SpendDeps {
    readonly harness: Pick<Harness, "commit" | "snapshot">;
    readonly config: Pick<ConfigStore, "owner">;
    readonly pip: { idOf(userId: string): ConversationId | undefined };
    busyConversations(): ConversationId[];
    conversation(id: ConversationId): Promise<Conversation>;
    log(line: string): void;
    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void;
    noteStop(id: ConversationId, stop: { by: "spend"; note?: string }): Promise<void>;
    rootOf(id: ConversationId): ConversationId;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    sessions(): readonly {
        id: number;
        title?: string;
        budget?: number;
        linkedFrom?: { id: number };
    }[];
}
import { AppError, describe } from "../kernel/errors.ts";
import { usageCost } from "../conversation/projection.ts";

const context = BACKGROUND_CONTEXT;

export const dollars = (amount: number) => `$${amount.toFixed(2)}`;

type SessionSpend = { id: number; title: string; spent: number };

export type SpendSummary = {
    /** Everything Pi spent on this server. */
    total: number;
    sessions: (SessionSpend & { budget?: number })[];
    teams: { lead: number; spent: number; members: SessionSpend[] }[];
};

export class Spend {
    readonly #app: SpendDeps;
    /** Each conversation's spend so far, derived from `UsageDoc`. */
    readonly #costs = new Map<ConversationId, number>();
    /** Runs being stopped for a limit, until they end: each is stopped, and announced, once. */
    readonly #stopping = new Set<ConversationId>();
    /** Told when the owner changes a limit: work held back by one may go now. */
    readonly #limits = new Set<() => void>();
    #stopScheduled = false;

    constructor(app: SpendDeps) {
        this.#app = app;
    }

    /** Start from each conversation's stored `UsageDoc` total and stop any recovered run over limit. */
    async load(ids: readonly ConversationId[]): Promise<void> {
        const harness = this.#app.harness;

        for (const id of ids) {
            this.#costs.set(id, usageCost(await harness.snapshot(UsageDoc, id, context)));
        }

        this.#stopOverLimit();
    }

    /**
     * A conversation's usage changed: called from the commit listener. Stopping over-limit runs is deferred with
     * `setImmediate` because `noteStop()` commits to storage and commit listeners must not re-enter commits.
     */
    usageChanged(id: ConversationId, usage: UsageState | null): void {
        const cost = usageCost(usage ?? undefined);
        const increased = cost > (this.#costs.get(id) ?? 0);

        this.#costs.set(id, cost);

        if (increased && !this.#stopScheduled) {
            this.#stopScheduled = true;
            setImmediate(() => {
                this.#stopScheduled = false;
                this.#stopOverLimit();
            });
        }
    }

    /** Record an auxiliary model request's usage in `UsageDoc` and enforce session budgets. */
    async recordModelUsage(id: ConversationId, message: AssistantMessage): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const models = (await tx.doc(UsageDoc, id)).models as Record<string, Usage>;
            const key = `${message.provider}/${message.model}`;
            const usage = message.usage;
            const total = Object.hasOwn(models, key) ? models[key] : undefined;

            if (total === undefined) {
                // The provider/model key contains a slash, so it cannot be a prototype setter.
                models[key] = copyJson(usage, {
                    omitUndefinedProperties: true,
                }) as unknown as Usage;
            } else {
                for (const field of [
                    "input",
                    "output",
                    "cacheRead",
                    "cacheWrite",
                    "totalTokens",
                ] as const) {
                    total[field] += usage[field];
                }

                for (const field of ["cacheWrite1h", "reasoning"] as const) {
                    if (usage[field] !== undefined) {
                        total[field] = (total[field] ?? 0) + usage[field];
                    }
                }

                for (const field of [
                    "input",
                    "output",
                    "cacheRead",
                    "cacheWrite",
                    "total",
                ] as const) {
                    total.cost[field] += usage.cost[field];
                }
            }
        }, context);
        this.#stopOverLimit();
    }

    /** What one conversation spent, its subagents not counted: a subagent's own cost. */
    conversationSpent(id: ConversationId): number {
        return this.#costs.get(id) ?? 0;
    }

    /** What a session spent: itself and its subagents. */
    sessionSpent(root: ConversationId): number {
        let spent = 0;

        for (const [id, cost] of this.#costs) {
            if (this.#app.rootOf(id) === root) {
                spent += cost;
            }
        }

        return spent;
    }

    /**
     * The session at the top of a linked family (`linked-sessions.ts`): the one that started this one, and so on up. A
     * session no link started is its own.
     */
    teamRoot(root: ConversationId): ConversationId {
        const seen = new Set<ConversationId>([root]);
        let at = root;

        for (;;) {
            const from = this.#app.sessionMeta(at)?.linkedFrom?.id as ConversationId | undefined;

            if (from === undefined || seen.has(from)) {
                return at;
            }

            seen.add(from);
            at = from;
        }
    }

    /** What a linked family spent: its top session and every session linked under it, subagents included. */
    #teamSpent(top: ConversationId): number {
        let spent = 0;

        for (const [id, cost] of this.#costs) {
            if (this.teamRoot(this.#app.rootOf(id)) === top) {
                spent += cost;
            }
        }

        return spent;
    }

    /**
     * What counts against a session's own limit, to show beside it: itself and its subagents, and, for a session that
     * started linked sessions, theirs too, as `#reached` counts it.
     */
    budgetSpent(root: ConversationId): number {
        return this.teamRoot(root) === root ? this.#teamSpent(root) : this.sessionSpent(root);
    }

    #reached(id: ConversationId): { budget: number; team?: true } | undefined {
        const app = this.#app;
        const root = app.rootOf(id);
        const budget = app.sessionMeta(root)?.budget;

        if (budget !== undefined && this.sessionSpent(root) >= budget) {
            return { budget };
        }

        // The budget of the session that started a team covers it all: what its linked sessions spend counts too.
        const top = this.teamRoot(root);
        const team = app.sessionMeta(top)?.budget;

        if (team !== undefined && this.#teamSpent(top) >= team) {
            return top === root ? { budget: team } : { budget: team, team: true };
        }

        return undefined;
    }

    /** Each root session's total spend (itself plus its subagents) computed in one O(M) pass. */
    spentBySession(): Map<ConversationId, number> {
        const totals = new Map<ConversationId, number>();

        for (const [id, cost] of this.#costs) {
            const root = this.#app.rootOf(id);

            totals.set(root, (totals.get(root) ?? 0) + cost);
        }

        return totals;
    }

    /** Throw unless the owner may start more work in this session. */
    check(_user: User, id: ConversationId): void {
        const reached = this.#reached(id);

        if (reached === undefined) {
            return;
        }

        const whose = reached.team
            ? "The session that started this one reached its"
            : "This session reached its";

        throw new AppError(
            "conflict",
            `${whose} ${dollars(reached.budget)} spend limit. The owner can raise it.`,
        );
    }

    /**
     * Why work Pi starts with nobody asking (a scheduled message, the next round toward a goal) may not start: a limit
     * its session or team reached.
     */
    heldBack(id: ConversationId, _userId?: string): string | undefined {
        const reached = this.#reached(id);

        if (reached === undefined) {
            return undefined;
        }

        return reached.team
            ? `the session that started this one reached its ${dollars(reached.budget)} spend limit`
            : `this session reached its ${dollars(reached.budget)} spend limit`;
    }

    /** Call `listener` whenever the owner changes a session's limit; returns how to stop. */
    onLimitsChanged(listener: () => void): () => void {
        this.#limits.add(listener);

        return () => this.#limits.delete(listener);
    }

    #limitsChanged(): void {
        for (const listener of this.#limits) {
            listener();
        }
    }

    /** A conversation's run ended: a new one there is stopped again if it goes past a limit. */
    runEnded(id: ConversationId): void {
        this.#stopping.delete(id);
    }

    #stopOverLimit(): void {
        const app = this.#app;

        for (const id of app.busyConversations()) {
            if (this.#stopping.has(id)) {
                continue;
            }

            const why = this.heldBack(id);

            if (why === undefined) {
                continue;
            }

            this.#stopping.add(id);
            app.notice("warning", `Pi stopped: ${why}.`, id);
            void app
                .noteStop(id, { by: "spend", note: why })
                .then(() => app.conversation(id))
                .then((conversation) => conversation.abort(context))
                .catch((error: unknown) => {
                    // The next count tries again.
                    this.#stopping.delete(id);
                    app.log(`could not stop ${String(id)}: ${describe(error)}`);
                });
        }
    }

    /** The owner limits what Pi may spend in a session (`null`: no limit). */
    async setSessionBudget(_user: User, id: ConversationId, budget: unknown): Promise<void> {
        const amount = budgetOf(budget);

        await this.#app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta === undefined) {
                throw new AppError("not_found", "Not a session");
            }

            if (amount === undefined) {
                delete meta.budget;
            } else {
                meta.budget = amount;
            }
        }, context);
        this.#limitsChanged();
    }

    /** Spend on this server, by session and team. */
    summary(): SpendSummary {
        const app = this.#app;
        // Each session's spend, its subagents' with it, in one pass over every conversation.
        const byRoot = new Map<ConversationId, number>();

        for (const [id, cost] of this.#costs) {
            const root = app.rootOf(id);

            byRoot.set(root, (byRoot.get(root) ?? 0) + cost);
        }

        const visible = app.sessions();
        const individual = new Map(
            visible.map(({ id, title }) => [
                id,
                {
                    id,
                    title: title ?? "New session",
                    spent: byRoot.get(id as unknown as ConversationId) ?? 0,
                },
            ]),
        );
        const groups = new Map<number, SpendSummary["teams"][number]>();

        // Agent Teams has one lead and direct linked sessions. Use the visible links, not the budget rollup.
        for (const { id, linkedFrom } of visible) {
            const lead = linkedFrom && individual.get(linkedFrom.id);

            if (!lead || lead.id === id) {
                continue;
            }

            const member = individual.get(id)!;
            const group = groups.get(lead.id) ?? {
                lead: lead.id,
                spent: lead.spent,
                members: [lead],
            };

            group.members.push(member);
            group.spent += member.spent;
            groups.set(lead.id, group);
        }

        const sessions = visible.map(({ id, budget }) => {
            const own = individual.get(id)!;
            const spent =
                budget === undefined
                    ? own.spent
                    : this.budgetSpent(id as unknown as ConversationId);

            return { ...own, spent, ...(budget === undefined ? {} : { budget }) };
        });
        const pip = app.pip.idOf(app.config.owner.id);

        if (pip !== undefined) {
            // With its limit, like any session's: the owner sees it, and can clear it.
            const budget = app.sessionMeta(pip)?.budget;

            sessions.push({
                id: Number(pip),
                title: "PiP",
                spent: byRoot.get(pip) ?? 0,
                ...(budget === undefined ? {} : { budget }),
            });
        }

        const total = [...this.#costs.values()].reduce((sum, cost) => sum + cost, 0);

        return {
            total,
            sessions: sessions.sort((a, b) => b.spent - a.spent),
            teams: [...groups.values()].sort((a, b) => b.spent - a.spent),
        };
    }

    close(): void {
        this.#limits.clear();
    }
}

/** A limit from a request: dollars, or null for none. */
function budgetOf(value: unknown): number | undefined {
    if (value === null) {
        return undefined;
    }

    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1_000_000) {
        throw new AppError("invalid", "budget must be an amount in dollars, or null for none");
    }

    return Math.round(value * 100) / 100;
}
