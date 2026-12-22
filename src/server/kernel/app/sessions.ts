/**
 * Session/room projections, harness settings, hello payloads, workspace resolution, approvals, and provider registration.
 */
import { cpus, homedir, loadavg } from "node:os";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    ModelRuntime,
    type ProviderConfig,
    resolveModelScopeWithDiagnostics,
    type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type AgentState,
    type Conversation,
    type ConversationId,
    type Harness,
    type HarnessSettings,
    LiveDoc,
    type LiveState,
    ProviderDoc,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { DecisionsDoc, RunFailureDoc, type RunStop, type SessionMeta } from "../../docs.ts";
import { helloUser, type ConfigStore, type User } from "../config.ts";
import { AppError, describe } from "../errors.ts";
import { workspaceScheme } from "../paths.ts";
import { pocketVersion } from "../versions.ts";
import type { ApprovalRequest, WorkspaceProvider } from "../../extension-host/host.ts";
import type { ExtensionLoader } from "../../extension-host/reload.ts";
import type { ExtensionWebs } from "../../extension-host/web.ts";
import { checkValues } from "../../extension-host/points.ts";
import { compactionReader, type ReserveModel } from "../../conversation/compaction.ts";
import { wrapEnv } from "../../conversation/hidden.ts";
import { withQuietLimit } from "../../execution/deadline.ts";
import { PIP_EXTENSION } from "../../assistant/pip/index.ts";
import { modelList } from "../../models/models.ts";
import { readGitHeadSync } from "../../workspace/git.ts";
import {
    boardSubagents,
    countSubagents,
    failedSubagents,
} from "../../orchestration/subagent-runs.ts";
import type { RunOutcomes } from "../../extensions/run-outcomes.ts";
import type { Room, SubagentModel } from "../../conversation/room.ts";
import {
    type AppState,
    ASK_REASON,
    ASK_SUBJECT,
    type SessionAsk,
    type SubagentEntry,
} from "./types.ts";

const context = BACKGROUND_CONTEXT;

export interface AppSessionsDeps {
    readonly approvals: {
        all(): readonly ApprovalRequest[];
        answer(
            id: string,
            response: { allow: boolean; by: string; values?: Record<string, string> },
        ): boolean;
    };
    readonly attribution: {
        revokedRuns(
            busy: ReadonlyMap<ConversationId, NonNullable<LiveState["run"]>["taskId"]>,
            personId?: string,
        ): Iterable<NonNullable<LiveState["run"]>["taskId"]>;
    };
    readonly background: {
        readonly commandQuietMs: number;
        activeHeavyTurns(): number;
        queuedCount(id: ConversationId): number;
    };
    readonly build: string;
    readonly commandEnvs: Parameters<typeof wrapEnv>[3];
    readonly commands: {
        pruneQueued(conversations: Iterable<ConversationId>, personId?: string): Promise<void>;
    };
    readonly config: Pick<
        ConfigStore,
        | "defaultModel"
        | "limitWaitHours"
        | "modelAutoCompactAt"
        | "subagentModels"
        | "themeDefault"
        | "classifierModel"
        | "userById"
    >;
    readonly defaultCwd: string;
    readonly folderFavorites: { list(user: User): Promise<unknown> };
    readonly harness: Pick<Harness, "abortTask" | "commit" | "snapshot">;
    readonly hidden: Parameters<typeof wrapEnv>[4];
    readonly limits: { waits(): readonly { conversationId: number; view: { until: number } }[] };
    readonly loader: Pick<ExtensionLoader, "extensionNames" | "list">;
    readonly localClassifier: { status(): unknown };
    readonly models: ModelRuntime;
    readonly pip: { available(user: User): boolean };
    readonly pipCompaction: { readonly compactAt: number };
    readonly providers: { modelsChanged(): void };
    readonly schedules: { readonly limits: { readonly repeatMinutes: number } };
    readonly secrets: { sync(): void };
    readonly settings: SettingsManager;
    readonly signInNeeded: (provider: string) => boolean;
    readonly spend: {
        spentBySession(): Map<ConversationId, number>;
        conversationSpent(id: ConversationId): number;
        sessionSpent(root: ConversationId): number;
        budgetSpent(root: ConversationId): number;
    };
    readonly startedAt: number;
    readonly supervised: boolean;
    readonly surfacePending: { cancelRevoked(personId?: string): Promise<void> };
    readonly themes: { list(includeHidden?: boolean): unknown };
    readonly webs: Pick<ExtensionWebs, "clients" | "commands">;
    readonly workspace: { checkDirectory(cwd: string): string; inRepository(cwd: string): boolean };
    readonly appRoot: string;
    readonly bootHead: string | undefined;
    canSee(user: User, id: ConversationId): boolean;
    cwdOf(id: ConversationId): string;
    guardStatus(): Promise<unknown>;
    log(line: string): void;
    now(): number;
    refreshViews(): void;
    rootOf(id: ConversationId): ConversationId;
    runStop(id: ConversationId): RunStop | undefined;
    steeringUser(id: ConversationId, personId: string | undefined): User | undefined;
    streamSettings(): { timeoutMs: number; maxRetryDelayMs?: number; maxRetries?: number };
    subagentsBySession(): Map<string, SubagentEntry[]>;
}

