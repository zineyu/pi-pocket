/**
 * Subsystem instantiation helpers for the kernel app's constructor.
 */
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getAgentDir, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { BrowserDoc } from "../../docs.ts";
import { APP_ROOT, type ConfigStore } from "../config.ts";
import { describe } from "../errors.ts";
import { Browsers } from "../../browser/index.ts";
import type { HiddenValues } from "../../conversation/hidden.ts";
import { ExtensionWebs } from "../../extension-host/web.ts";
import { CacheKeeper } from "../../models/cache-keeper.ts";
import { LancetGuard } from "../../models/lancet.ts";
import { LimitGate } from "../../models/limit-gate.ts";
import { LocalClassifier } from "../../models/local-classifier/index.ts";
import type { Providers } from "../../models/providers.ts";
import type { Spend } from "../../models/spend.ts";
import { UsageRefresher, UsageStore } from "../../models/usage.ts";
import type { Alerts } from "../../conversation/alerts.ts";
import { setComponentSource } from "../../surfaces/components.ts";
import { Themes } from "../../themes/index.ts";
import { type ExtensionLoader, watchTree } from "../../extension-host/reload.ts";
import { CoreSecrets } from "../secrets.ts";
import type { AppState, OpenOptions } from "./types.ts";

const context = BACKGROUND_CONTEXT;

export interface AppServicesHost {
    readonly config: ConfigStore;
    readonly dataDir: string;
    readonly harness: Harness;
    readonly hidden: HiddenValues;
    readonly models: ModelRuntime;
    readonly providers: Providers;
    readonly spend: Spend;
    readonly alerts: Alerts;
    conversationOfSession(sessionId: string): Promise<number | undefined>;
    limitsChanged(): void;
    log(line: string): void;
    ownerNotice(level: "info" | "warning" | "error", message: string): void;
    themeDefaultStillHere(): Promise<void>;
    usageChanged(): void;
    websChanged(): void;
}

