/**
 * Narrow dependency-slice builders for the kernel app's internal modules.
 */
import type {
    ModelRuntime,
    ProviderConfig,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
    CommitPublication,
    ConversationId,
    Harness,
    HarnessSettings,
    Registry,
    Storage,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Registry as _R } from "@earendil-works/pi-durable";
import { createPocketHost } from "../extension-host/host-factory.ts";
import type { PushStore } from "../infra/push.ts";
import { sweepAssets } from "../artifacts/artifacts.ts";
import type { BrowserState } from "../browser/page.ts";
import type { Client, Room, SubagentModel } from "../conversation/room.ts";
import type { ExtensionLoader } from "../extension-host/reload.ts";
import type { PocketHost } from "../extension-host/host.ts";
import type { RunStop } from "../docs.ts";
import type { Alerts } from "../conversation/alerts.ts";
import type { Approvals } from "../extension-host/host.ts";
import type { Attribution } from "../conversation/attribution.ts";
import type { BackgroundTasks } from "../execution/background/index.ts";
import type { Browsers } from "../browser/index.ts";
import type { CacheKeeper } from "../models/cache-keeper.ts";
import type { Commands } from "../conversation/commands/index.ts";
import type { ConfigStore, User } from "../kernel/config.ts";
import type { ExtensionCommands } from "../extension-host/commands.ts";
import type { ExtensionWebs } from "../extension-host/web.ts";
import type { FolderFavorites } from "../workspace/folder-favorites.ts";
import type { AppEventBus } from "../kernel/app-events.ts";
import type { CommandEnvs, HiddenValues } from "../conversation/hidden.ts";
import type { LancetGuard } from "../security/lancet.ts";
import type { LimitGate } from "../limits/limit-gate.ts";
import type { LinkedSessions } from "../orchestration/linked-sessions/index.ts";
import type { LocalClassifier } from "../models/local-classifier/index.ts";
import type { Memory } from "../assistant/memory.ts";
import type { Pip } from "../assistant/pip/index.ts";
import type { PipCompaction } from "../assistant/pip/compact.ts";
import type { Providers } from "../models/providers.ts";
import type { Schedules } from "../execution/schedules.ts";
import type { CoreSecrets } from "../conversation/core-secrets.ts";
import type { SeenLooks } from "../conversation/seen.ts";
import type { SessionCleanup } from "../conversation/session-cleanup.ts";
import type { SessionCompaction } from "../conversation/session-compact.ts";
import type { Shell } from "../execution/shell.ts";
import type { Spend } from "../billing/spend.ts";
import type { PendingActions } from "../surfaces/pending.ts";
import type { Themes } from "../themes/index.ts";
import type { TranscriptRecall } from "../conversation/transcript-recall.ts";
import type { UsageRefresher, UsageStore } from "../limits/usage.ts";
import type { AssistantTurns } from "../assistant/assistant-turns.ts";
import type { Workspace } from "../workspace/workspace.ts";
import type { AppState, SubagentEntry } from "./types.ts";
import {
    handleCommitted,
    recoverAppState,
    subagentsBySession,
    type AppCommitsDeps,
} from "./commits.ts";
import { browserEvent, evictClient, unpeek, type AppClientsDeps } from "./clients.ts";
import {
    buildExecutionEnv,
    buildHarnessSettings,
    cancelRevokedRuns,
    disposeWorkspace,
    registerModelProvider,
    type AppSessionsDeps,
} from "./sessions.ts";
import { armWake, watchClock, type AppCloseDeps } from "./close.ts";
import { openPocketApp, type AppOpenDeps } from "./open.ts";