export function buildHarnessSettings(
    state: AppState,
    deps: Pick<AppSessionsDeps, "config" | "log" | "models" | "settings" | "streamSettings">,
): HarnessSettings {
    const settings = deps.settings;

    const safe = <T>(read: () => T): T | undefined => {
        try {
            return read();
        } catch {
            return undefined;
        }
    };

    const knownModels = (): readonly ReserveModel[] => {
        const now = Date.now();
        const providers = safe(() => deps.models.getProviders()) ?? [];
        const cached = state.modelCache;

        if (
            cached === undefined ||
            now - cached.at >= 5_000 ||
            providers.length !== cached.providers.length ||
            providers.some((provider, index) => provider !== cached.providers[index])
        ) {
            state.modelCache = {
                models: safe(() => deps.models.getModels()) ?? [],
                providers,
                at: now,
            };
        }

        return state.modelCache!.models;
    };

    const compaction = compactionReader(
        settings,
        (line) => deps.log(line),
        knownModels,
        () => deps.config.modelAutoCompactAt,
    );

    return {
        restartLimit: Infinity,
        get extensions() {
            return state.registry
                ?.snapshot()
                .installed()
                .filter((extension) => extension.name !== PIP_EXTENSION);
        },
        get stream() {
            return deps.streamSettings();
        },
        get compaction() {
            return safe(compaction) ?? {};
        },
        get retry() {
            return safe(() => settings.getRetrySettings()) ?? {};
        },
        get steeringMode() {
            return safe(() => settings.getSettings().steeringMode) ?? "all";
        },
        get followUpMode() {
            return safe(() => settings.getSettings().followUpMode) ?? "all";
        },
    } as HarnessSettings;
}

export async function buildModelList(
    deps: Pick<AppSessionsDeps, "models" | "settings" | "signInNeeded">,
) {
    const configured = deps.settings.getEnabledModels();
    const patterns = Array.isArray(configured)
        ? configured.filter((pattern): pattern is string => typeof pattern === "string")
        : [];
    const { scopedModels } =
        patterns.length > 0
            ? await resolveModelScopeWithDiagnostics(patterns, deps.models).catch(() => ({
                  scopedModels: [],
              }))
            : { scopedModels: [] };

    return modelList(deps.models, deps.signInNeeded, scopedModels);
}

export async function buildHello(
    deps: Omit<AppSessionsDeps, "appRoot" | "bootHead" | "subagentsBySession">,
    user: User,
) {
    return {
        user: helloUser(user),
        models: await buildModelList(deps),
        guard: await deps.guardStatus(),
        server: {
            pocketVersion: pocketVersion(),
            supervised: deps.supervised,
            startedAt: deps.startedAt,
            home: homedir(),
            defaultCwd: deps.defaultCwd,
            extensions: deps.loader.extensionNames(),
            scheduleRepeatMinutes: deps.schedules.limits.repeatMinutes,
            ui: browserModules(deps),
            extensionCommands: deps.webs.commands(),
            refreshModels: true,
            peeks: true,
            switches: true,
            build: deps.build,
            deviceCache: process.env.PI_POCKET_SESSION_CACHE !== "off",
            now: Date.now(),
            defaultModel: deps.config.defaultModel ?? null,
            themeDefault: deps.config.themeDefault ?? null,
            subagentModels: [...deps.config.subagentModels],
            classifierModel: deps.config.classifierModel ?? null,
            localClassifier: deps.localClassifier.status(),
            pip: deps.pip.available(user),
            pipCompactAt: deps.pipCompaction.compactAt,
            modelAutoCompactAt: { ...deps.config.modelAutoCompactAt },
            limitWaitHours: deps.config.limitWaitHours,
        },
        folderFavorites: await deps.folderFavorites.list(user),
        themes: deps.themes.list(true),
    };
}

