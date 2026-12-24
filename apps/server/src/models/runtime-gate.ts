import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type Context,
    type Model,
    type ModelsSimpleStreamOptions,
    type ProviderResponse,
} from "@earendil-works/pi-ai";
import type { UsageWindow } from "@pi-pocket/shared";
import type { LimitGate } from "./limit-gate.ts";
import { parseLimitHeaders, parseUsageWindows } from "./limits.ts";

export interface UsageRecorder {
    recordUsage(provider: string, windows: UsageWindow[], at?: number): void;
}

export interface RequestRuntimeDeps {
    limits: LimitGate;
    providers: UsageRecorder;
}

const RATE_LIMIT_BACKOFF_MS = 60_000;

function errorAssistantMessage(
    model: Model<Api>,
    signal: AbortSignal | undefined,
    error: unknown,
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
        timestamp: Date.now(),
    };
}

function normalizeHeaders(headers: Record<string, string>): Record<string, string> {
    const normalized: Record<string, string> = {};

    for (const [name, value] of Object.entries(headers)) {
        normalized[name.toLowerCase()] = value;
    }

    return normalized;
}

/**
 * Wrap the shared ModelRuntime so every pi-ai model request observes response headers into usage,
 * closes the SQLite limit gate on limit responses, and waits on any closed gate before dispatching.
 */
export function createRequestRuntime(
    runtime: ModelRuntime,
    deps: RequestRuntimeDeps,
): ModelRuntime {
    const observeResponse = (model: Model<Api>, response: ProviderResponse): void => {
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
            const key =
                reading.scope === "account" ? model.provider : `${model.provider}/${model.id}`;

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
    };

    const streamSimple = (
        model: Model<Api>,
        context: Context,
        options?: ModelsSimpleStreamOptions,
    ) => {
        const out = createAssistantMessageEventStream();
        const run = async (): Promise<void> => {
            const operation = async (): Promise<AssistantMessage> => {
                const stream = runtime.streamSimple(model, context, {
                    ...options,
                    onResponse: async (response, responseModel) => {
                        observeResponse(model, response);
                        await options?.onResponse?.(response, responseModel);
                    },
                });

                for await (const event of stream) {
                    out.push(event);
                }

                return stream.result();
            };

            try {
                const message = await deps.limits.wait(
                    model.provider,
                    () => deps.limits.wait(`${model.provider}/${model.id}`, operation),
                    { signal: options?.signal },
                );

                out.end(message);
            } catch (error) {
                const message = errorAssistantMessage(model, options?.signal, error);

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
    };

    return new Proxy(runtime, {
        get(target, property) {
            if (property === "streamSimple") {
                return streamSimple;
            }

            const value = Reflect.get(target, property, target);

            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
