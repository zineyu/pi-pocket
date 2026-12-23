/**
 * Thin `PocketApp` composition root delegating lifecycle, commit projection, client streaming, and session views.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime, SettingsManager, Skill } from "@earendil-works/pi-coding-agent";
import type {
    AgentState,
    Conversation,
    ConversationId,
    Harness,
    LiveState,
    Storage,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ManagedStorage } from "../infra/managed-storage.ts";
import type { EmbedderMessage, PushStore } from "../infra/push.ts";
import { Alerts } from "../conversation/alerts.ts";
import { AssistantTurns } from "../assistant/assistant-turns.ts";
import {
    artifactAsset,
    artifactBody,
    artifactBundle,
    artifactOverview,
    type ArtifactOverviewEntry,
} from "../artifacts/reads.ts";
import { Attribution } from "../conversation/attribution.ts";
import type { Browsers } from "../browser/index.ts";
import { Commands } from "../conversation/commands/index.ts";
import { CommandEnvs, HiddenValues } from "../conversation/hidden.ts";
import { Inbox } from "../conversation/inbox.ts";
import { type Client, Room, type SubagentModel } from "../conversation/room.ts";
import { SeenLooks } from "../conversation/seen.ts";
import { SessionCleanup } from "../conversation/session-cleanup.ts";
import { SessionCompaction } from "../conversation/session-compact.ts";
import { Transcripts } from "../conversation/transcripts.ts";
import { TurnNotes } from "../conversation/turn-notes.ts";
import { ExtensionCommands } from "../extension-host/commands.ts";
import type { ExtensionWebs } from "../extension-host/web.ts";
import { type ApprovalRequest, Approvals, type WorkspaceProvider } from "../extension-host/host.ts";
import { type ExtensionInfo, ExtensionLoader } from "../extension-host/reload.ts";
import { BackgroundTasks } from "../execution/background/index.ts";
import { Goals } from "../execution/goals.ts";
import { Hooks } from "../execution/hooks.ts";
import { RepoWatches } from "../execution/repo-watches.ts";
import { Schedules } from "../execution/schedules.ts";
import { Shell } from "../execution/shell.ts";
import { Watches } from "../execution/watches.ts";
import type { CacheKeeper } from "../models/cache-keeper.ts";
import { CustomProviders } from "../models/custom-providers.ts";
import type { LancetGuard, GuardStatus } from "../security/lancet.ts";
import type { LimitGate } from "../limits/limit-gate.ts";
import type { LocalClassifier, LocalClassifierStatus } from "../models/local-classifier/index.ts";
import type { PromptTemplate, SkillCommand } from "../agent/prompts.ts";
import { Providers } from "../models/providers.ts";
import type { ProjectTrust, TrustChoice } from "../agent/skills.ts";
import { SkillsContext } from "../agent/skills-context.ts";
import { Spend } from "../billing/spend.ts";
import type {
    UsageRefresher,
    UsageRefreshResult,
    UsageSnapshot,
    UsageStore,
} from "../limits/usage.ts";
import { ExtensionCompaction } from "../orchestration/extension-compaction.ts";
import { ExtensionSessions } from "../orchestration/extension-sessions.ts";
import { LinkedSessions } from "../orchestration/linked-sessions/index.ts";
import { subagentState, type SubagentState } from "../orchestration/subagent-runs.ts";
import { Memory } from "../assistant/memory.ts";
import { Pip } from "../assistant/pip/index.ts";
import { PipCompaction } from "../assistant/pip/compact.ts";
import { TranscriptRecall } from "../conversation/transcript-recall.ts";
import { PendingActions } from "../surfaces/pending.ts";
import type { Themes } from "../themes/index.ts";
import { git as runGit, readGitHeadSync } from "../workspace/git.ts";
import { Workspace } from "../workspace/workspace.ts";
import type { RunStop, SessionMeta } from "../docs.ts";
import { AppEventBus } from "../kernel/app-events.ts";
import { presentedBuild } from "../conversation/entry-presentation.ts";
import { serverBuild } from "../kernel/build.ts";
import { APP_ROOT, ConfigStore, type User } from "../kernel/config.ts";
import { AppError, describe } from "../kernel/errors.ts";
import { FolderFavorites } from "../workspace/folder-favorites.ts";
import {
    allowSubagentModel,
    classifierModels,
    extensions,
    extensionSettings,
    guardStatus,
    localClassifierStatus,
    type OwnerSettingsAccess,
    reloadExtension,
    removeLocalClassifier,
    setClassifierModel,
    setDefaultModel,
    setExtensionEnabled,
    setExtensionSettings,
    setLimitWaitHours,
    setModelAutoCompactAt,
    setPipCompactAt,
    setSubagentModels,
    setThemeDefault,
    setupGuardModel,
    setupLocalClassifier,
    themeDefaultStillHere,
} from "./owner-settings.ts";
import { workspaceScheme } from "../kernel/paths.ts";
import type { CoreSecrets } from "../conversation/core-secrets.ts";
import {
    type AccessInfo,
    BROWSER_EXTENSION,
    createAppState,
    GUARD_FILE,
    installRequestShaping,
    MAX_PEEKS,
    type OpenOptions,
    type SubagentEntry,
    type WorktreeRuntime,
} from "./types.ts";
import { subagentsBySession } from "./commits.ts";
import {
    attachClient,
    buildUsageSnapshot,
    detachClient,
    handleLimitsChanged,
    hasEmbedders,
    isWatchingClient,
    notifyEmbedders,
    refreshClients,
    refreshUsageSnapshot,
    refreshUserClients,
    scheduleSessions,
    scheduleUsageChanged,
    sendNotice,
    sendOwnerNotice,
    setClientBoard,
    setClientPeeks,
    setClientPip,
    setClientVisible,
    switchClientTo,
} from "./clients.ts";
import {
    answerSessionApproval,
    buildConversationInfo,
    buildExecutionEnv,
    buildHello,
    buildModelList,
    buildRuntimeFacts,
    buildSessions,
    buildSubagentsBoard,
    cannotAllowApproval,
    classifyRunOutcome,
    conversationOfSession,
    conversationsOfRoot,
    isIsolatedWorkspace,
    isWaitingForPerson,
    linkedFamilyIds,
    loadAgentState,
    noteSessionStop,
    openConversationOrThrow,
    openConversationRoom,
    readStreamSettings,
    registerWorkspaceProvider,
    releaseConversationRoom,
    resolveBackgroundFolder,
    resolveWorkspaceCwd,
    rootConversationOf,
    stopToolCall,
    subagentModel,
    workspaceUnavailable,
} from "./sessions.ts";
import { closePocketApp } from "./close.ts";
import { createAppServices, startLiveWatchers, stopLiveWatchers } from "./wiring.ts";
import { runOpenPocketApp } from "./deps.ts";

export {
    type AccessInfo,
    type ArtifactOverviewEntry,
    installRequestShaping,
    MAX_PEEKS,
    type OpenOptions,
    type SubagentEntry,
    subagentState,
    type SubagentState,
};

export class PocketApp {
    readonly config: ConfigStore;
    pushStore: PushStore | undefined;
    readonly approvals = new Approvals(
        (id) => this.attribution.requesterOf(id),
        (id, by) => this.activeOwner(id, by) !== undefined,
    );
    readonly guard: LancetGuard;
    readonly localClassifier: LocalClassifier;
    readonly dataDir: string;
    readonly canonicalDataDir: string;
    readonly managedStorage: ManagedStorage;
    readonly defaultCwd: string;
    readonly supervised: boolean;
    readonly startedAt = Date.now();
    readonly #code = serverBuild();
    access: AccessInfo | undefined;
    harness!: Harness;
    models!: ModelRuntime;
    settings!: SettingsManager;
    loader!: ExtensionLoader;
    readonly commands: Commands = new Commands(this);
    readonly extensionCommands: ExtensionCommands = new ExtensionCommands(this);
    readonly linkedSessions: LinkedSessions = new LinkedSessions(this);
    readonly extensionSessions: ExtensionSessions = new ExtensionSessions(this);
    readonly extensionCompaction: ExtensionCompaction = new ExtensionCompaction(this);
    readonly alerts: Alerts = new Alerts(this);
    readonly surfacePending: PendingActions = new PendingActions(this);
    readonly providers: Providers = new Providers(this);
    readonly customProviders: CustomProviders = new CustomProviders(this);
    readonly limits: LimitGate;
    readonly usage: UsageStore;
    readonly usageRefresher: UsageRefresher;
    readonly cacheKeeper: CacheKeeper;
    readonly schedules: Schedules = new Schedules(this);
    readonly background: BackgroundTasks = new BackgroundTasks(this);
    readonly goals: Goals = new Goals(this);
    readonly shell: Shell = new Shell(this);
    readonly spend: Spend = new Spend(this);
    readonly attribution: Attribution = new Attribution(this);
    readonly workspace: Workspace = new Workspace(this);
    readonly transcripts: Transcripts = new Transcripts(this);
    readonly transcriptRecall: TranscriptRecall = new TranscriptRecall(this);
    readonly pip: Pip = new Pip(this);
    readonly assistantTurns: AssistantTurns = new AssistantTurns(this);
    readonly pipCompaction: PipCompaction = new PipCompaction(this);
    readonly sessionCompaction: SessionCompaction = new SessionCompaction(this);
    readonly watches: Watches = new Watches(this);
    readonly repoWatches: RepoWatches = new RepoWatches(this);
    readonly hooks: Hooks = new Hooks(this);
    readonly inbox: Inbox = new Inbox(this);
    readonly memory: Memory = new Memory(this);
    readonly folderFavorites: FolderFavorites = new FolderFavorites(this);
    readonly seen: SeenLooks = new SeenLooks(this);
    readonly sessionCleanup: SessionCleanup;
    readonly worktreeRuntime: WorktreeRuntime;
    readonly events = new AppEventBus((line) => this.#log(line));
    readonly hidden = new HiddenValues((id) =>
        Number(this.rootOf(id as unknown as ConversationId)),
    );
    readonly commandEnvs = new CommandEnvs((line) => this.#log(line));
    readonly turnNotes: TurnNotes = new TurnNotes(this);
    readonly themes: Themes;
    readonly browsers: Browsers;
    readonly webs: ExtensionWebs;
    readonly secrets: CoreSecrets;
    readonly #state = createAppState();
    readonly #clockCheckMs: number;
    #limitWaiting = new Set<number>();
    #watchingLive = false;
    readonly #lockFile: string;
    readonly #log: (line: string) => void;
    readonly #configureModels: ((models: ModelRuntime) => void) | undefined;
    readonly #owner: OwnerSettingsAccess = {
        refreshClients: (to) => this.#refreshClients(to),
        log: (line) => this.#log(line),
    };
    readonly #bootHead: string | undefined;
    readonly #appRoot: string;
    readonly #extraModuleDir: string | undefined;
    readonly #home: string;
    readonly now: () => number;
    reloadsPaused = false;
    readonly #skillsContext: SkillsContext;

    get build(): string {
        return presentedBuild(this.#code, this.webs.presentations());
    }

    private constructor(options: OpenOptions) {
        this.#configureModels = options.configureModels;
        this.#appRoot = options.appRoot ?? APP_ROOT;
        this.#extraModuleDir = options.extraModuleDir;
        this.#bootHead = readGitHeadSync(this.#appRoot);
        this.#home = options.home ?? (process.env.HOME || homedir());
        this.now = options.now ?? Date.now;
        this.#clockCheckMs = options.clockCheckMs ?? 30_000;
        this.dataDir = options.dataDir;
        this.defaultCwd = options.defaultCwd;
        this.supervised = options.supervised;
        this.config = new ConfigStore(options.dataDir);
        this.managedStorage = new ManagedStorage(options.dataDir);
        this.canonicalDataDir = this.managedStorage.canonicalDataDir;
        this.#lockFile = join(options.dataDir, "harness.lock");
        this.#log = options.log ?? ((line) => console.log(line));
        this.#skillsContext = new SkillsContext(this, () => this.#home);
        this.worktreeRuntime = {
            git: options.worktree?.git ?? { run: runGit },
            ...(options.worktree?.cleanup === undefined
                ? {}
                : { cleanup: options.worktree.cleanup }),
            ...(options.worktree?.probes === undefined ? {} : { probes: options.worktree.probes }),
        };

        const services = createAppServices(options, this.#state, {
            config: this.config,
            dataDir: this.dataDir,
            get harness() {
                return (servicesHost as { harness: Harness }).harness;
            },
            hidden: this.hidden,
            get models() {
                return (servicesHost as { models: ModelRuntime }).models;
            },
            providers: this.providers,
            spend: this.spend,
            alerts: this.alerts,
            conversationOfSession: (sessionId) =>
                conversationOfSession(this.#state, this, sessionId),
            limitsChanged: () => this.#limitsChanged(),
            log: (line) => this.#log(line),
            ownerNotice: (level, message) => this.ownerNotice(level, message),
            themeDefaultStillHere: () => this.#themeDefaultStillHere(),
            usageChanged: () => this.#usageChanged(),
            websChanged: () => this.#websChanged(),
        });
        const servicesHost = this;

        this.cacheKeeper = services.cacheKeeper;
        this.usage = services.usage;
        this.usageRefresher = services.usageRefresher;
        this.limits = services.limits;
        this.browsers = services.browsers;
        this.themes = services.themes;
        this.webs = services.webs;
        this.secrets = services.secrets;
        this.guard = services.guard;
        this.localClassifier = services.localClassifier;
        this.sessionCleanup = new SessionCleanup(this);
    }

    static open(options: OpenOptions): Promise<PocketApp> {
        const app = new PocketApp(options);

        return runOpenPocketApp(
            app,
            app.#state,
            {
                appRoot: app.#appRoot,
                bootHead: app.#bootHead,
                clockCheckMs: app.#clockCheckMs,
                ...(app.#extraModuleDir === undefined
                    ? {}
                    : { extraModuleDir: app.#extraModuleDir }),
                configureModels: app.#configureModels,
                lockFile: app.#lockFile,
                setHarness: (harness) => (app.harness = harness),
                setLoader: (loader) => (app.loader = loader),
                setModels: (models) => (app.models = models),
                setPushStore: (pushStore) => (app.pushStore = pushStore),
                setSettings: (settings) => (app.settings = settings),
                themeDefaultStillHere: () => app.#themeDefaultStillHere(),
            },
            options.rotateOwnerToken,
        );
    }

    #websChanged(): void {
        if (this.#state.closing !== undefined || this.#state.websTimer !== undefined) {
            return;
        }

        this.#state.websTimer = setTimeout(() => {
            this.#state.websTimer = undefined;
            void this.#refreshClients(() => true);
        }, 50);
    }

    pauseReloads(paused: boolean): void {
        this.reloadsPaused = paused;
        this.loader?.pause(paused);
        this.themes?.pause(paused);
    }

    watchLiveFiles(): void {
        this.#watchingLive = startLiveWatchers(this.#state, {
            reloadsPaused: () => this.reloadsPaused,
            loader: this.loader,
            themes: this.themes,
            reloadClients: (file) => this.reloadClients(file),
            ownerNotice: (level, message) => this.ownerNotice(level, message),
        });
    }

    closeOwnWatchers(closed: boolean): void {
        stopLiveWatchers(
            this.#state,
            {
                webs: this.webs,
                loader: this.loader,
                themes: this.themes,
                watchingLive: this.#watchingLive,
                restart: () => this.watchLiveFiles(),
            },
            closed,
        );
    }

    log(line: string): void {
        this.#log(line);
    }

    streamSettings(): { timeoutMs: number; maxRetryDelayMs?: number; maxRetries?: number } {
        return readStreamSettings(this.settings);
    }

    registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void {
        return registerWorkspaceProvider(this.#state, this, scheme, provider);
    }

    workspaceScheme(cwd: string): string | undefined {
        return workspaceScheme(cwd);
    }

    workspaceUnavailable(cwd: string): string | undefined {
        return workspaceUnavailable(this.#state, cwd);
    }

    isIsolatedWorkspace(cwd: string): boolean {
        return isIsolatedWorkspace(this.#state, cwd);
    }

    isIsolatedConversation(id: ConversationId): boolean {
        const root = this.rootOf(id);

        return (
            this.isIsolatedWorkspace(this.cwdOf(id)) ||
            (root !== id && this.isIsolatedWorkspace(this.cwdOf(root)))
        );
    }

    resolveCwd(cwd: string, signal?: AbortSignal): Promise<string> {
        return resolveWorkspaceCwd(this.#state, this, cwd, signal);
    }

    envFor(id: ConversationId): ExecutionEnv {
        return buildExecutionEnv(this.#state, this, id);
    }

    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void {
        sendNotice(this.#state, this, level, message, conversationId);
    }

    stopToolCall(id: ConversationId, callId: string): Promise<boolean> {
        return stopToolCall(this, id, callId);
    }

    ownerNotice(level: "info" | "warning" | "error", message: string): void {
        sendOwnerNotice(this.#state, this, level, message);
    }

    #limitsChanged(): void {
        this.#limitWaiting = handleLimitsChanged(
            this.#state,
            {
                limits: this.limits,
                rootOf: (id) => this.rootOf(id),
                scheduleSessions: () => this.#scheduleSessions(),
                usageChanged: () => this.#usageChanged(),
            },
            this.#limitWaiting,
        );
    }

    refreshViews(): void {
        for (const pending of this.#state.rooms.values()) {
            void pending.then(
                (room) => room.schedule(),
                () => {},
            );
        }
    }

    providersChanged(): void {
        this.#usageChanged();
    }

    get clients(): ReadonlySet<Client> {
        return this.#state.clients;
    }

    reloadClients(file: string): void {
        for (const client of this.#state.clients) {
            client.send("reload", { file });
        }
    }

    attach(client: Client): Promise<void> {
        return attachClient(this.#state, this, client);
    }

    switchTo(
        user: User,
        connection: string,
        id: ConversationId | undefined,
        have: Client["have"],
        seq: number,
    ): boolean {
        return switchClientTo(this.#state, this, user, connection, id, have, seq);
    }

    detach(client: Client): void {
        detachClient(this.#state, this, client);
    }

    setPeeks(user: User, connection: string, ids: readonly ConversationId[], seq?: number): void {
        setClientPeeks(this.#state, this, user, connection, ids, seq);
    }

    setPip(user: User, connection: string, on: boolean, seq?: number): Promise<void> {
        return setClientPip(this.#state, this, user, connection, on, seq);
    }

    usageSnapshot(): UsageSnapshot {
        return buildUsageSnapshot(this);
    }

    usageFor(_user: User): UsageSnapshot {
        return this.usageSnapshot();
    }

    refreshUsage(providerId?: string, signal?: AbortSignal): Promise<UsageRefreshResult> {
        return refreshUsageSnapshot(this, providerId, signal);
    }

    #usageChanged(): void {
        scheduleUsageChanged(this.#state, this);
    }

    setVisible(user: User, tab: string, visible: boolean): void {
        setClientVisible(this.#state, user, tab, visible);
    }

    notifyEmbedders(userId: string, message: EmbedderMessage): number {
        return notifyEmbedders(this.#state, userId, message);
    }

    hasEmbedders(userId?: string): boolean {
        return hasEmbedders(this.#state, userId);
    }

    rename(user: User, name: string): void {
        this.config.setName(name);
        void refreshUserClients(this.#state, this, user.id);
    }

    watching(userId: string, id: ConversationId): boolean {
        return isWatchingClient(this.#state, this.assistantTurns, userId, id);
    }

    conversationsOf(root: ConversationId): ConversationId[] {
        return conversationsOfRoot(this.#state, root);
    }

    parentOf(id: ConversationId): ConversationId | undefined {
        return this.#state.parents.get(id);
    }

    rootOf(id: ConversationId): ConversationId {
        return rootConversationOf(this.#state, id);
    }

    isActiveSession(id: ConversationId): boolean {
        const root = this.rootOf(id);

        return !this.#state.removed.has(String(root)) && !this.#state.removed.has(String(id));
    }

    activeOwner(id: ConversationId, personId: string | undefined): User | undefined {
        const person = personId ? this.config.userById(personId) : undefined;

        return person !== undefined &&
            this.sessionMeta(this.rootOf(id)) !== undefined &&
            this.isActiveSession(id)
            ? person
            : undefined;
    }

    requireActiveSession(id: ConversationId): void {
        if (!this.isActiveSession(id)) {
            throw new AppError("not_found", "This session is not available.");
        }
    }

    get closing(): boolean {
        return this.#state.closing !== undefined;
    }

    isClosingError(error: unknown): boolean {
        return (
            this.#state.closing !== undefined &&
            /(?:Harness|Session) is closed\b/.test(describe(error))
        );
    }

    runAt(id: ConversationId): number | undefined {
        return this.#state.busy.has(id) ? this.#state.runAt.get(id) : undefined;
    }

    inboxCount(id: ConversationId): number {
        return this.#state.inbox.get(id) ?? 0;
    }

    backgroundCount(id: ConversationId): number {
        return this.#state.background.get(id) ?? 0;
    }

    waitingForPerson(id: ConversationId): boolean {
        return isWaitingForPerson(this.#state, this.approvals, id);
    }

    subagentInfo(
        conversationId: ConversationId,
    ): { name: string; stall?: { since: number; told?: boolean } } | undefined {
        return this.#state.subagentMeta.get(conversationId);
    }

    linkedFamilyIds(source: ConversationId, _user: User): number[] {
        return linkedFamilyIds(this.#state, source);
    }

    subagents(_user?: User): SubagentEntry[] {
        return buildSubagentsBoard(this.#state, subagentsBySession(this.#state, this));
    }

    setBoard(user: User, connection: string, on: boolean, seq?: number): void {
        setClientBoard(this.#state, this, user, connection, on, seq);
    }

    room(id: ConversationId): Promise<Room> {
        return openConversationRoom(this.#state, this.harness, id, (cid) => new Room(this, cid));
    }

    openRoom(id: ConversationId): Promise<Room> | undefined {
        return this.#state.rooms.get(id);
    }

    releaseRoom(room: Room): void {
        releaseConversationRoom(this.#state, room);
    }

    modelList() {
        return buildModelList(this);
    }

    hello(user: User) {
        return buildHello(this, user);
    }

    #scheduleSessions(): void {
        scheduleSessions(this.#state, this);
    }

    runtimeFacts(): string {
        return buildRuntimeFacts(this, { appRoot: this.#appRoot, bootHead: this.#bootHead });
    }

    scheduleSessions(): void {
        this.#scheduleSessions();
    }

    scheduleRoom(id: ConversationId): void {
        if (this.#state.closing !== undefined) {
            return;
        }

        void this.#state.rooms.get(id)?.then(
            (room) => room.schedule(),
            () => {},
        );
    }

    hasRunningBackground(id: ConversationId): boolean {
        return (this.#state.background.get(id) ?? 0) > 0;
    }

    setStep(id: ConversationId, step: SessionMeta["step"]): void {
        if (step === undefined) {
            this.#state.steps.delete(id);
        } else {
            this.#state.steps.set(id, step);
        }

        this.#scheduleSessions();
    }

    sessions() {
        return buildSessions(this.#state, this, () => subagentsBySession(this.#state, this));
    }

    subagentModel(id: ConversationId): SubagentModel | undefined {
        return subagentModel(this.#state, this, id);
    }

    isBusy(id: ConversationId): boolean {
        return this.#state.busy.has(id);
    }

    runFailure(id: ConversationId): string | undefined {
        return this.#state.busy.has(id) ? undefined : this.#state.failed.get(id);
    }

    runStop(id: ConversationId): RunStop | undefined {
        return this.#state.busy.has(id) ? undefined : this.#state.stopped.get(id);
    }

    noteStop(
        id: ConversationId,
        stop: Omit<RunStop, "at">,
        task?: NonNullable<LiveState["run"]>["taskId"],
    ): Promise<void> {
        return noteSessionStop(this.#state, this, id, stop, task);
    }

    classifyRunOutcome(id: ConversationId, answerId: number, answer: string) {
        return classifyRunOutcome(this.webs, this.hidden, id, answerId, answer);
    }

    busyConversations(): ConversationId[] {
        return [...this.#state.busy.keys()];
    }

    knownForkParent(id: ConversationId): boolean {
        return (
            this.#state.sessions[String(id)] !== undefined ||
            this.#state.removedForks.has(String(id))
        );
    }

    forkedFrom(id: ConversationId): SessionMeta["forkedFrom"] {
        return (
            this.#state.sessions[String(id)]?.forkedFrom ?? this.#state.removedForks.get(String(id))
        );
    }

    backgroundFolder(id: ConversationId, create = false): string | undefined {
        return resolveBackgroundFolder(this.#state, this.managedStorage, id, create);
    }

    sqliteDatabase(): { db: NodeSqliteDatabase; path: string } | undefined {
        return this.#state.db !== undefined && this.#state.dbPath !== undefined
            ? { db: this.#state.db, path: this.#state.dbPath }
            : undefined;
    }

    durableStorage(): Storage | undefined {
        return this.#state.storage;
    }

    sessionMeta(id: ConversationId): SessionMeta | undefined {
        return this.#state.sessions[String(id)];
    }

    sessionCatalogue(): Readonly<Record<string, SessionMeta>> {
        return this.#state.sessions;
    }

    endedAt(id: ConversationId): number | undefined {
        return this.#state.endedAt.get(id);
    }

    endedBy(id: ConversationId): { at: number; settled: ReadonlySet<number> } | undefined {
        return this.#state.endedBy.get(id);
    }

    async conversationTitle(id: ConversationId): Promise<string> {
        return (
            this.#state.sessions[String(id)]?.title ??
            (this.#state.sessions[String(id)] ? "New session" : `Conversation ${String(id)}`)
        );
    }

    conversationInfo(room: Room) {
        return buildConversationInfo(this.#state, this, room);
    }

    agentState(id: ConversationId): Promise<AgentState | undefined> {
        return loadAgentState(this.#state, this.harness, id);
    }

    conversation(id: ConversationId): Promise<Conversation> {
        return openConversationOrThrow(this.harness, id);
    }

    cannotAllow(user: User, request: ApprovalRequest): string | undefined {
        return cannotAllowApproval(this, user, request);
    }

    answerApproval(id: string, allow: boolean, user: User, values?: unknown): Promise<boolean> {
        return answerSessionApproval(this, id, allow, user, values);
    }

    async #refreshClients(to: (user: User) => boolean = () => true): Promise<void> {
        await refreshClients(this.#state, this, to);
    }

    artifactOverview(user: User): Promise<ArtifactOverviewEntry[]> {
        return artifactOverview(this, this.#state.sessions, user);
    }

    artifactBody(id: ConversationId, artifact: string, version?: number) {
        return artifactBody(this, id, artifact, version);
    }

    artifactAsset(id: ConversationId, artifact: string, version: number, name: string) {
        return artifactAsset(this, id, artifact, version, name);
    }

    artifactBundle(id: ConversationId, artifact: string, version?: number) {
        return artifactBundle(this, id, artifact, version);
    }

    cwdOf(id: ConversationId): string {
        return (
            this.#state.agents.get(id)?.cwd ??
            this.#state.sessions[String(id)]?.cwd ??
            this.defaultCwd
        );
    }

    skills(cwd: string): Skill[] {
        return this.#skillsContext.skills(cwd);
    }

    projectTrust(id: ConversationId, user: User): ProjectTrust {
        return this.#skillsContext.projectTrust(id, user);
    }

    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        return this.#skillsContext.setProjectTrust(id, user, choice);
    }

    skillCommands(id: ConversationId): SkillCommand[] {
        return this.#skillsContext.skillCommands(id);
    }

    promptTemplates(id: ConversationId): PromptTemplate[] {
        return this.#skillsContext.promptTemplates(id);
    }

    guardOn(): boolean {
        return this.loader.enabled(GUARD_FILE);
    }

    guardStatus(): Promise<GuardStatus> {
        return guardStatus(this);
    }

    extensions(user: User): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus }> {
        return extensions(this, user);
    }

    setExtensionEnabled(user: User, file: string, enabled: boolean): Promise<void> {
        return setExtensionEnabled(this, this.#owner, user, file, enabled);
    }

    reloadExtension(file: string): Promise<void> {
        return reloadExtension(this, this.#owner, file);
    }

    setupGuardModel(user: User): Promise<void> {
        return setupGuardModel(this, this.#owner, user);
    }

    setLimitWaitHours(user: User, hours: unknown): Promise<void> {
        return setLimitWaitHours(this, this.#owner, user, hours);
    }

    extensionSettings(user: User, module: string) {
        return extensionSettings(this, user, module);
    }

    setExtensionSettings(user: User, module: string, change: unknown) {
        return setExtensionSettings(this, user, module, change);
    }

    setPipCompactAt(user: User, tokens: unknown): Promise<void> {
        return setPipCompactAt(this, this.#owner, user, tokens);
    }

    setModelAutoCompactAt(
        user: User,
        model: unknown,
        tokens: unknown,
    ): Promise<Readonly<Record<string, number>>> {
        return setModelAutoCompactAt(this, this.#owner, user, model, tokens);
    }

    setThemeDefault(user: User, choice: unknown): Promise<void> {
        return setThemeDefault(this, this.#owner, user, choice);
    }

    #themeDefaultStillHere(): Promise<void> {
        return themeDefaultStillHere(this, this.#owner);
    }

    setDefaultModel(user: User, choice: unknown): Promise<void> {
        return setDefaultModel(this, this.#owner, user, choice);
    }

    readonly signInNeeded = (provider: string): boolean =>
        this.providers.needsSignIn(provider) !== undefined;

    setSubagentModels(user: User, models: unknown): Promise<void> {
        return setSubagentModels(this, this.#owner, user, models);
    }

    localClassifierStatus(user: User): LocalClassifierStatus {
        return localClassifierStatus(this, user);
    }

    setupLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        return setupLocalClassifier(this, this.#owner, user);
    }

    removeLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        return removeLocalClassifier(this, this.#owner, user);
    }

    classifierModels(user: User): { spec: string; name: string; provider: string }[] {
        return classifierModels(this, user);
    }

    setClassifierModel(user: User, spec: unknown): Promise<void> {
        return setClassifierModel(this, this.#owner, user, spec);
    }

    allowSubagentModel(user: User, model: unknown, allowed: unknown): Promise<readonly string[]> {
        return allowSubagentModel(this, this.#owner, user, model, allowed);
    }

    browserOn(): boolean {
        return this.loader.extensionNames().includes(BROWSER_EXTENSION);
    }

    close(): Promise<void> {
        return closePocketApp(this.#state, this);
    }
}
