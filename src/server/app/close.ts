/**
 * Wake scheduling, clock jump watchdog, and graceful shutdown for the kernel app.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { describe } from "../kernel/errors.ts";
import type { ExtensionLoader } from "../extension-host/reload.ts";
import { type AppState, CLEANUP_LIMIT_MS } from "./types.ts";

const context = BACKGROUND_CONTEXT;

export interface AppCloseDeps {
    readonly alerts: { close(): void };
    readonly assistantTurns: { close(): void };
    readonly background: { close(): void };
    readonly browsers: { closeAll(options: { final: boolean }): Promise<void> };
    readonly cacheKeeper: { close(): Promise<void> };
    readonly commands: { removalsSettled(): Promise<void> };
    readonly guard: { close(): void };
    readonly harness: Pick<Harness, "close" | "resume"> | undefined;
    readonly limits: { close(): void };
    readonly loader: Pick<ExtensionLoader, "close"> | undefined;
    readonly localClassifier: { close(): void };
    readonly providers: { close(): void };
    readonly sessionCleanup: { close(): Promise<void> };
    readonly spend: { close(): void };
    readonly surfacePending: { close(): void };
    readonly themes: { close(): void };
    readonly transcriptRecall: { enabled(): boolean; flushDirty(): Promise<void> };
    log(line: string): void;
    now(): number;
}

export function armWake(
    state: AppState,
    deps: Pick<AppCloseDeps, "harness" | "log" | "now">,
    at: number | undefined,
): void {
    clearTimeout(state.wakeTimer);
    state.wakeTimer = undefined;
    state.wakeAt = at;

    if (at === undefined || state.closing !== undefined || !state.resumed) {
        return;
    }

    const delay = Math.min(Math.max(0, at - deps.now()), 2_147_483_647);

    state.wakeTimer = setTimeout(() => {
        state.wakeTimer = undefined;

        if (deps.now() < at) {
            armWake(state, deps, at);

            return;
        }

        resumeHarness(state, deps);
    }, delay);
}

export function resumeHarness(state: AppState, deps: Pick<AppCloseDeps, "harness" | "log">): void {
    if (state.closing !== undefined || !state.resumed) {
        return;
    }

    try {
        deps.harness?.resume();
    } catch (error) {
        deps.log(`Sleeping work could not be resumed: ${describe(error)}`);
    }
}

export function watchClock(
    state: AppState,
    deps: Pick<AppCloseDeps, "harness" | "log" | "now"> & { readonly clockCheckMs: number },
): void {
    let wall = deps.now();
    let monotonic = performance.now();

    state.clockTimer = setInterval(() => {
        const jumped = deps.now() - wall - (performance.now() - monotonic) > 1_000;

        wall = deps.now();
        monotonic = performance.now();

        if (jumped) {
            armWake(state, deps, state.wakeAt);
            resumeHarness(state, deps);
        }
    }, deps.clockCheckMs);
    state.clockTimer.unref();
}

export function closePocketApp(state: AppState, deps: AppCloseDeps): Promise<void> {
    state.closing ??= (async () => {
        let removalsLimit: NodeJS.Timeout | undefined;

        await Promise.race([
            Promise.allSettled([deps.sessionCleanup.close(), deps.commands.removalsSettled()]),
            new Promise<void>((resolve) => {
                removalsLimit = setTimeout(resolve, CLEANUP_LIMIT_MS);
            }),
        ]);
        clearTimeout(removalsLimit);
        clearTimeout(state.sessionsTimer);
        clearTimeout(state.usageTimer);
        clearTimeout(state.pipTuneTimer);
        clearTimeout(state.moveUpTimer);
        state.pendingMoveUp.clear();
        clearInterval(state.seenPruneTimer);
        clearInterval(state.clockTimer);
        clearTimeout(state.wakeTimer);
        state.stopWebWatch?.();
        deps.alerts.close();
        deps.assistantTurns.close();
        deps.surfacePending.close();
        deps.themes.close();
        await deps.cacheKeeper.close();
        deps.spend.close();
        deps.limits.close();
        deps.background.close();
        state.unsetComponents?.();
        state.unsubscribeApprovals?.();
        state.unsubscribeBrowsers?.();
        deps.guard.close();
        deps.localClassifier.close();

        const cleaned = deps.loader?.close();

        clearTimeout(state.websTimer);

        for (const client of state.clients) {
            client.send("closing", {});
        }

        for (const pending of state.rooms.values()) {
            void pending.then(
                (room) => room.close(),
                () => {},
            );
        }

        deps.providers.close();

        let limit: NodeJS.Timeout | undefined;

        await Promise.race([
            cleaned,
            new Promise<void>((resolve) => {
                limit = setTimeout(resolve, CLEANUP_LIMIT_MS);
            }),
        ]);
        clearTimeout(limit);
        let storageClosed = false;

        try {
            if (deps.harness !== undefined && deps.transcriptRecall.enabled()) {
                let flushLimit: NodeJS.Timeout | undefined;

                await Promise.race([
                    deps.transcriptRecall.flushDirty().catch(() => {}),
                    new Promise<void>((resolve) => {
                        flushLimit = setTimeout(resolve, 1_500);
                    }),
                ]);
                clearTimeout(flushLimit);
            }

            if (deps.harness !== undefined) {
                await deps.harness.close(context);
            } else {
                await state.openingStorage?.close(context);
            }

            state.unsubscribeCommits?.();
            state.unsubscribeRunEnds?.();
            storageClosed = true;

            for (const env of state.envs.values()) {
                await env.cleanup(context);
            }
        } finally {
            await deps.browsers.closeAll({ final: true }).catch(() => {});

            if (storageClosed) {
                state.releaseLock?.();
            }
        }
    })();

    return state.closing;
}
