/**
 * The `PocketHost` given to every extension module: its parts, and functions over the app. Built once after the
 * registry and before the extension loader.
 */
import {
    getAgentDir,
    type ModelRuntime,
    type ProviderConfig,
    type SettingsManager,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import type { ConversationId, Registry, Tx } from "@earendil-works/pi-durable";
import type { Alerts } from "../conversation/alerts.ts";
import type { AppEventBus } from "../kernel/app-events.ts";
import type { BackgroundTasks } from "../execution/background/index.ts";
import type { Browsers } from "../browser/index.ts";
import { classifyThrough } from "../models/classify.ts";
import type { ConfigStore } from "../kernel/config.ts";
import type { ExtensionCompaction } from "../orchestration/extension-compaction.ts";
import { ask, type AskDeps, browserFor } from "./points.ts";
import type { ExtensionSessions } from "../orchestration/extension-sessions.ts";
import { defang, quoted } from "../infra/fence.ts";
import type { Goals } from "../execution/goals.ts";
import type { CommandEnvs, HiddenValues } from "../conversation/hidden.ts";
import type { Approvals, ModelRequestShaper, PocketHost, WorkspaceProvider } from "./host.ts";
import type { Inbox, InboxDelivery } from "../conversation/inbox.ts";
import { type JobSupervisionDeps, readJobSupervision } from "../execution/job-supervision.ts";
import type { LancetGuard } from "../models/lancet.ts";
import type { LimitGate } from "../models/limit-gate.ts";
import type { LinkedSessions } from "../orchestration/linked-sessions/index.ts";
import type { LocalClassifier } from "../models/local-classifier/index.ts";
import type { Memory } from "../assistant/memory.ts";
import { modelInfo, resolveModel, type SignInNeeded, THINKING_LEVELS } from "../models/models.ts";
import {
    type PendingApprovalsDeps,
    pendingApprovalsFor,
} from "../conversation/pending-approvals.ts";
import type { Pip } from "../assistant/pip/index.ts";
import type { PipCompaction } from "../assistant/pip/compact.ts";
import type { Providers } from "../models/providers.ts";
import { createPublicFetch } from "../infra/public-fetch.ts";
import type { RepoWatches } from "../execution/repo-watches.ts";
import type { Schedules } from "../execution/schedules.ts";
import type { SessionCleanup } from "../conversation/session-cleanup.ts";
import type { Spend } from "../models/spend.ts";
import {
    fromRelay,
    prepareRelay,
    recordEcho,
    recordSent,
    type PreparedRelay,
    type RelayDeps,
    type RelayEcho,
    type RelayMessage,
    type RelayReceipt,
    type SurfaceWhere,
} from "../surfaces/relay.ts";
import type { TranscriptRecall } from "../assistant/transcript-recall.ts";
import type { TurnNotes } from "../conversation/turn-notes.ts";
import { pocketVersion } from "../kernel/versions.ts";
import type { Watches } from "../execution/watches.ts";

export type HostFactoryDeps = AskDeps &
    PendingApprovalsDeps &
    JobSupervisionDeps &
    RelayDeps & {
        readonly alerts: Pick<Alerts, "ownerAlert">;
        readonly approvals: Approvals;
        readonly background: BackgroundTasks;
        readonly browsers: Browsers;
        readonly commandEnvs: Pick<CommandEnvs, "add">;
        readonly commands: { gate(tx: Tx, id: ConversationId): Promise<void> };
        readonly config: Pick<ConfigStore, "classifierModel" | "subagentModels" | "userById">;
        readonly dataDir: string;
        readonly events: Pick<AppEventBus, "on">;
        readonly extensionCompaction: ExtensionCompaction;
        readonly extensionSessions: ExtensionSessions;
        readonly goals: Goals;
        readonly guard: LancetGuard;
        readonly hidden: Pick<HiddenValues, "add" | "replace">;
        readonly inbox: Pick<Inbox, "deliver">;
        readonly limits: Pick<LimitGate, "waits">;
        readonly linkedSessions: LinkedSessions;
        readonly localClassifier: LocalClassifier;
        readonly memory: Memory;
        readonly models: ModelRuntime;
        readonly pip: Pip;
        readonly pipCompaction: PipCompaction;
        readonly providers: Pick<Providers, "problem">;
        readonly repoWatches: RepoWatches;
        readonly schedules: Schedules;
        readonly sessionCleanup: SessionCleanup;
        readonly settings: Pick<SettingsManager, "getSkillPaths">;
        readonly signInNeeded: SignInNeeded;
        readonly spend: Pick<Spend, "heldBack" | "onLimitsChanged">;
        readonly transcriptRecall: TranscriptRecall;
        readonly turnNotes: Pick<TurnNotes, "add">;
        readonly watches: Watches;
        browserOn(): boolean;
        classifyRunOutcome(
            id: ConversationId,
            answerId: number,
            answer: string,
        ): Promise<string | undefined>;
        cwdOf(id: ConversationId): string;
        isIsolatedConversation(id: ConversationId): boolean;
        notice(
            level: "info" | "warning" | "error",
            message: string,
            conversationId?: ConversationId,
        ): void;
        registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void;
        runtimeFacts(): string;
        skills(cwd: string): Skill[];
        stopToolCall(id: ConversationId, callId: string): Promise<boolean>;
    };

/** What the host needs of the app's private state, passed in by the app. */
export type HostAccess = {
    registerModelProvider: (provider: string, config: ProviderConfig) => () => void;
    /** The app's own list of request shapers: the host adds to it and takes from it. */
    shapers: ModelRequestShaper[];
    /** Read on each `ask`: `#recover` sets it after the host is made. */
    restoredThrough: () => number;
};

export function createPocketHost(
    app: HostFactoryDeps,
    registry: Registry,
    internal: HostAccess,
): PocketHost {
    return {
        guard: app.guard,
        approvals: app.approvals,
        pendingApprovals: pendingApprovalsFor(app),
        agentDir: getAgentDir(),
        dataDir: app.dataDir,
        pocketVersion: pocketVersion(),
        runtimeFacts: () => app.runtimeFacts(),
        modelInfo: (spec) => modelInfo(app.models, spec),
        skillPaths: () => {
            try {
                return app.settings.getSkillPaths();
            } catch {
                return [];
            }
        },
        skills: (cwd) => app.skills(cwd),
        resolveModel: (spec) => resolveModel(app.models, spec, app.signInNeeded),
        subagentModels: () => app.config.subagentModels,
        modelProblem: (ref, fresh) => app.providers.problem(ref, fresh),
        classifierModel: () => app.config.classifierModel,
        classify: ((request: Parameters<PocketHost["classify"]>[0], signal?: AbortSignal) =>
            classifyThrough(
                app.models,
                request,
                app.config.classifierModel,
                app.localClassifier,
                signal,
            )) as PocketHost["classify"],
        registerModelProvider: (provider, config) =>
            internal.registerModelProvider(provider, config),
        registerWorkspaceProvider: (scheme, provider) =>
            app.registerWorkspaceProvider(scheme, provider),
        shapeModelRequests: (shape) => {
            internal.shapers.push(shape);

            return () => {
                const index = internal.shapers.indexOf(shape);

                if (index >= 0) {
                    internal.shapers.splice(index, 1);
                }
            };
        },
        fetchPublic: createPublicFetch(),
        requesterOf: (conversationId) => app.attribution.requesterOf(conversationId),
        roleOf: (personId) => (app.config.userById(personId) === undefined ? undefined : "owner"),
        canSteer: (id, personId) => app.steeringUser(id, personId) !== undefined,
        on: (event, listener) => app.events.on(event, listener),
        ask: (request, askContext) => ask(app, request, askContext, internal.restoredThrough()),
        hide: (value) => app.hidden.add(value),
        commandEnv: (provider) => app.commandEnvs.add(provider),
        annotateTurns: (name, annotate) => app.turnNotes.add(name, annotate),
        browser: (conversationId, options) =>
            app.isIsolatedConversation(conversationId)
                ? Promise.resolve(undefined)
                : browserFor(
                      app.browsers,
                      () => app.browserOn(),
                      Number(conversationId),
                      options?.open === true,
                  ),
        notice: (level, message, conversationId) => app.notice(level, message, conversationId),
        stopToolCall: (conversationId, callId) => app.stopToolCall(conversationId, callId),
        waitsForLimit: (conversationId) =>
            app.limits.waits().some((wait) => wait.conversationId === Number(conversationId)),
        classifyRunOutcome: (id, answerId, answer) => app.classifyRunOutcome(id, answerId, answer),
        redactHidden: (text, id) => app.hidden.replace(text, id),
        alertOwner: (conversationId, title, body) =>
            app.alerts.ownerAlert(conversationId, title, body),
        heldBack: (conversationId) => app.spend.heldBack(conversationId),
        stopGate: (tx, conversationId) => app.commands.gate(tx, conversationId),
        inbox: Object.freeze({
            deliver: (target: ConversationId, delivery: InboxDelivery) =>
                app.inbox.deliver(target, delivery),
            deliverCurrent: (
                target: ConversationId,
                delivery: InboxDelivery,
                checkCurrent: () => void,
            ) => app.inbox.deliver(target, delivery, checkCurrent),
        }),
        onLimitsChanged: (listener) => app.spend.onLimitsChanged(listener),
        linkedSessions: app.linkedSessions,
        sessions: app.extensionSessions,
        compaction: app.extensionCompaction,
        cwdOf: (conversationId) => app.cwdOf(conversationId),
        schedules: app.schedules,
        sessionCleanup: app.sessionCleanup,
        background: app.background,
        jobSupervision: (id, after) => readJobSupervision(app, id, undefined, after),
        goals: app.goals,
        browsers: app.browsers,
        pip: app.pip,
        pipCompaction: app.pipCompaction,
        watches: app.watches,
        repoWatches: app.repoWatches,
        memory: app.memory,
        transcriptRecall: app.transcriptRecall,
        surfaces: Object.freeze({
            prepare: (id: ConversationId, surface: string, where: SurfaceWhere) =>
                prepareRelay(app, id, surface, where),
            confirm: (
                id: ConversationId,
                surface: string,
                prepared: PreparedRelay,
                receipt: RelayReceipt,
                isCurrent: () => boolean,
            ) => recordSent(app, id, surface, prepared, receipt, isCurrent),
            echoed: (id: ConversationId, surface: string, messageId: string, echo: RelayEcho) =>
                recordEcho(app, id, surface, messageId, echo),
            fromRelay: (id: ConversationId, message: RelayMessage) => fromRelay(app, id, message),
        }),
        text: Object.freeze({ quoted, defang }),
        thinkingLevels: THINKING_LEVELS,
        toolNames: () =>
            registry
                .snapshot()
                .tools()
                .map(({ tool }) => tool.name),
    };
}
