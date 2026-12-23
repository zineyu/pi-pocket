/** Reactive API query hook with AbortController cancellation and optional retries. */
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { apiRequest } from "./api-client.js";

function waitAbortable(ms, signal) {
    return new Promise((resolve) => {
        if (signal.aborted) {
            return resolve(false);
        }

        const onAbort = () => {
            clearTimeout(timer);
            resolve(false);
        };

        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve(true);
        }, ms);

        signal.addEventListener("abort", onAbort, { once: true });
    });
}

/**
 * Run `/api/${source}` (string) or an async `(signal) => Promise` fetcher reactively,
 * cancelling in-flight requests on unmount, dependency change, or `reload()`.
 */
export function useApiQuery(
    source,
    {
        enabled = true,
        responseType = "json",
        retry = 0,
        retryDelayMs = 1000,
        deps = [],
        resetKey,
        clearOnError = false,
        onSuccess,
        onError,
        transform,
    } = {},
) {
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);
    const [loading, setLoading] = useState(Boolean(enabled && source));
    const [version, setVersion] = useState(0);
    const callbacks = useRef({ source, onSuccess, onError, transform });
    const prevKey = useRef(resetKey);

    callbacks.current = { source, onSuccess, onError, transform };
    const reload = useCallback(() => setVersion((count) => count + 1), []);

    useEffect(() => {
        if (resetKey !== undefined && prevKey.current !== resetKey) {
            prevKey.current = resetKey;
            setData(null);
        }

        if (!enabled || !source) {
            setLoading(false);

            return;
        }

        let disposed = false;
        const controller = new AbortController();

        setLoading(true);
        setError(null);

        (async () => {
            for (let attempt = 0; ; attempt += 1) {
                try {
                    const current = callbacks.current.source;
                    const raw =
                        typeof current === "function"
                            ? await current(controller.signal)
                            : await apiRequest(current, undefined, {
                                  signal: controller.signal,
                                  responseType,
                              });

                    if (disposed || controller.signal.aborted) {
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
                    if (disposed || controller.signal.aborted || err?.name === "AbortError") {
                        return;
                    }

                    const clientError =
                        typeof err?.status === "number" && err.status >= 400 && err.status < 500;

                    if (attempt >= retry || clientError) {
                        if (clearOnError) {
                            setData(null);
                        }

                        setError(err);
                        setLoading(false);
                        callbacks.current.onError?.(err);

                        return;
                    }

                    if (!(await waitAbortable(retryDelayMs * 2 ** attempt, controller.signal))) {
                        return;
                    }
                }
            }
        })();

        return () => {
            disposed = true;
            controller.abort();
        };
    }, [
        enabled,
        typeof source === "string" ? source : null,
        responseType,
        retry,
        retryDelayMs,
        resetKey,
        clearOnError,
        version,
        ...deps,
    ]);

    return { data, error, loading, reload, setData, setError };
}