function browserModules(deps: Pick<AppSessionsDeps, "loader" | "webs">) {
    const tools = new Map(
        deps.loader
            .list()
            .map((each) => [
                each.file.replace(/\.ts$/, ""),
                each.extensions.flatMap((extension) => extension.tools),
            ]),
    );

    return deps.webs.clients().map((each) => ({ ...each, tools: tools.get(each.module) ?? [] }));
}

export function buildRuntimeFacts(
    deps: Pick<AppSessionsDeps, "background" | "build" | "startedAt">,
    extras: Pick<AppSessionsDeps, "appRoot" | "bootHead">,
): string {
    const boot = new Date(deps.startedAt).toISOString().slice(0, 16).replace("T", " ") + "Z";
    const currentHead = readGitHeadSync(extras.appRoot);
    const buildPart =
        extras.bootHead === undefined
            ? `build ${deps.build.slice(0, 7)}`
            : `build ${extras.bootHead} (restart needed: ${currentHead !== undefined && currentHead !== extras.bootHead ? "yes" : "no"})`;
    const cores = Math.max(1, cpus().length);
    const load1 = loadavg()[0] ?? 0;
    const pressure = load1 > cores * 0.75 ? "high" : "normal";
    const heavy = deps.background.activeHeavyTurns();
    const heavyPart = heavy > 0 ? `, heavy jobs active` : "";

    return `Runtime: up since ${boot}, ${buildPart}; host load ${pressure}${heavyPart}.`;
}

export function buildSessions(
    state: AppState,
    deps: Pick<
        AppSessionsDeps,
        "approvals" | "background" | "limits" | "rootOf" | "runStop" | "spend"
    >,
    getSubagentsBySession: () => Map<string, SubagentEntry[]>,
) {
    const waiting = new Set(
        deps.approvals.all().map((approval) => String(deps.rootOf(approval.conversationId))),
    );
    const cards = new Map<string, { title: string; at: number; conversationId: number }>();

    for (const [conversation, card] of state.cards) {
        const session = String(deps.rootOf(conversation));
        const kept = cards.get(session);

        if (kept === undefined || card.at < kept.at) {
            cards.set(session, { ...card, conversationId: Number(conversation) });
        }
    }

    const subagents = getSubagentsBySession();
    const asks = oldestAsks(deps);
    const spentBySession = deps.spend.spentBySession();
    const limited = new Map<string, number>();

    for (const wait of deps.limits.waits()) {
        const session = String(deps.rootOf(wait.conversationId as unknown as ConversationId));

        limited.set(session, Math.min(limited.get(session) ?? Infinity, wait.view.until));
    }

    return Object.entries(state.sessions)
        .filter(([, meta]) => meta.pip === undefined)
        .map(([id, meta]) => {
            const cid = Number(id) as unknown as ConversationId;
            const model = state.agents.get(cid)?.model;
            const busy = state.busy.has(cid);
            const endedAt = state.endedAt.get(cid);
            const counts = countSubagents(subagents.get(id) ?? []);
            const background = state.background.get(cid);
            const backgroundQueued =
                background !== undefined && background > 0 ? deps.background.queuedCount(cid) : 0;
            const spent = spentBySession.get(cid) ?? 0;
            const failure = state.failed.get(cid);
            const failedAgents = failedSubagents(subagents.get(id) ?? []);
            const ask = asks.get(id);
            const card = cards.get(id);
            const runAt = busy ? state.runAt.get(cid) : undefined;
            const stopped = deps.runStop(cid);
            const queued = state.inbox.get(cid);
            const step = state.steps.get(cid);
            const { linkedFrom, step: _step, ...shown } = meta;
            const origin =
                linkedFrom === undefined ? undefined : state.sessions[String(linkedFrom.id)];
            const visibleOrigin = origin !== undefined && origin.pip === undefined;

            const linkage: { linkedFrom?: SessionMeta["linkedFrom"]; linkedOrigin?: true } =
                linkedFrom === undefined
                    ? {}
                    : visibleOrigin
                      ? { linkedFrom }
                      : { linkedOrigin: true };

            return {
                id: Number(id),
                ...shown,
                ...linkage,
                ...(step === undefined ? {} : { step }),
                busy,
                waiting: waiting.has(id) || card !== undefined,
                ...(card === undefined ? {} : { card }),
                ...(runAt === undefined ? {} : { runAt }),
                ...(stopped === undefined ? {} : { stopped }),
                ...(queued === undefined ? {} : { queued }),
                ...(limited.has(id) ? { limited: limited.get(id)! } : {}),
                ...(endedAt === undefined ? {} : { endedAt }),
                ...(failure === undefined ? {} : { failed: true, failure }),
                ...(failedAgents.length === 0 ? {} : { failedAgents }),
                ...(ask === undefined ? {} : { approval: ask }),
                ...(model === undefined ? {} : { model: model.modelId }),
                ...(counts === undefined ? {} : { subagents: counts }),
                ...(background === undefined ? {} : { background }),
                ...(backgroundQueued > 0 ? { backgroundQueued } : {}),
                ...(spent >= 0.01 ? { spend: Math.round(spent * 100) / 100 } : {}),
            };
        })
        .sort((a, b) => b.updatedAt - a.updatedAt);
}

