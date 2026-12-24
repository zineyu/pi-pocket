import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { defineTask, type Task } from "@earendil-works/pi-durable";
import {
    AppError,
    SpawnSubagentSchema,
    ThinkingLevelSchema,
    type Session,
    type SessionRoleKind,
    type Settings,
    type SpawnSubagent,
    type SubagentInfo,
    type Team,
} from "@pi-pocket/shared";
import type { MessageStore } from "../agent/messages.ts";
import type { TurnQueue } from "../agent/queue.ts";
import type { PiBridge, TurnFinishedInfo } from "../agent/pi-bridge.ts";
import { blocksToPlainText } from "../context/transcript-text.ts";
import type { TaskService } from "../tasks/service.ts";
import type { InboxService } from "../services/inbox.ts";
import type { SessionsService } from "../services/sessions.ts";
import type { SettingsService } from "../services/settings.ts";

const REPORT_TASK_KIND = "orchestration.subagent-report";
const MAX_REPORT_CHARS = 6_000;
const REPORT_HEAD_CHARS = 3_000;

interface ReportTaskInput {
    readonly parentSessionId: string;
    readonly childSessionId: string;
    readonly childTitle: string;
    readonly roleKind: SessionRoleKind;
    readonly runId: string;
    readonly status: string;
    readonly content: string;
}

interface TeamRow {
    id: string;
    lead_session_id: string;
    name: string;
    status: string;
    created_at: number;
}

export interface SubagentsServiceOptions {
    readonly db: DatabaseSync;
    readonly tasks: TaskService;
    readonly sessions: SessionsService;
    readonly messages: MessageStore;
    readonly inbox: InboxService;
    readonly agent: Pick<TurnQueue, "submit" | "stop" | "isBusy">;
    readonly bridge: PiBridge;
    readonly settings: SettingsService;
}

