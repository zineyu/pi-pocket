/**
 * Server startup, runtime/harness wiring, extension loading, and recovery orchestration for the kernel app.
 */
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type ModelRuntime,
    type ProviderConfig,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type CommitPublication,
    type ConversationId,
    createRegistry,
    defineExtension,
    Harness,
    type HarnessSettings,
    hook,
    type Registry,
    type Storage,
    type ToolExecutionResult,
    ToolTask,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ArtifactsDoc, AuthorsDoc, SubagentsDoc } from "../../docs.ts";
import { APP_ROOT, type ConfigStore, modulesWith } from "../config.ts";
import { describe } from "../errors.ts";
import { pocketPackage } from "../versions.ts";
import { takeLock } from "../../infra/lock.ts";
import { configureHttp } from "../../infra/net.ts";
import { PushStore } from "../../infra/push.ts";
import { runStartupPurgeIfScheduled } from "../../infra/sqlite-purge.ts";
import { isolatedToolBlock } from "../../workspace/isolated-workspace.ts";
import { LOCAL_CLASSIFIER_SPEC } from "../../models/local-classifier/index.ts";
import { createModelRuntime } from "../../models/pi-only-providers.ts";
import { measureModelStreams } from "../timing.ts";
import { writeDropInConfig } from "../../extension-host/dropin-config.ts";
import { ExtensionLoader, linkTypes, prepareDropInFolder } from "../../extension-host/reload.ts";
import type { PocketHost } from "../../extension-host/host.ts";
import type { ExtensionWebs } from "../../extension-host/web.ts";
import type { BrowserState } from "../../browser/page.ts";
import { type AppState, codingTools, installRequestShaping } from "./types.ts";

const context = BACKGROUND_CONTEXT;

export interface AppOpenDeps {
    readonly dataDir: string;
    readonly defaultCwd: string;
    readonly lockFile: string;
    readonly config: Pick<
        ConfigStore,
        "classifierModel" | "extensionChoice" | "pushCredential" | "rotateOwnerToken"
    >;
    readonly alerts: { announceApprovals(): void };
    readonly approvals: { subscribe(listener: (id: ConversationId) => void): () => void };
    readonly assistantTurns: { notify(id: ConversationId): void };
    readonly background: { startSweeping(): void };
    readonly browsers: {
        subscribe(listener: (id: number, state: BrowserState) => void): () => void;
    };
    readonly cacheKeeper: {
        installPayloadObserver(models: ModelRuntime): void;
        install(models: ModelRuntime): void;
    };
    readonly commands: {
        readonly resendTask: unknown;
        readonly interruptTask: unknown;
        readonly followTask: unknown;
        recoverWorktrees(): Promise<void>;
        finishWorktreeRemovals(): Promise<void>;
    };
    readonly extensionCommands: { readonly task: unknown };
    readonly guard: { warm(): Promise<unknown> };
    readonly hidden: {
        result(result: ToolExecutionResult, id: ConversationId): ToolExecutionResult;
    };
    readonly limits: { install(models: ModelRuntime): void };
    readonly linkedSessions: { watch(): () => void; sweep(): Promise<void> };
    readonly localClassifier: { warm(): Promise<unknown> };
    readonly pip: { tuneAll(log: (line: string) => void): Promise<void> };
    readonly providers: { modelRefresh: { watch(models: ModelRuntime): void } };
    readonly secrets: { sync(): void };
    readonly seen: { prune(): void };
    readonly sessionCleanup: {
        resume(): Promise<void>;
        readonly autoWorktreeCleanup: { start(): void };
    };
    readonly sessionCompaction: {
        install(models: ModelRuntime): void;
        readonly telemetry: unknown;
    };
    readonly shell: { readonly task: unknown };
    readonly spend: { load(conversations: ConversationId[]): Promise<void> };
    readonly surfacePending: { resume(): void };
    readonly themes: { load(): Promise<void> };
    readonly webs: ExtensionWebs;
    readonly configureModels?: (models: ModelRuntime) => void;
    armWake(at: number | undefined): void;
    browserEvent(id: ConversationId, state: BrowserState): unknown;
    cancelRevoked(conversations: Iterable<ConversationId>): Promise<void>;
    committed(publication: CommitPublication): void;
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
    harnessSettings(): HarnessSettings;
    isClosingError(error: unknown): boolean;
    isIsolatedConversation(id: ConversationId): boolean;
    isIsolatedWorkspace(cwd: string): boolean;
    log(line: string): void;
    notice(level: "info" | "warning" | "error", message: string): void;
    now(): number;
    ownerNotice(level: "info" | "warning" | "error", message: string): void;
    parentOf(id: ConversationId): ConversationId | undefined;
    recover(storage: Storage): Promise<ConversationId[]>;
    registerModelProvider(provider: string, config: ProviderConfig): () => void;
    rootOf(id: ConversationId): ConversationId;
    scheduleSessions(): void;
    setHarness(harness: Harness): void;
    setLoader(loader: ExtensionLoader): void;
    setModels(models: ModelRuntime): void;
    setPushStore(pushStore: PushStore): void;
    setSettings(settings: SettingsManager): void;
    sweepArtifactAssets(): Promise<unknown>;
    themeDefaultStillHere(): Promise<void>;
    watchClock(): void;
    wrappedEnv(id: ConversationId, cwd: string): ExecutionEnv;
}