function oldestAsks(deps: Pick<AppSessionsDeps, "approvals" | "rootOf">): Map<string, SessionAsk> {
    const asks = new Map<string, SessionAsk>();

    for (const request of deps.approvals.all()) {
        const session = String(deps.rootOf(request.conversationId));
        const kept = asks.get(session);

        if (kept !== undefined && kept.at <= request.createdAt) {
            kept.count++;

            continue;
        }

        asks.set(session, {
            id: request.id,
            conversationId: Number(request.conversationId),
            tool: request.tool,
            subject: request.subject.slice(0, ASK_SUBJECT),
            reason: request.reason.slice(0, ASK_REASON),
            ...(request.requestedBy === undefined ? {} : { requestedBy: request.requestedBy }),
            ...(request.form === undefined ? {} : { form: true as const }),
            at: request.createdAt,
            count: (kept?.count ?? 0) + 1,
        });
    }

    return asks;
}

export function subagentModel(
    state: AppState,
    deps: Pick<AppSessionsDeps, "models">,
    id: ConversationId,
): SubagentModel | undefined {
    const agent = state.agents.get(id);
    const ref = agent?.model;

    if (ref === undefined) {
        return undefined;
    }

    const parent = state.parents.get(id);
    const theirs = parent === undefined ? undefined : state.agents.get(parent)?.model;

    return {
        name: deps.models.getModel(ref.provider, ref.modelId)?.name ?? ref.modelId,
        ...(agent?.thinkingLevel === undefined ? {} : { thinking: agent.thinkingLevel }),
        ...(theirs !== undefined &&
        (theirs.provider !== ref.provider || theirs.modelId !== ref.modelId)
            ? { other: true as const }
            : {}),
    };
}

export function buildConversationInfo(
    state: AppState,
    deps: Pick<AppSessionsDeps, "defaultCwd" | "rootOf" | "spend" | "workspace">,
    room: Room,
) {
    const meta = state.sessions[String(room.id)];
    const agent = (room.value?.docs["pi.agent"] ?? {}) as AgentState;
    const forkedFrom = meta?.forkedFrom;
    const root = deps.rootOf(room.id);
    const subagent = meta === undefined && room.parent !== undefined;
    const budget = subagent ? undefined : state.sessions[String(root)]?.budget;

    return {
        id: room.id,
        kind:
            meta === undefined
                ? room.parent === undefined
                    ? "conversation"
                    : "subagent"
                : "session",
        title:
            meta?.title ??
            room.subagentName ??
            (meta === undefined ? `Conversation ${String(room.id)}` : "New session"),
        cwd: agent.cwd ?? meta?.cwd ?? deps.defaultCwd,
        archived: meta?.archived === true,
        ...(meta?.pip === undefined ? {} : { pip: true }),
        ...(room.parent === undefined ? {} : { parent: room.parent }),
        ...(room.subagentName === undefined ? {} : { subagentName: room.subagentName }),
        ...(forkedFrom === undefined ? {} : { forkedFrom }),
        spend: {
            spent: subagent
                ? deps.spend.conversationSpent(room.id)
                : budget === undefined
                  ? deps.spend.sessionSpent(root)
                  : deps.spend.budgetSpent(root),
            ...(budget === undefined ? {} : { budget }),
        },
        ...(meta?.worktree === undefined
            ? {}
            : { worktree: { branch: meta.worktree.branch, source: meta.worktree.source } }),
        ...(meta === undefined
            ? {}
            : { inRepository: deps.workspace.inRepository(agent.cwd ?? meta.cwd) }),
    };
}

