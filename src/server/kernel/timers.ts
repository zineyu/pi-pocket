/** Timer, abortable sleep, backoff, and non-overlapping periodic loop primitives. */

/** Maximum safe delay for Node's 32-bit signed `setTimeout` timer. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

export function clampTimeoutMs(ms: number): number {
    if (!Number.isFinite(ms) || ms <= 0) {
        return 0;
    }

    return Math.min(MAX_TIMEOUT_MS, Math.floor(ms));
}

export interface SleepOptions {
    signal?: AbortSignal;
    /** Allow the Node event loop to exit while sleeping; defaults to `false`. */
    unref?: boolean;
    /** Reject on abort instead of resolving early; defaults to `false`. */
    throwOnAbort?: boolean;
}

/** Abortable sleep that slices delays exceeding Node's 32-bit `setTimeout` limit. */
export function sleep(ms: number, options: SleepOptions = {}): Promise<void> {
    const { signal, unref = false, throwOnAbort = false } = options;

    if (signal?.aborted) {
        return throwOnAbort
            ? Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
            : Promise.resolve();
    }

    if (!Number.isFinite(ms) || ms <= 0) {
        return Promise.resolve();
    }

    const deadline = Date.now() + ms;

    return new Promise<void>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;

        const onAbort = () => {
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }

            if (throwOnAbort) {
                reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
            } else {
                resolve();
            }
        };

        const schedule = () => {
            const remaining = deadline - Date.now();

            if (remaining <= 0) {
                signal?.removeEventListener("abort", onAbort);
                resolve();

                return;
            }

            timer = setTimeout(schedule, clampTimeoutMs(remaining));

            if (unref) {
                timer.unref?.();
            }
        };

        signal?.addEventListener("abort", onAbort, { once: true });
        schedule();
    });
}

/** Exponential backoff capped at `maxMs`. */
export function exponentialBackoff(
    attempt: number,
    options: { baseMs: number; maxMs: number; factor?: number },
): number {
    const factor = options.factor ?? 2;
    const step = Math.max(0, attempt);

    return Math.min(options.maxMs, options.baseMs * factor ** step);
}

export interface PeriodicLoop {
    start(): void;
    stop(): Promise<void>;
    triggerNow(): void;
    readonly running: boolean;
}

export interface PeriodicLoopOptions {
    intervalMs: number;
    initialDelayMs?: number;
    /** Allow the event loop to exit while waiting between ticks; defaults to `true`. */
    unref?: boolean;
    onError?: (error: unknown) => void;
}

/**
 * Non-overlapping periodic async loop. The next delay starts only after the previous tick settles,
 * and `stop()` aborts in-flight work and waits for it to finish.
 */
export function createPeriodicLoop(
    fn: (signal: AbortSignal) => void | Promise<void>,
    options: PeriodicLoopOptions,
): PeriodicLoop {
    const unref = options.unref ?? true;
    let started = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let inflight: Promise<void> | undefined;

    const clearTimer = () => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    };

    const schedule = (delayMs: number) => {
        clearTimer();

        if (!started) {
            return;
        }

        timer = setTimeout(() => {
            timer = undefined;
            runTick();
        }, clampTimeoutMs(delayMs));

        if (unref) {
            timer.unref?.();
        }
    };

    const runTick = () => {
        if (!started || inflight !== undefined) {
            return;
        }

        const current = new AbortController();

        controller = current;
        inflight = (async () => {
            try {
                await fn(current.signal);
            } catch (error) {
                if (!current.signal.aborted) {
                    options.onError?.(error);
                }
            } finally {
                if (controller === current) {
                    controller = undefined;
                }

                inflight = undefined;
                schedule(options.intervalMs);
            }
        })();
    };

    return {
        get running() {
            return started;
        },
        start() {
            if (started) {
                return;
            }

            started = true;
            schedule(options.initialDelayMs ?? options.intervalMs);
        },
        triggerNow() {
            if (!started) {
                return;
            }

            clearTimer();
            runTick();
        },
        async stop() {
            started = false;
            clearTimer();
            controller?.abort();

            if (inflight !== undefined) {
                await inflight;
            }
        },
    };
}
