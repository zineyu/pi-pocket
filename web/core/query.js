/**
 * Reactive API query hook with AbortController cancellation, optional exponential-backoff retries,
 * and visibility-aware non-overlapping polling.
 */
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { apiRequest } from "./api-client.js";
import { onPageVisibility, pageVisible } from "./host.js";

function waitAbortable(ms, signal) {
    return new Promise((resolve) => {
        if (signal.aborted) {
            resolve(false);

            return;
        }

        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve(true);
        }, ms);

        const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
        };

        signal.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Fetch `/api/${path}` reactively and cancel in-flight requests on unmount, path change, or reload.
 * Returns `{ data, error, loading, reload, setData }`.
 */
export function useApiQuery(
    path,
    {
        enabled = true,
        responseType = "json",
        retry = 0,
        retryDelayMs = 1000,
        pollMs = 0,
        pauseHidden = true,
        deps = [],
        onSuccess,
        onError,
        transform,
    } = {},
) {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(Boolean(enabled && path));
    const [version, setVersion] = useState(0);

    const callbacks = useRef({ onSuccess, onError, transform });

    callbacks.current = { onSuccess, onError, transform };

    const reload = useCallback(() => setVersion((count) => count + 1), []);

    useEffect(() => {
        if (!enabled || !path) {
            setLoading(false);

            return;
        }

        let disposed = false;
        let controller = null;
        let pollTimer = null;
        let stopVisibility = null;

        const clearPoll = () => {
            if (pollTimer !== null) {
                clearTimeout(pollTimer);
                pollTimer = null;
            }
        };

        const runOnce = async (showLoading) => {
            controller?.abort();
            const current = new AbortController();

            controller = current;

            if (showLoading) {
                setLoading(true);
                setError(null);
            }

            let attempt = 0;

            for (;;) {
                try {
                    const raw = await apiRequest(path, undefined, {
                        signal: current.signal,
                        responseType,
                    });

                    if (disposed || current.signal.aborted) {
                        return;
                    }

                    const value = callbacks.current.transform
                        ? callbacks.current.transform(raw)
                        : raw;

                    setData(value);
                    setError(null);
                    setLoading(false);
                    callbacks.current.onSuccess?.(value);

                    return;
                } catch (err) {
                    if (disposed || current.signal.aborted || err?.name === "AbortError") {
                        return;
                    }

                    const clientError =
                        typeof err?.status === "number" && err.status >= 400 && err.status < 500;

                    if (attempt >= retry || clientError) {
                        setError(err);
                        setLoading(false);
                        callbacks.current.onError?.(err);

                        return;
                    }

                    const delay = retryDelayMs * 2 ** attempt;

                    attempt += 1;

                    if (!(await waitAbortable(delay, current.signal))) {
                        return;
                    }
                }
            }
        };

        const scheduleNext = () => {
            clearPoll();

            if (disposed || pollMs <= 0) {
                return;
            }

            if (pauseHidden && !pageVisible()) {
                return;
            }

            pollTimer = setTimeout(async () => {
                pollTimer = null;

                if (disposed || (pauseHidden && !pageVisible())) {
                    return;
                }

                await runOnce(false);
                scheduleNext();
            }, pollMs);
        };

        if (pollMs > 0 && pauseHidden) {
            stopVisibility = onPageVisibility(() => {
                if (pageVisible()) {
                    void runOnce(false).then(scheduleNext);
                } else {
                    clearPoll();
                }
            });
        }

        void runOnce(true).then(scheduleNext);

        return () => {
            disposed = true;
            clearPoll();
            stopVisibility?.();
            controller?.abort();
        };
    }, [enabled, path, responseType, retry, retryDelayMs, pollMs, pauseHidden, version, ...deps]);

    return { data, error, loading, reload, setData };
}