export async function noteSessionStop(
    state: AppState,
    deps: Pick<AppSessionsDeps, "harness" | "now">,
    id: ConversationId,
    stop: Omit<RunStop, "at">,
    task?: NonNullable<LiveState["run"]>["taskId"],
): Promise<void> {
    if (state.sessions[String(id)] === undefined) {
        return;
    }

    await deps.harness.commit(async (tx) => {
        const run = (await tx.doc(LiveDoc, id)).run;

        if (run !== undefined && (task === undefined || run.taskId === task)) {
            const record = await tx.doc(RunFailureDoc, id);

            record.stop = { ...stop, at: deps.now() };

            if (stop.by === "lead") {
                const inputs: number[] = [];

                for (const subId of run.inputs) {
                    const entry = (await tx.submission(subId))?.entry;

                    if (entry !== undefined) {
                        inputs.push(Number(entry));
                    }
                }

                if (inputs.length > 0) {
                    const kept = new Set(record.suppressed ?? []);

                    for (const entry of inputs) {
                        kept.add(entry);
                    }

                    record.suppressed = [...kept].slice(-20);
                }
            }
        }
    }, context);
}

export function cannotAllowApproval(
    deps: Pick<AppSessionsDeps, "steeringUser">,
    user: User,
    request: ApprovalRequest,
): string | undefined {
    if (request.requestedBy === undefined) {
        return "Nobody is known to have asked for this call. It can only be declined.";
    }

    if (deps.steeringUser(request.conversationId, request.requestedBy) === undefined) {
        return "The person who requested this call can no longer steer here.";
    }

    if (request.form !== undefined && request.requestedBy !== user.id) {
        return "Only the person Pi works for here can answer this.";
    }

    return undefined;
}

export async function answerSessionApproval(
    deps: Pick<
        AppSessionsDeps,
        "approvals" | "canSee" | "config" | "harness" | "log" | "steeringUser"
    >,
    id: string,
    allow: boolean,
    user: User,
    values?: unknown,
): Promise<boolean> {
    const current = deps.config.userById(user.id);

    if (current === undefined) {
        return false;
    }

    const request = deps.approvals.all().find((each) => each.id === id);

    if (request === undefined || !deps.canSee(current, request.conversationId)) {
        return false;
    }

    const refused = allow ? cannotAllowApproval(deps, current, request) : undefined;

    if (refused !== undefined) {
        throw new AppError("forbidden", refused);
    }

    let given: Record<string, string> | undefined;

    if (allow && request.form !== undefined) {
        try {
            given = checkValues(request.form.fields, values);
        } catch (error) {
            throw new AppError("invalid", describe(error));
        }
    }

    if (
        !deps.approvals.answer(id, {
            allow,
            by: user.name,
            ...(given === undefined ? {} : { values: given }),
        })
    ) {
        return false;
    }

    const conversationId = request.conversationId;

    if (request.callId !== undefined) {
        const callId = request.callId;

        await deps.harness
            .commit(async (tx) => {
                (await tx.doc(DecisionsDoc, conversationId)).calls[callId] = {
                    allow,
                    by: user.name,
                    userId: user.id,
                    at: Date.now(),
                    ...(request.form === undefined ? {} : { ask: true as const }),
                };
            }, context)
            .catch((error: unknown) => deps.log(`decision not recorded: ${describe(error)}`));
    }

    return true;
}

export async function cancelRevokedRuns(
    state: AppState,
    deps: Pick<
        AppSessionsDeps,
        "attribution" | "commands" | "config" | "harness" | "now" | "surfacePending"
    >,
    conversations: Iterable<ConversationId>,
    personId?: string,
): Promise<void> {
    const queues = deps.commands.pruneQueued(conversations, personId);
    const revoked = new Set(deps.attribution.revokedRuns(state.busy, personId));
    const who = personId === undefined ? undefined : deps.config.userById(personId)?.name;
    const stops = [...state.busy]
        .filter(([, task]) => revoked.has(task))
        .map(async ([id, task]) => {
            const noted = noteSessionStop(
                state,
                deps,
                id,
                { by: "access", ...(who === undefined ? {} : { who }) },
                task,
            );

            await Promise.all([noted, deps.harness.abortTask(task, context)]);
        });

    await Promise.all([queues, deps.surfacePending.cancelRevoked(personId), ...stops]);
}

