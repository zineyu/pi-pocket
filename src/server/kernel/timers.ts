/** Timer and abortable sleep primitives. */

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
