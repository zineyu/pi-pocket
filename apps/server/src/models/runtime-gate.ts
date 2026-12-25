import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type AssistantMessageEventStream,
    type Context,
    type Model,
    type Models,
    type ModelsSimpleStreamOptions,
    type ProviderResponse,
} from "@earendil-works/pi-ai";
import type { UsageWindow } from "@pi-pocket/shared";
import type { LimitGate } from "./limit-gate.ts";
import { parseLimitHeaders, parseUsageWindows } from "./limits.ts";

export interface StreamRuntime {
    streamSimple(
        model: Model<Api>,
        context: Context,
        options?: ModelsSimpleStreamOptions,
    ): AssistantMessageEventStream;
}

export interface UsageRecorder {
    recordUsage(provider: string, windows: UsageWindow[], at?: number): void;
}

export interface RequestRuntimeDeps {
    limits: LimitGate;
    providers: UsageRecorder;
}

const RATE_LIMIT_BACKOFF_MS = 60_000;

function waitModelGate<T>(
    limits: LimitGate,
    model: Model<Api>,
    operation: () => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    const waitOptions = signal === undefined ? undefined : { signal };

    return limits.wait(
        model.provider,
        () => limits.wait(`${model.provider}/${model.id}`, operation, waitOptions),
        waitOptions,
    );
}

export function errorAssistantMessage(
    model: Model<Api>,
    signal: AbortSignal | undefined,
    error: unknown,
    now = Date.now(),
): AssistantMessage {
    const aborted = signal?.aborted === true;

    return {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: aborted ? "aborted" : "error",
        errorMessage: error instanceof Error ? error.message : String(error),
        timestamp: now,
    };
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
    const normalized: Record<string, string> = {};

    for (const [name, value] of Object.entries(headers)) {
        normalized[name.toLowerCase()] = value;
    }

    return normalized;
}

export function observeProviderResponse(
    model: Model<Api>,
    response: ProviderResponse,
    deps: RequestRuntimeDeps,
): void {
    const now = deps.limits.now();
    const headers = normalizeHeaders(response.headers);
    const windows = parseUsageWindows({ status: response.status, headers }, now);

    if (windows.length > 0) {
        deps.providers.recordUsage(model.provider, windows, now);
    }

    const reading = parseLimitHeaders(headers, now, {
        provider: model.provider,
        modelId: model.id,
    });

    if (reading !== undefined) {
        const key = reading.scope === "account" ? model.provider : `${model.provider}/${model.id}`;

        deps.limits.close(key, {
            ...(reading.resetAt === undefined ? {} : { until: reading.resetAt }),
            kind: reading.kind,
            reason: reading.reason,
        });

        return;
    }

    if (response.status === 429 || response.status === 529) {
        deps.limits.close(model.provider, {
            kind: "limit",
            reason: `${model.provider} rate limit`,
            backoffMs: RATE_LIMIT_BACKOFF_MS,
        });
    }
}

/**
 * Wrap the model stream so every pi-ai request observes response headers into usage,
 * closes the SQLite limit gate on limit responses, and waits on any closed gate before dispatching.
 */
export function createRequestRuntime(
    runtime: StreamRuntime,
    deps: RequestRuntimeDeps,
): StreamRuntime {
    return {
        streamSimple(model, context, options) {
            const out = createAssistantMessageEventStream();
            const run = async (): Promise<void> => {
                const operation = async (): Promise<AssistantMessage> => {
                    const stream = runtime.streamSimple(model, context, {
                        ...options,
                        onResponse: async (response, responseModel) => {
                            observeProviderResponse(model, response, deps);
                            await options?.onResponse?.(response, responseModel);
                        },
                    });

                    for await (const event of stream) {
                        out.push(event);
                    }

                    return stream.result();
                };

                try {
                    const message = await waitModelGate(
                        deps.limits,
                        model,
                        operation,
                        options?.signal,
                    );

                    out.end(message);
                } catch (error) {
                    const message = errorAssistantMessage(
                        model,
                        options?.signal,
                        error,
                        deps.limits.now(),
                    );

                    out.push({
                        type: "error",
                        reason: message.stopReason === "aborted" ? "aborted" : "error",
                        error: message,
                    });
                    out.end(message);
                }
            };

            void run();

            return out;
        },
    };
}

/** Wrap a pi-durable `Models` collection with the Pocket limit gate and usage recorder. */
export function createGatedModels(models: Models, deps: RequestRuntimeDeps): Models {
    const streamer = createRequestRuntime(models, deps);

    const completeSimple = async (
        model: Model<Api>,
        context: Context,
        options?: ModelsSimpleStreamOptions,
    ): Promise<AssistantMessage> => {
        const operation = (): Promise<AssistantMessage> =>
            models.completeSimple(model, context, {
                ...options,
                onResponse: async (response, responseModel) => {
                    observeProviderResponse(model, response, deps);
                    await options?.onResponse?.(response, responseModel);
                },
            });

        try {
            return await waitModelGate(deps.limits, model, operation, options?.signal);
        } catch (error) {
            return errorAssistantMessage(model, options?.signal, error, deps.limits.now());
        }
    };

    return new Proxy(models, {
        get(target, property, receiver) {
            if (property === "streamSimple") {
                return streamer.streamSimple;
            }

            if (property === "completeSimple") {
                return completeSimple;
            }

            const value = Reflect.get(target, property, target) as unknown;

            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