export function registerWorkspaceProvider(
    state: AppState,
    deps: Pick<AppSessionsDeps, "refreshViews">,
    scheme: string,
    provider: WorkspaceProvider,
): () => void {
    if (
        !/^[a-z][a-z0-9+.-]+$/i.test(scheme) ||
        typeof provider?.env !== "function" ||
        typeof provider?.resolveCwd !== "function" ||
        (provider.isolated !== undefined && typeof provider.isolated !== "boolean") ||
        (provider.disposeWorkspace !== undefined &&
            typeof provider.disposeWorkspace !== "function") ||
        (provider.unavailable !== undefined && typeof provider.unavailable !== "function")
    ) {
        throw new Error("Invalid workspace provider registration");
    }

    const key = scheme.toLowerCase();
    const token = Symbol(key);
    const registrations = state.workspaceProviders.get(key) ?? [];

    registrations.push({ token, provider });
    state.workspaceProviders.set(key, registrations);
    deps.refreshViews();

    return () => {
        const live = state.workspaceProviders.get(key);
        const index = live?.findIndex((entry) => entry.token === token) ?? -1;

        if (index >= 0) {
            live!.splice(index, 1);

            if (live!.length === 0) {
                state.workspaceProviders.delete(key);
            }

            deps.refreshViews();
        }
    };
}

export function workspaceUnavailable(state: AppState, cwd: string): string | undefined {
    const scheme = workspaceScheme(cwd);

    if (scheme === undefined) {
        return undefined;
    }

    const provider = state.workspaceProviders.get(scheme)?.at(-1)?.provider;

    if (provider === undefined) {
        return scheme === "gondolin"
            ? "Gondolin sandboxes are turned off in Extensions."
            : undefined;
    }

    return typeof provider.unavailable === "function" ? provider.unavailable(cwd) : undefined;
}

export function isIsolatedWorkspace(state: AppState, cwd: string): boolean {
    const scheme = workspaceScheme(cwd);

    if (scheme === undefined) {
        return false;
    }

    const provider = state.workspaceProviders.get(scheme)?.at(-1)?.provider;

    return provider === undefined || provider.isolated === true;
}

export async function resolveWorkspaceCwd(
    state: AppState,
    deps: Pick<AppSessionsDeps, "workspace">,
    cwd: string,
    signal?: AbortSignal,
): Promise<string> {
    const scheme = workspaceScheme(cwd);

    if (scheme === undefined) {
        return deps.workspace.checkDirectory(cwd);
    }

    const registration = state.workspaceProviders.get(scheme)?.at(-1);

    if (registration === undefined) {
        throw new AppError(
            "invalid",
            `No workspace provider is registered for URI scheme ${scheme}`,
        );
    }

    signal?.throwIfAborted();
    const canonical = await registration.provider.resolveCwd(cwd, signal);

    if (state.workspaceProviders.get(scheme)?.at(-1)?.token !== registration.token) {
        throw new AppError(
            "conflict",
            `Workspace provider ${scheme} changed while resolving the workspace URI`,
        );
    }

    signal?.throwIfAborted();

    if (typeof canonical !== "string" || workspaceScheme(canonical) !== scheme) {
        throw new Error(`Workspace provider ${scheme} returned an invalid canonical URI`);
    }

    return canonical;
}

export function buildExecutionEnv(
    state: AppState,
    deps: Pick<AppSessionsDeps, "background" | "commandEnvs" | "cwdOf" | "hidden" | "secrets">,
    id: ConversationId,
): ExecutionEnv {
    const cwd = deps.cwdOf(id);

    deps.secrets.sync();

    return withQuietLimit(
        wrapEnv(
            plainEnv(state, cwd),
            Number(id),
            cwd,
            isIsolatedWorkspace(state, cwd) ? undefined : deps.commandEnvs,
            deps.hidden,
        ),
        () => deps.background.commandQuietMs,
    );
}

function plainEnv(state: AppState, cwd: string): ExecutionEnv {
    const scheme = workspaceScheme(cwd);

    if (scheme !== undefined) {
        const provider = state.workspaceProviders.get(scheme)?.at(-1)?.provider;

        if (provider === undefined) {
            throw new Error(`No workspace provider is registered for URI scheme ${scheme}`);
        }

        return provider.env(cwd);
    }

    let env = state.envs.get(cwd);

    if (env === undefined) {
        env = new NodeExecutionEnv({ cwd });
        state.envs.set(cwd, env);
    }

    return env;
}

export function disposeWorkspace(
    state: AppState,
    deps: Pick<AppSessionsDeps, "log">,
    cwd: string,
): void {
    const scheme = workspaceScheme(cwd);

    if (scheme === undefined) {
        return;
    }

    const provider = state.workspaceProviders.get(scheme)?.at(-1)?.provider;

    if (provider?.disposeWorkspace === undefined) {
        return;
    }

    void Promise.resolve()
        .then(() => provider.disposeWorkspace!(cwd))
        .catch((error: unknown) => {
            deps.log(`Workspace dispose failed for ${cwd}: ${describe(error)}`);
        });
}