export function createAppServices(options: OpenOptions, state: AppState, host: AppServicesHost) {
    const cacheKeeper = new CacheKeeper({
        log: (line) => host.log(line),
        conversationOf: (sessionId) => host.conversationOfSession(sessionId),
        isRunning: (conversationId) => state.busy.has(conversationId as ConversationId),
        accountFor: (conversationId) => {
            const id = conversationId as ConversationId;
            const payer = host.spend.payer(id);

            return {
                check: () => {
                    const person = host.config.userById(payer);

                    if (person === undefined || !state.busy.has(id)) {
                        return false;
                    }

                    try {
                        host.spend.check(person, id);

                        return true;
                    } catch {
                        return false;
                    }
                },
                recordUsage: (message) => host.spend.recordModelUsage(id, payer, message),
            };
        },
    });
    const usage = new UsageStore({
        changed: () => host.usageChanged(),
        file: join(options.dataDir, "provider-usage.json"),
        log: (line) => host.log(line),
    });
    const usageRefresher = new UsageRefresher({
        store: usage,
        getToken: async (providerId, signal) => {
            if (!host.models.isUsingOAuth(providerId)) {
                return undefined;
            }

            return (await host.models.getAuth(providerId, { signal }))?.auth.apiKey;
        },
        ...(options.usageFetch === undefined ? {} : { fetch: options.usageFetch }),
    });
    const limits = new LimitGate({
        seen: (provider, facts) => usage.record(provider, facts),
        hours: () => host.config.limitWaitHours,
        epoch: (provider) => host.providers.signInEpoch(provider),
        conversationOf: (sessionId) => host.conversationOfSession(sessionId),
        changed: () => host.limitsChanged(),
        started: (conversationId, view) => host.alerts.limitWait(conversationId, view),
        log: (line) => host.log(line),
        file: join(options.dataDir, "provider-limits.json"),
        ...(options.limits === undefined ? {} : { tuning: options.limits }),
    });
    const browsers = new Browsers({
        dataDir: options.dataDir,
        ...(options.browser === undefined ? {} : { executable: options.browser }),
        log: (line) => host.log(line),
        load: async (id) =>
            (await host.harness.snapshot(BrowserDoc, id as unknown as ConversationId, context)) ??
            undefined,
        save: (id, saved) => {
            void host.harness
                .commit(async (tx) => {
                    const doc = await tx.doc(BrowserDoc, id as unknown as ConversationId);

                    if (saved.url !== undefined && doc.url !== saved.url) {
                        doc.url = saved.url;
                    }

                    if (
                        saved.viewport !== undefined &&
                        JSON.stringify(doc.viewport) !== JSON.stringify(saved.viewport)
                    ) {
                        doc.viewport = { ...saved.viewport };
                    }
                }, context)
                .catch((error: unknown) => host.log(`browser page not saved: ${describe(error)}`));
        },
    });
    const themes = new Themes({
        builtIn: join(APP_ROOT, "web", "themes"),
        dataDir: options.dataDir,
        notify: (message) => host.ownerNotice("warning", message),
        changed: () => {
            const list = themes.list(true);

            for (const client of state.clients) {
                client.send("themes", list);
            }

            void host.themeDefaultStillHere();
        },
        log: (line) => host.log(line),
    });
    const webs = new ExtensionWebs({
        changed: () => host.websChanged(),
        deliver: (part, event, data, to) => {
            for (const client of state.clients) {
                if (to === undefined || client.user.id === to) {
                    client.send("ext", { module: part.module, event, data });
                }
            }
        },
        commandsChanged: () => host.websChanged(),
        presentationsChanged: () => {
            host.websChanged();

            for (const pending of state.rooms.values()) {
                void pending.then(
                    (room) => room.reproject(),
                    () => {},
                );
            }
        },
        log: (line) => host.log(line),
        warn: (message) => host.ownerNotice("warning", message),
        settings: (module) => host.config.extensionSettings(module),
    });

    state.unsetComponents = setComponentSource(() => webs.surfaceComponents());
    const secrets = new CoreSecrets({
        hidden: host.hidden,
        config: host.config,
        dataDir: host.dataDir,
        agentDir: getAgentDir(),
        settingsOf: (module) => webs.settingsOf(module),
        log: (line) => host.log(line),
    });
    const guard = new LancetGuard(host.dataDir);

    guard.protect = (tool, args, cwd) => secrets.blocked(tool, args, cwd);
    const localClassifier = new LocalClassifier(host.dataDir);

    return {
        cacheKeeper,
        usage,
        usageRefresher,
        limits,
        browsers,
        themes,
        webs,
        secrets,
        guard,
        localClassifier,
    };
}

export function startLiveWatchers(
    state: AppState,
    deps: {
        readonly reloadsPaused: () => boolean;
        readonly loader: ExtensionLoader | undefined;
        readonly themes: Themes | undefined;
        reloadClients(file: string): void;
        ownerNotice(level: "info" | "warning" | "error", message: string): void;
    },
): boolean {
    if (state.stopWebWatch) {
        return true;
    }

    state.stopWebWatch = watchTree(
        join(APP_ROOT, "web"),
        (file) => {
            if (!deps.reloadsPaused()) {
                deps.reloadClients(file);
            }
        },
        (message) => deps.ownerNotice("warning", message),
    );
    deps.loader?.watch();
    deps.themes?.watch();

    return true;
}

export function stopLiveWatchers(
    state: AppState,
    deps: {
        readonly webs: ExtensionWebs;
        readonly loader: ExtensionLoader | undefined;
        readonly themes: Themes | undefined;
        readonly watchingLive: boolean;
        restart(): void;
    },
    closed: boolean,
): void {
    if (closed) {
        state.stopWebWatch?.();
        state.stopWebWatch = undefined;
        deps.webs.stopWatching();
        deps.loader?.stopWatching();
        deps.themes?.close();
    } else if (deps.watchingLive) {
        deps.restart();
    }
}