export interface AppHostAccess {
    readonly alerts: Alerts;
    readonly approvals: Approvals;
    readonly assistantTurns: AssistantTurns;
    readonly attribution: Attribution;
    readonly background: BackgroundTasks;
    readonly browsers: Browsers;
    readonly build: string;
    readonly cacheKeeper: CacheKeeper;
    readonly clockCheckMs: number;
    readonly commandEnvs: CommandEnvs;
    readonly commands: Commands;
    readonly config: ConfigStore;
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly events: AppEventBus;
    readonly extensionCommands: ExtensionCommands;
    readonly folderFavorites: FolderFavorites;
    readonly guard: LancetGuard;
    readonly harness: Harness;
    readonly hidden: HiddenValues;
    readonly limits: LimitGate;
    readonly linkedSessions: LinkedSessions;
    readonly loader: ExtensionLoader;
    readonly localClassifier: LocalClassifier;
    readonly lockFile: string;
    readonly memory: Memory;
    readonly models: ModelRuntime;
    readonly pip: Pip;
    readonly pipCompaction: PipCompaction;
    readonly providers: Providers;
    readonly schedules: Schedules;
    readonly secrets: CoreSecrets;
    readonly seen: SeenLooks;
    readonly sessionCleanup: SessionCleanup;
    readonly sessionCompaction: SessionCompaction;
    readonly settings: SettingsManager;
    readonly shell: Shell;
    readonly signInNeeded: (provider: string) => boolean;
    readonly spend: Spend;
    readonly startedAt: number;
    readonly supervised: boolean;
    readonly surfacePending: PendingActions;
    readonly themes: Themes;
    readonly transcriptRecall: TranscriptRecall;
    readonly usage: UsageStore;
    readonly usageRefresher: UsageRefresher;
    readonly webs: ExtensionWebs;
    readonly workspace: Workspace;
    readonly appRoot: string;
    readonly bootHead: string | undefined;
    readonly configureModels?: (models: ModelRuntime) => void;
    isActiveSession(id: ConversationId): boolean;
    createHost(
        registry: Registry,
        options: {
            registerModelProvider: (provider: string, config: ProviderConfig) => () => void;
            shapers: AppState["shapers"];
            restoredThrough: () => number;
        },
    ): PocketHost;
    cwdOf(id: ConversationId): string;
    guardOn(): boolean;
    guardStatus(): Promise<unknown>;
    hello(user: User): Promise<Record<string, unknown>>;
    isClosingError(error: unknown): boolean;
    isIsolatedConversation(id: ConversationId): boolean;
    isIsolatedWorkspace(cwd: string): boolean;
    log(line: string): void;
    notice(level: "info" | "warning" | "error", message: string): void;
    now(): number;
    ownerNotice(level: "info" | "warning" | "error", message: string): void;
    parentOf(id: ConversationId): ConversationId | undefined;
    refreshViews(): void;
    releaseRoom(room: Room): void;
    room(id: ConversationId): Promise<Room>;
    rootOf(id: ConversationId): ConversationId;
    runStop(id: ConversationId): RunStop | undefined;
    scheduleSessions(): void;
    sessions(): unknown[];
    setHarness(harness: Harness): void;
    setLoader(loader: ExtensionLoader): void;
    setModels(models: ModelRuntime): void;
    setPushStore(pushStore: PushStore): void;
    setSettings(settings: SettingsManager): void;
    activeOwner(id: ConversationId, personId: string | undefined): User | undefined;
    streamSettings(): { timeoutMs: number; maxRetryDelayMs?: number; maxRetries?: number };
    subagentModel(id: ConversationId): SubagentModel | undefined;
    subagents(user?: User): SubagentEntry[];
    subagentsBySession(): Map<string, SubagentEntry[]>;
    sweepArtifactAssets(): Promise<unknown>;
    themeDefaultStillHere(): Promise<void>;
}

export function buildCommitDeps(state: AppState, app: AppHostAccess): AppCommitsDeps {
    return {
        alerts: app.alerts,
        approvals: app.approvals,
        assistantTurns: app.assistantTurns,
        attribution: app.attribution,
        background: app.background,
        cacheKeeper: app.cacheKeeper,
        events: app.events,
        folderFavorites: app.folderFavorites,
        get harness() {
            return app.harness;
        },
        limits: app.limits,
        memory: app.memory,
        pipCompaction: app.pipCompaction,
        providers: app.providers,
        seen: app.seen,
        spend: app.spend,
        surfacePending: app.surfacePending,
        transcriptRecall: app.transcriptRecall,
        isActiveSession: (id: ConversationId) => app.isActiveSession(id),
        disposeWorkspace: (cwd: string) => disposeWorkspace(state, app, cwd),
        evict: (client: Client, message: string) => evictClient(state, app, client, message),
        isClosingError: (error: unknown) => app.isClosingError(error),
        log: (line: string) => app.log(line),
        now: app.now,
        rootOf: (id: ConversationId) => app.rootOf(id),
        scheduleSessions: () => app.scheduleSessions(),
        subagentModel: (id: ConversationId) => app.subagentModel(id),
        unpeek: (client: Client, id: ConversationId) => unpeek(state, app, client, id),
    };
}