export function registerModelProvider(
    state: AppState,
    deps: Pick<AppSessionsDeps, "log" | "models" | "providers">,
    provider: string,
    config: ProviderConfig,
): () => void {
    const token = Symbol(provider);
    const registrations = state.modelProviders.get(provider) ?? [];
    const previous = registrations.at(-1);

    if (previous !== undefined) {
        deps.models.unregisterProvider(provider);
    }

    try {
        deps.models.registerProvider(provider, config);
    } catch (error) {
        if (previous !== undefined) {
            deps.models.registerProvider(provider, previous.config);
        }

        throw error;
    }

    registrations.push({ token, config });
    state.modelProviders.set(provider, registrations);
    modelProviderChanged(state, deps, provider);

    return () => removeModelProvider(state, deps, provider, token);
}

function removeModelProvider(
    state: AppState,
    deps: Pick<AppSessionsDeps, "log" | "models" | "providers">,
    provider: string,
    token: symbol,
): void {
    const registrations = state.modelProviders.get(provider);
    const index = registrations?.findIndex((registration) => registration.token === token) ?? -1;

    if (registrations === undefined || index < 0) {
        return;
    }

    const inForce = index === registrations.length - 1;

    registrations.splice(index, 1);

    if (registrations.length === 0) {
        state.modelProviders.delete(provider);
    }

    if (!inForce) {
        return;
    }

    deps.models.unregisterProvider(provider);
    const before = registrations.at(-1);

    if (before !== undefined) {
        try {
            deps.models.registerProvider(provider, before.config);
        } catch (error) {
            deps.log(`Model provider ${provider} could not be put back: ${describe(error)}`);
        }
    }

    modelProviderChanged(state, deps, provider);
}

export async function stopToolCall(
    deps: Pick<AppSessionsDeps, "harness">,
    id: ConversationId,
    callId: string,
): Promise<boolean> {
    const live = await deps.harness.snapshot(LiveDoc, id, context);
    const slot = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].find(
        (each) => each.callId === callId && each.status === "running",
    );

    if (slot?.taskId === undefined) {
        return false;
    }

    await deps.harness.abortTask(slot.taskId, context);

    return true;
}

export async function conversationOfSession(
    state: AppState,
    deps: Pick<AppSessionsDeps, "harness">,
    sessionId: string,
): Promise<number | undefined> {
    for (const id of new Set([...state.busy.keys(), ...state.compacting])) {
        const mine = await deps.harness.snapshot(ProviderDoc, id, context).catch(() => undefined);

        if (mine?.sessionId === sessionId) {
            return Number(id);
        }
    }

    return undefined;
}

export function linkedFamilyIds(state: AppState, source: ConversationId): number[] {
    const start = Number(source);
    const startMeta = state.sessions[String(start)];

    if (startMeta === undefined || startMeta.pip !== undefined) {
        return [];
    }

    const visible = (id: number): boolean => {
        const meta = state.sessions[String(id)];

        return meta !== undefined && meta.pip === undefined;
    };

    const found = new Set<number>([start]);
    const queue: number[] = [start];

    for (let at = 0; at < queue.length; at++) {
        const current = queue[at]!;
        const origin = state.sessions[String(current)]?.linkedFrom?.id;

        if (origin !== undefined && !found.has(origin) && visible(origin)) {
            found.add(origin);
            queue.push(origin);
        }

        const children = state.linkedChildren.get(current);

        if (children !== undefined) {
            for (const child of children) {
                if (!found.has(child) && visible(child)) {
                    found.add(child);
                    queue.push(child);
                }
            }
        }
    }

    return [...found];
}