export async function openPocketApp(
    state: AppState,
    deps: AppOpenDeps,
    rotateOwnerToken = false,
): Promise<void> {
    state.releaseLock = takeLock(deps.lockFile);

    if (rotateOwnerToken) {
        deps.config.rotateOwnerToken();
    }

    try {
        deps.setPushStore(new PushStore(deps.dataDir, (id) => deps.config.pushCredential(id)));
    } catch (error) {
        deps.log(`Push notifications are off: ${describe(error)}`);
    }

    const settings = SettingsManager.create(deps.defaultCwd);

    deps.setSettings(settings);

    try {
        configureHttp(
            settings.getHttpIdleTimeoutMs() || 2_147_483_647,
            settings.getGlobalSettings().httpProxy,
        );
    } catch (error) {
        deps.log(`HTTP setup failed, using Node defaults: ${describe(error)}`);
    }

    const models = await createModelRuntime();

    deps.setModels(models);
    deps.cacheKeeper.installPayloadObserver(models);
    installRequestShaping(models, state.shapers, deps.log);
    deps.providers.modelRefresh.watch(models);
    deps.configureModels?.(models);
    measureModelStreams(models);
    deps.limits.install(models);
    deps.cacheKeeper.install(models);
    deps.sessionCompaction.install(models);
    await models.getAvailable().catch(() => []);

    const registry = createRegistry();

    registry.install(await codingTools(deps.log));
    registry.install(
        defineExtension({
            name: "pocket-core",
            tasks: [
                deps.commands.resendTask as never,
                deps.commands.interruptTask as never,
                deps.shell.task as never,
                deps.commands.followTask as never,
                deps.extensionCommands.task as never,
            ],
            hooks: [
                hook(ToolTask, {
                    beforeTool: async (call, api, ctx) => {
                        const agent = await api.snapshot(AgentDoc, api.conversationId, ctx);
                        const cwd = agent?.cwd ?? deps.cwdOf(api.conversationId);

                        if (
                            deps.isIsolatedWorkspace(cwd) ||
                            deps.isIsolatedConversation(api.conversationId)
                        ) {
                            const block = isolatedToolBlock(call.name, call.arguments);

                            if (block !== undefined) {
                                return { block };
                            }
                        }

                        return undefined;
                    },
                    afterTool: (_call, result, api) => {
                        deps.secrets.sync();
                        const cleaned = deps.hidden.result(result, api.conversationId);

                        return cleaned === result ? undefined : cleaned;
                    },
                }),
            ],
        }),
    );

    const host = deps.createHost(registry, {
        registerModelProvider: (provider, config) => deps.registerModelProvider(provider, config),
        shapers: state.shapers,
        restoredThrough: () => state.restoredThrough,
    });

    state.registry = registry;
    const dropIn = join(deps.dataDir, "extensions");
    const packageModules = Object.fromEntries(
        Object.keys(pocketPackage.dependencies ?? {}).map((name) => [name, modulesWith(name)]),
    );

    try {
        const refused = prepareDropInFolder(
            dropIn,
            modulesWith("@earendil-works/pi-durable"),
            packageModules,
        );

        if (refused !== undefined) {
            deps.log(`The drop-in folder has no node_modules link: ${describe(refused)}`);
        }
    } catch (error) {
        deps.log(`The drop-in folder cannot be made: ${describe(error)}`);
    }

    try {
        writeDropInConfig(dropIn, packageModules);
    } catch (error) {
        deps.log(`The drop-in folder has no tsconfig.json: ${describe(error)}`);
    }

    try {
        linkTypes(dropIn, join(APP_ROOT, "types", "pocket.d.ts"));
    } catch (error) {
        deps.log(`The drop-in folder has no _pocket.d.ts: ${describe(error)}`);
    }

    const loader = new ExtensionLoader(
        registry,
        host,
        { builtIn: join(APP_ROOT, "src", "server", "extensions"), dropIn },
        (file) => deps.config.extensionChoice(file),
        {
            webs: deps.webs,
            notify: (level, message) => deps.ownerNotice(level, message),
            pipChanged: () => {
                if (state.pipTuned && state.closing === undefined) {
                    clearTimeout(state.pipTuneTimer);
                    state.pipTuneTimer = setTimeout(() => {
                        state.pipTuneTimer = undefined;

                        if (state.closing !== undefined) {
                            return;
                        }

                        void deps.pip
                            .tuneAll((line) => deps.log(line))
                            .catch((error: unknown) => {
                                if (!deps.isClosingError(error)) {
                                    deps.log(`PiP's extensions not updated: ${describe(error)}`);
                                }
                            });
                    }, 200);
                }
            },
        },
    );

    deps.setLoader(loader);
    await deps.themes.load().catch((error: unknown) => {
        deps.log(`Themes could not be read: ${describe(error)}`);
    });
    await deps.themeDefaultStillHere();
    await loader.loadAll();

    const dbPath = join(deps.dataDir, "pocket.sqlite");
    const db = await openNodeSqliteDatabase(dbPath);

    await runStartupPurgeIfScheduled(db, dbPath, deps.dataDir, (line) => deps.log(line));
    const storage = await SqliteStorage.open(db);

    state.db = db;
    state.dbPath = dbPath;
    state.storage = storage;
    state.openingStorage = storage;

    const harness = await Harness.open(
        storage,
        {
            models,
            registry,
            settings: deps.harnessSettings(),
            telemetry: deps.sessionCompaction.telemetry as never,
            now: deps.now,
            onWake: (wake) => deps.armWake(wake.at),
            env: ({ conversationId, cwd }) =>
                deps.wrappedEnv(conversationId, cwd ?? deps.defaultCwd),
            conversationCreated: async (tx, conversation) => {
                await tx.doc(AuthorsDoc, conversation.id);
                await tx.doc(ArtifactsDoc, conversation.id);
                await tx.doc(SubagentsDoc, conversation.id);
            },
            onReport: (report) => {
                if (deps.isClosingError(report.error)) {
                    return;
                }

                deps.notice("warning", describe(report.error));
            },
        },
        context,
    );

    deps.setHarness(harness);
    state.openingStorage = undefined;
    const conversations = await deps.recover(storage);

    deps.background.startSweeping();
    await deps.spend.load(conversations);

    const commits = harness.observeCommits({
        advance: (publication) => {
            try {
                deps.committed(publication);
            } catch (error) {
                deps.notice("warning", describe(error));
            }
        },
        end: () => {},
    });

    state.unsubscribeCommits = () => commits.detach();
    state.unsubscribeRunEnds = deps.linkedSessions.watch();
    state.unsubscribeApprovals = deps.approvals.subscribe((id) => {
        void state.rooms.get(id)?.then(
            (room) => room.schedule(),
            () => {},
        );
        const parent = deps.parentOf(id);

        if (parent !== undefined) {
            void state.rooms.get(parent)?.then(
                (room) => room.schedule(),
                () => {},
            );
        }

        const root = deps.rootOf(id);

        if (root !== id) {
            void state.rooms.get(root)?.then(
                (room) => room.schedulePeek(),
                () => {},
            );
        }

        deps.assistantTurns.notify(id);
        deps.scheduleSessions();
        deps.alerts.announceApprovals();
    });
    state.unsubscribeBrowsers = deps.browsers.subscribe((id, browserState) => {
        const conversationId = id as unknown as ConversationId;

        void state.rooms.get(conversationId)?.then(
            (room) => {
                for (const client of room.clients) {
                    client.send("browser", deps.browserEvent(conversationId, browserState));
                }
            },
            () => {},
        );
    });

    if (deps.guardOn()) {
        void deps.guard.warm().catch(() => {});
    }

    if (deps.config.classifierModel === LOCAL_CLASSIFIER_SPEC) {
        void deps.localClassifier.warm().catch(() => {});
    }

    deps.secrets.sync();
    state.pipTuned = true;
    await deps.pip.tuneAll((line) => deps.log(line));
    await deps.cancelRevoked(conversations);
    await deps.commands
        .recoverWorktrees()
        .catch((error: unknown) =>
            deps.log(`Worktrees could not be recovered: ${describe(error)}`),
        );
    await deps.commands
        .finishWorktreeRemovals()
        .catch((error: unknown) =>
            deps.log(`Worktree removals could not go on: ${describe(error)}`),
        );
    harness.resume();
    state.resumed = true;
    deps.armWake(state.wakeAt);
    deps.surfacePending.resume();
    state.seenPruneTimer = setInterval(() => deps.seen.prune(), 3_600_000);
    state.seenPruneTimer.unref();
    deps.watchClock();
    void deps.linkedSessions
        .sweep()
        .catch((error: unknown) =>
            deps.log(`linked session reports not swept: ${describe(error)}`),
        );
    void deps.sessionCleanup
        .resume()
        .catch((error: unknown) => deps.log(`Removals could not go on: ${describe(error)}`))
        .finally(() => {
            if (state.closing === undefined) {
                deps.sessionCleanup.autoWorktreeCleanup.start();
            }
        });
    void deps
        .sweepArtifactAssets()
        .catch((error: unknown) =>
            deps.log(`Unused artifact assets could not be removed: ${describe(error)}`),
        );
}