function parseModelSpec(spec: string): { provider: string; modelId: string } | null {
    const slash = spec.indexOf("/");

    if (slash <= 0 || slash >= spec.length - 1) {
        return null;
    }

    return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

function defaultTitle(prompt: string, roleKind: SessionRoleKind): string {
    const label = roleKind === "team_member" ? "Team member" : "Subagent";
    const snippet = prompt.trim().replace(/\s+/g, " ").slice(0, 80);

    return (snippet.length > 0 ? `${label}: ${snippet}` : label).slice(0, 200);
}

function clipReport(text: string): string {
    if (text.length <= MAX_REPORT_CHARS) {
        return text;
    }

    const tailChars = MAX_REPORT_CHARS - REPORT_HEAD_CHARS - 8;

    return `${text.slice(0, REPORT_HEAD_CHARS)}\n…\n${text.slice(-tailChars)}`;
}

function resolveSubagentModel(
    parent: Session,
    settings: Settings,
    requested?: string,
): string | null {
    const allowed = settings.subagentModels;
    let chosen = requested;

    if (chosen === undefined) {
        if (allowed.length > 0) {
            chosen = allowed[0]!;
        } else {
            return parent.modelSpec;
        }
    }

    if (allowed.length > 0) {
        if (!allowed.includes(chosen)) {
            throw new AppError(
                "invalid",
                `Subagent model ${chosen} is not allowed by subagentModels`,
            );
        }
    } else if (chosen !== parent.modelSpec) {
        throw new AppError(
            "invalid",
            "No subagent models are allowed; set subagentModels or inherit the parent model",
        );
    }

    if (parseModelSpec(chosen) === null) {
        throw new AppError("invalid", `Invalid subagent model ${chosen}`);
    }

    return chosen;
}

function rowToTeam(row: TeamRow): Team {
    return {
        id: row.id,
        leadSessionId: row.lead_session_id,
        name: row.name,
        status: row.status,
        createdAt: row.created_at,
    };
}

/** Parent-child subagent/team-member sessions and crash-safe run-end report delivery. */
export class SubagentsService {
    readonly #db: DatabaseSync;
    readonly #tasks: TaskService;
    readonly #reportDefinition: Task<ReportTaskInput, { phase: "deliver" }, unknown, object>;
    readonly #sessions: SessionsService;
    readonly #messages: MessageStore;
    readonly #inbox: InboxService;
    readonly #agent: Pick<TurnQueue, "submit" | "stop" | "isBusy">;
    readonly #settings: SettingsService;

    constructor(options: SubagentsServiceOptions) {
        this.#db = options.db;
        this.#tasks = options.tasks;
        this.#sessions = options.sessions;
        this.#messages = options.messages;
        this.#inbox = options.inbox;
        this.#agent = options.agent;
        this.#settings = options.settings;

        this.#reportDefinition = defineTask<ReportTaskInput, { phase: "deliver" }, unknown, object>(
            {
                name: REPORT_TASK_KIND,
                version: 1,
                initial: () => ({ phase: "deliver" }),
                phases: {
                    deliver: async (task, runtime, context) => {
                        const input = task.input;
                        const tag =
                            input.roleKind === "team_member"
                                ? "linked-session-message"
                                : "subagent-report";
                        const result = await this.#inbox.deliver(input.parentSessionId, {
                            trust: "internal",
                            idempotencyKey: `subagent-report:${input.runId}`,
                            content: input.content,
                            tag,
                            attrs: {
                                "child-session-id": input.childSessionId,
                                "run-id": input.runId,
                                status: input.status,
                            },
                            mode: "followUp",
                        });

                        if (result.status === "held") {
                            await runtime.commit(
                                () => ({
                                    status: "sleeping",
                                    until: Date.now() + 1000,
                                    checkpoint: { phase: "deliver" },
                                }),
                                context,
                            );

                            return;
                        }

                        await runtime.commit(
                            () => ({
                                status: "terminal",
                                outcome: { status: "completed", result: { status: result.status } },
                            }),
                            context,
                        );
                    },
                },
                abort: async (_task, runtime, context) => {
                    await runtime.commit(
                        () => ({ status: "terminal", outcome: { status: "aborted" } }),
                        context,
                    );
                },
            },
        );
        this.#tasks.registerTask(this.#reportDefinition, ({ input }) => ({
            label: "Subagent report",
            detail: `${input.childTitle} · ${input.status}`,
            sessionId: input.parentSessionId,
        }));
        options.bridge.setFinishedListener((info) => {
            void this.#handleTurnFinished(info).catch(() => {});
        });
    }

    async spawn(parentSessionId: string, input: SpawnSubagent): Promise<SubagentInfo> {
        const parsed = SpawnSubagentSchema.safeParse(input);

        if (!parsed.success) {
            const message = parsed.error.issues.map((issue) => issue.message).join("; ");

            throw new AppError("invalid", message || "Invalid subagent request");
        }

        const parent = this.#sessions.get(parentSessionId);
        const roleKind: SessionRoleKind = parsed.data.roleKind ?? "subagent";
        const modelSpec = resolveSubagentModel(parent, this.#settings.get(), parsed.data.model);
        const teamId = this.#ensureTeam(
            parent.id,
            roleKind,
            parsed.data.teamId,
            parsed.data.teamName,
        );
        const parentThinking = ThinkingLevelSchema.safeParse(parent.thinkingLevel);
        const child = this.#sessions.create(
            {
                title: parsed.data.title ?? defaultTitle(parsed.data.prompt, roleKind),
                cwd: parsed.data.cwd ?? parent.cwd,
                modelSpec,
                ...(parentThinking.success ? { thinkingLevel: parentThinking.data } : {}),
            },
            {
                parentSessionId: parent.id,
                roleKind,
                teamId,
                reportPolicy: parsed.data.reportPolicy ?? "always",
            },
        );

        try {
            await this.#agent.submit(child.id, {
                requestId: `subagent:${child.id}`,
                text: parsed.data.prompt,
                mode: "followUp",
                attachments: [],
            });
        } catch (error) {
            this.#sessions.remove(child.id);
            throw error;
        }

        return this.#entry(child);
    }

    list(parentSessionId?: string): SubagentInfo[] {
        if (parentSessionId !== undefined) {
            this.#sessions.get(parentSessionId);
        }

        return this.#sessions
            .list()
            .filter(
                (session) =>
                    (session.roleKind === "subagent" || session.roleKind === "team_member") &&
                    (parentSessionId === undefined || session.parentSessionId === parentSessionId),
            )
            .map((session) => this.#entry(session));
    }

    async stop(parentSessionId: string, childSessionId: string) {
        this.#child(parentSessionId, childSessionId);

        return this.#agent.stop(childSessionId);
    }

    async dismiss(parentSessionId: string, childSessionId: string): Promise<{ ok: true }> {
        const child = this.#child(parentSessionId, childSessionId);

        if (this.#agent.isBusy(child.id)) {
            await this.#agent.stop(child.id);
        }

        this.#sessions.remove(child.id);

        return { ok: true };
    }

    listTeams(leadSessionId?: string): Team[] {
        const rows = (leadSessionId === undefined
            ? this.#db.prepare("SELECT * FROM teams ORDER BY created_at ASC").all()
            : this.#db
                  .prepare("SELECT * FROM teams WHERE lead_session_id = ? ORDER BY created_at ASC")
                  .all(leadSessionId)) as unknown as TeamRow[];

        return rows.map(rowToTeam);
    }

    createTeam(leadSessionId: string, name: string): Team {
        this.#sessions.get(leadSessionId);
        const id = randomUUID();
        const now = Date.now();

        this.#db
            .prepare(
                `INSERT INTO teams (id, lead_session_id, name, status, created_at)
                 VALUES (?, ?, ?, 'active', ?)`,
            )
            .run(id, leadSessionId, name, now);

        return this.#getTeam(id);
    }

    #entry(session: Session): SubagentInfo {
        return { ...session, running: this.#agent.isBusy(session.id) };
    }

    #child(parentSessionId: string, childSessionId: string): Session {
        this.#sessions.get(parentSessionId);
        const child = this.#sessions.get(childSessionId);

        if (child.parentSessionId !== parentSessionId) {
            throw new AppError(
                "not_found",
                `Subagent ${childSessionId} not found for session ${parentSessionId}`,
            );
        }

        return child;
    }

    #ensureTeam(
        leadSessionId: string,
        roleKind: SessionRoleKind,
        teamId: string | undefined,
        teamName: string | undefined,
    ): string | null {
        if (roleKind !== "team_member") {
            return teamId ?? null;
        }

        if (teamId !== undefined) {
            const row = this.#db.prepare("SELECT id FROM teams WHERE id = ?").get(teamId);

            if (!row) {
                throw new AppError("invalid", `Team ${teamId} not found`);
            }

            return teamId;
        }

        const name = teamName ?? "Team";
        const existing = this.#db
            .prepare(
                `SELECT id FROM teams
                 WHERE lead_session_id = ? AND name = ?
                 ORDER BY created_at ASC
                 LIMIT 1`,
            )
            .get(leadSessionId, name) as { id: string } | undefined;

        if (existing) {
            return existing.id;
        }

        return this.createTeam(leadSessionId, name).id;
    }

    #getTeam(teamId: string): Team {
        const row = this.#db.prepare("SELECT * FROM teams WHERE id = ?").get(teamId) as
            TeamRow | undefined;

        if (!row) {
            throw new AppError("not_found", `Team ${teamId} not found`);
        }

        return rowToTeam(row);
    }

    async #handleTurnFinished(info: TurnFinishedInfo): Promise<void> {
        let child: Session;

        try {
            child = this.#sessions.get(info.sessionId);
        } catch {
            return;
        }

        if (
            (child.roleKind !== "subagent" && child.roleKind !== "team_member") ||
            child.parentSessionId === null
        ) {
            return;
        }

        if (child.reportPolicy === "never") {
            return;
        }

        if (child.reportPolicy === "on_failure" && info.status !== "failed") {
            return;
        }

        const input: ReportTaskInput = {
            parentSessionId: child.parentSessionId,
            childSessionId: child.id,
            childTitle: child.title,
            roleKind: child.roleKind,
            runId: info.runId,
            status: info.status,
            content: this.#buildReport(child, info),
        };

        await this.#tasks.createTask(this.#reportDefinition, input);
    }

    #buildReport(child: Session, info: TurnFinishedInfo): string {
        const messages = this.#messages.list(child.id);
        const lastAssistant = [...messages]
            .reverse()
            .find((message) => message.role === "assistant");
        const rawSummary =
            lastAssistant === undefined ? "" : blocksToPlainText(lastAssistant.content).trim();
        const lines = [
            `Subagent report from "${child.title}" (${child.id}) — run ${info.runId} ${info.status}.`,
        ];

        if (info.error !== undefined) {
            lines.push(`Error: ${info.error}`);
        }

        lines.push("");
        lines.push(
            rawSummary.length > 0
                ? clipReport(rawSummary)
                : "(the run ended without assistant text output)",
        );

        return lines.join("\n");
    }
}