export function readStreamSettings(settings: SettingsManager): {
    timeoutMs: number;
    maxRetryDelayMs?: number;
    maxRetries?: number;
} {
    const read = <T>(get: () => T): T | undefined => {
        try {
            return get();
        } catch {
            return undefined;
        }
    };

    const provider = read(() => settings.getProviderRetrySettings());
    const idle = read(() => settings.getHttpIdleTimeoutMs()) ?? 300_000;

    return {
        timeoutMs: provider?.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
        ...(provider?.maxRetryDelayMs === undefined
            ? {}
            : { maxRetryDelayMs: provider.maxRetryDelayMs }),
        ...(provider?.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
    };
}

export async function classifyRunOutcome(
    webs: Pick<ExtensionWebs, "serviceOf">,
    hidden: { replace(text: string, id: ConversationId): string },
    id: ConversationId,
    answerId: number,
    answer: string,
): Promise<string | undefined> {
    const service = webs.serviceOf("run-outcomes") as RunOutcomes | undefined;

    if (service === undefined) {
        return undefined;
    }

    try {
        return await service.label(`${String(id)}:${answerId}`, hidden.replace(answer, id));
    } catch {
        return undefined;
    }
}

export function buildSubagentsBoard(
    state: AppState,
    bySession: Map<string, SubagentEntry[]>,
): SubagentEntry[] {
    const all: SubagentEntry[] = [];

    for (const [id, list] of bySession) {
        if (state.sessions[id]?.archived === true && !list.some((entry) => entry.busy)) {
            continue;
        }

        all.push(...boardSubagents(list));
    }

    return all;
}

export async function openConversationRoom(
    state: AppState,
    harness: Pick<Harness, "conversation">,
    id: ConversationId,
    createRoom: (id: ConversationId) => Room,
): Promise<Room> {
    let pending = state.rooms.get(id);

    if (pending === undefined) {
        pending = (async () => {
            const conversation = await harness.conversation(id, context);

            if (conversation === undefined) {
                throw new AppError("not_found", `Conversation ${String(id)} does not exist`);
            }

            const room = createRoom(id);

            await room.open(conversation);

            return room;
        })();
        state.rooms.set(id, pending);
        pending.catch(() => state.rooms.delete(id));
    }

    return pending;
}

export function releaseConversationRoom(state: AppState, room: Room): void {
    if (room.clients.size === 0 && room.peekers.size === 0) {
        room.closeLater(() => state.rooms.delete(room.id));
    }
}

export function rootConversationOf(state: AppState, id: ConversationId): ConversationId {
    let current = id;

    for (let depth = 0; depth < 32; depth++) {
        const parent = state.parents.get(current);

        if (parent === undefined) {
            return current;
        }

        current = parent;
    }

    return current;
}

export function conversationsOfRoot(state: AppState, root: ConversationId): ConversationId[] {
    return [
        ...new Set([
            root,
            ...[...state.agents.keys()].filter((id) => rootConversationOf(state, id) === root),
        ]),
    ];
}

export function isWaitingForPerson(
    state: AppState,
    approvals: { all(): readonly ApprovalRequest[] },
    id: ConversationId,
): boolean {
    for (const approval of approvals.all()) {
        if (rootConversationOf(state, approval.conversationId) === id) {
            return true;
        }
    }

    for (const conversation of state.cards.keys()) {
        if (rootConversationOf(state, conversation) === id) {
            return true;
        }
    }

    return false;
}

export function resolveBackgroundFolder(
    state: AppState,
    managedStorage: {
        verifiedFolder(kind: string, name: string, proof: unknown): string | undefined;
        folder(kind: string, name: string, create?: boolean): string | undefined;
    },
    id: ConversationId,
    create = false,
): string | undefined {
    const name = String(id);

    if (state.removed.has(name)) {
        return create
            ? undefined
            : managedStorage.verifiedFolder("background", name, state.removed.get(name));
    }

    const meta = state.sessions[name];

    return meta !== undefined && meta.pip === undefined
        ? managedStorage.folder("background", name, create)
        : undefined;
}

export async function loadAgentState(
    state: AppState,
    harness: Pick<Harness, "snapshot">,
    id: ConversationId,
): Promise<AgentState | undefined> {
    return (
        state.agents.get(id) ??
        ((await harness.snapshot(AgentDoc, id, context)) as AgentState | undefined)
    );
}

export async function openConversationOrThrow(
    harness: Pick<Harness, "conversation">,
    id: ConversationId,
): Promise<Conversation> {
    const conversation = await harness.conversation(id, context);

    if (conversation === undefined) {
        throw new AppError("not_found", `Conversation ${String(id)} does not exist`);
    }

    return conversation;
}

function modelProviderChanged(
    state: AppState,
    deps: Pick<AppSessionsDeps, "log" | "models" | "providers">,
    provider: string,
): void {
    state.modelCache = undefined;

    if (state.closing !== undefined) {
        return;
    }

    void deps.models
        .refresh({ allowNetwork: false, providers: [provider] })
        .catch((error: unknown) => {
            deps.log(`Model provider ${provider} not refreshed: ${describe(error)}`);
        })
        .finally(() => {
            if (state.closing === undefined) {
                deps.providers.modelsChanged();
            }
        });
}