export function buildOpenDeps(
    state: AppState,
    app: AppHostAccess,
    extras: {
        appRoot: string;
        bootHead: string | undefined;
        clockCheckMs: number;
        extraModuleDir?: string;
        configureModels: ((models: ModelRuntime) => void) | undefined;
        lockFile: string;
        setHarness(harness: Harness): void;
        setLoader(loader: ExtensionLoader): void;
        setModels(models: ModelRuntime): void;
        setPushStore(pushStore: PushStore): void;
        setSettings(settings: SettingsManager): void;
        themeDefaultStillHere(): Promise<void>;
    },
): AppOpenDeps {
    const commitDeps = buildCommitDeps(state, app);
    const closeDeps = {
        alerts: app.alerts,
        assistantTurns: app.assistantTurns,
        background: app.background,
        browsers: app.browsers,
        cacheKeeper: app.cacheKeeper,
        clockCheckMs: extras.clockCheckMs,
        commands: app.commands,
        guard: app.guard,
        get harness() {
            return app.harness;
        },
        limits: app.limits,
        get loader() {
            return app.loader;
        },
        localClassifier: app.localClassifier,
        providers: app.providers,
        sessionCleanup: app.sessionCleanup,
        spend: app.spend,
        surfacePending: app.surfacePending,
        themes: app.themes,
        transcriptRecall: app.transcriptRecall,
        log: (line: string) => app.log(line),
        now: app.now,
    };

    return {
        dataDir: app.dataDir,
        defaultCwd: app.defaultCwd,
        lockFile: extras.lockFile,
        ...(extras.extraModuleDir === undefined ? {} : { extraModuleDir: extras.extraModuleDir }),
        config: app.config,
        alerts: app.alerts,
        approvals: app.approvals,
        assistantTurns: app.assistantTurns,
        background: app.background,
        browsers: app.browsers,
        cacheKeeper: app.cacheKeeper,
        commands: app.commands,
        extensionCommands: app.extensionCommands,
        guard: app.guard,
        hidden: app.hidden,
        limits: app.limits,
        linkedSessions: app.linkedSessions,
        localClassifier: app.localClassifier,
        pip: app.pip,
        providers: app.providers,
        secrets: app.secrets,
        seen: app.seen,
        sessionCleanup: app.sessionCleanup,
        sessionCompaction: app.sessionCompaction,
        shell: app.shell,
        spend: app.spend,
        surfacePending: app.surfacePending,
        themes: app.themes,
        webs: app.webs,
        configureModels: extras.configureModels,
        armWake: (at: number | undefined) =>
            armWake(state, { ...closeDeps, harness: app.harness }, at),
        browserEvent: (id: ConversationId, browserState: BrowserState) =>
            browserEvent(id, browserState),
        cancelRevoked: (conversations: Iterable<ConversationId>) =>
            cancelRevokedRuns(state, app, conversations),
        committed: (publication: CommitPublication) =>
            handleCommitted(state, commitDeps, publication),
        createHost: (registry, opts) => createPocketHost(app as never, registry, opts),
        cwdOf: (id: ConversationId) => app.cwdOf(id),
        guardOn: () => app.guardOn(),
        harnessSettings: (): HarnessSettings => buildHarnessSettings(state, app),
        isClosingError: (error: unknown) => app.isClosingError(error),
        isIsolatedConversation: (id: ConversationId) => app.isIsolatedConversation(id),
        isIsolatedWorkspace: (cwd: string) => app.isIsolatedWorkspace(cwd),
        log: (line: string) => app.log(line),
        notice: (level, message) => app.notice(level, message),
        now: app.now,
        ownerNotice: (level, message) => app.ownerNotice(level, message),
        parentOf: (id: ConversationId) => app.parentOf(id),
        recover: (storage: Storage) => recoverAppState(state, commitDeps, storage),
        registerModelProvider: (provider: string, config: ProviderConfig) =>
            registerModelProvider(state, app, provider, config),
        rootOf: (id: ConversationId) => app.rootOf(id),
        scheduleSessions: () => app.scheduleSessions(),
        setHarness: (harness: Harness) => extras.setHarness(harness),
        setLoader: (loader: ExtensionLoader) => extras.setLoader(loader),
        setModels: (models: ModelRuntime) => extras.setModels(models),
        setPushStore: (pushStore: PushStore) => extras.setPushStore(pushStore),
        setSettings: (settings: SettingsManager) => extras.setSettings(settings),
        sweepArtifactAssets: () => sweepAssets(app as never),
        themeDefaultStillHere: () => extras.themeDefaultStillHere(),
        watchClock: () => watchClock(state, { ...closeDeps, harness: app.harness }),
        wrappedEnv: (id: ConversationId, cwd: string): ExecutionEnv =>
            buildExecutionEnv(
                state,
                {
                    background: app.background,
                    commandEnvs: app.commandEnvs,
                    hidden: app.hidden,
                    secrets: app.secrets,
                    cwdOf: () => cwd,
                },
                id,
            ),
    };
}

export async function runOpenPocketApp<T extends { close(): Promise<void> }>(
    app: T,
    state: AppState,
    extras: Parameters<typeof buildOpenDeps>[2],
    rotateOwnerToken?: boolean,
): Promise<T> {
    try {
        await openPocketApp(
            state,
            buildOpenDeps(state, app as unknown as AppHostAccess, extras),
            rotateOwnerToken,
        );
    } catch (error) {
        if (state.releaseLock !== undefined) {
            await app.close();
        }

        throw error;
    }

    return app;
}

export {
    subagentsBySession,
    type AppClientsDeps,
    type AppCloseDeps,
    type AppSessionsDeps,
    type Room,
    type RunStop,
    type SubagentEntry,
    type SubagentModel,
    sweepAssets,
};
