/**
 * Pure types, tuning defaults, formatting, and error-description helpers for `LimitGate`.
 */
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
    messageStatus,
    type ResponseFacts,
    responseFacts,
    type Scope,
    serverErrorHint,
    type Source,
} from "./limits.ts";

/** The adapters that send their requests through `options.fetch`, so the status and headers of a failure can be seen. */
export const RECORDS_FETCH = new Set([
    "anthropic-messages",
    "openai-completions",
    "openai-responses",
    "azure-openai-responses",
    "openai-codex-responses",
    "mistral-conversations",
    "pi-messages",
]);

/** Capture a hint from a small error body. The adapter still owns the original response. */
export async function recordResponse(response: Response): Promise<ResponseFacts> {
    const facts = responseFacts(response.status, response.headers);

    if (facts.status < 500 || facts.status >= 600 || facts.status === 529) {
        return facts;
    }

    try {
        const reader = response.clone().body?.getReader();

        if (reader === undefined) {
            return facts;
        }

        // Do not wait for an unfinished body after the adapter stopped reading. Cancelling a cloned body is not
        // awaited: its cancellation can wait for the other branch of the stream.
        const cancel = () => void reader.cancel().catch(() => {});
        const timeout = setTimeout(cancel, 1_000);
        const decoder = new TextDecoder();
        let bytes = 0;
        let text = "";

        timeout.unref();

        try {
            for (;;) {
                const { done, value } = await reader.read();

                if (done) {
                    const hint = serverErrorHint(facts.status, text + decoder.decode());

                    return hint === undefined ? facts : { ...facts, hint };
                }

                bytes += value.byteLength;

                if (bytes > 8 * 1024) {
                    return facts;
                }

                text += decoder.decode(value, { stream: true });
            }
        } finally {
            clearTimeout(timeout);
            cancel();
        }
    } catch {
        return facts;
    }
}

/** A request made with this in its options never waits: it fails as it would without the gate (titles, summaries). */
export const NO_WAIT = Symbol("pocket.noWait");

/** `options`, marked so that its request does not wait for a limit. */
export function noWait<const T extends object>(options: T): T {
    return { ...options, [NO_WAIT]: true };
}

export type LimitTuning = {
    /** The soonest a wait ends, so a reset of "now" cannot make a loop. */
    minWaitMs: number;
    /** Added to a known reset, so many sessions do not meet it at the same second: from, to. */
    resetJitterMs: [number, number];
    /** The waits when no time is known, in order; the last repeats. */
    backoffMs: number[];
    /** The longest total wait for overloads when no time is known. */
    maxBackoffMs: number;
    /** The retry interval for an unknown-reset subscription limit, within the owner's wait budget. */
    subscriptionBackoffMs: number;
    /** Between the sessions a gate lets go after its canary got content: from, to. */
    spacingMs: [number, number];
    /** How long a gate that gave up fails requests at once. */
    refuseMs: number;
    /** Tries of one gate before it gives up. */
    maxTries: number;
    /** A wait this long (or longer) is told to the people in the session: a push. */
    longWaitMs: number;
    /** A canary out this long with no content no longer holds the others: the next waiter may go too. */
    canaryStallMs: number;
};

export const DEFAULT_TUNING: LimitTuning = {
    minWaitMs: 5_000,
    resetJitterMs: [5_000, 30_000],
    backoffMs: [15_000, 30_000, 60_000, 120_000, 300_000, 600_000],
    maxBackoffMs: 30 * 60_000,
    subscriptionBackoffMs: 15 * 60_000,
    spacingMs: [1_000, 5_000],
    refuseMs: 5 * 60_000,
    maxTries: 40,
    longWaitMs: 10 * 60_000,
    canaryStallMs: 2 * 60_000,
};

/** Shared keys are strings. A symbol belongs only to the stream that created it and is never stored. */
export type GateKey = string | symbol;

/** What a gate shows to the people whose runs wait at it. */
export type WaitView = {
    key: GateKey;
    provider: string;
    /** The model, for a model gate or a single request's wait. */
    modelId?: string;
    scope: Scope | "request";
    /** `reset`: until a known time. `backoff`: no time is known. */
    kind: "reset" | "backoff";
    since: number;
    /** When the next request goes out (the canary). */
    until: number;
    /** The time the provider gave, when it gave one. */
    resetAt?: number;
    reason: string;
    tries: number;
    /** The canary is out now. */
    probing: boolean;
    /** The gate gave up: its requests fail at once, until `until`. */
    refusing?: true;
};

export type Waiter = {
    sessionId?: string;
    conversationId?: number;
    provider: string;
    modelId: string;
    signal?: AbortSignal | undefined;
    /** When this waiter may leave, after the gate opened. */
    releaseAt?: number;
    /** Ends the waiter's nap now. */
    poke?: () => void;
    told: boolean;
    /**
     * When this request first met a limit, and how many limit failures it has had since: kept across every gate it
     * moves through, so a limit that changes scope does not start its wait again.
     */
    since?: number;
    tries: number;
    /** Its private backoff, separate from the time and try count for shared gates. */
    retry?: Gate;
    /** The gate this request is in the set of. */
    at?: Gate | undefined;
};

export type Gate = {
    key: GateKey;
    scope: WaitView["scope"];
    provider: string;
    modelId?: string;
    kind: "reset" | "backoff";
    since: number;
    until: number;
    resetAt?: number;
    source?: Source;
    subscription?: true;
    reason: string;
    tries: number;
    state: "waiting" | "probing" | "refusing";
    refusal?: string;
    canary?: Waiter;
    /** When the canary went. */
    canarySince?: number;
    /** Sent by a person (Retry now), and when: a try each 30 seconds at most, and a failed one counts toward no cap. */
    manual?: boolean;
    manualAt?: number;
    waiters: Set<Waiter>;
    timer?: NodeJS.Timeout;
};

/** The least time between two manual tries of one gate. */
export const MANUAL_GAP_MS = 30_000;

const ZERO_USAGE = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Whether a stop signal fired (a function, so that a check after an await is not narrowed away). */
export function isAborted(signal: AbortSignal | undefined): boolean {
    return signal?.aborted === true;
}

/**
 * What a gate tells everyone who waits at it, and the tabs and pushes: fixed wording by kind, never the provider's own
 * text, which can hold ids of another person's organisation.
 */
export function describeLimit(
    provider: string,
    scope: WaitView["scope"],
    message = "",
    facts?: ResponseFacts,
): string {
    const names: Record<string, string> = {
        anthropic: "Claude",
        "openai-codex": "ChatGPT",
        openai: "OpenAI",
        "opencode-go": "OpenCode Go",
        openrouter: "OpenRouter",
    };
    const name = names[provider] ?? provider;

    if (scope === "request") {
        return `${name} could not continue this conversation`;
    }

    const status =
        facts !== undefined && facts.status >= 400 ? facts.status : messageStatus(message);
    const hint = facts?.hint ?? serverErrorHint(status, message);

    if (hint === "restart") {
        return `${name} is restarting`;
    }

    if (scope === "account") {
        return `${name}'s usage limit`;
    }

    if (status === 529 || hint === "overload") {
        return `${name} is overloaded`;
    }

    if (status !== undefined && status >= 500) {
        return `${name} returned server errors (${status})`;
    }

    if (status === 408) {
        return `${name} timed out`;
    }

    if (status === 409) {
        return `${name} reported a request conflict`;
    }

    if (
        status === undefined &&
        /server[ _-]error|internal[ _-]error|service.*unavailable/i.test(message)
    ) {
        return `${name} returned a server error`;
    }

    return `${name}'s rate limit`;
}

export const triesExhausted = (tries: number) =>
    `it did not clear after ${tries} ${tries === 1 ? "try" : "tries"}`;
export const gaveUp = (reason: string, why: string) => `${reason}. Not waiting: ${why}.`;

/** A span as people read it: `2 h 10 min`, `45 s`. */
export function span(ms: number): string {
    if (!Number.isFinite(ms) || ms > 1e12) {
        return "a very long time";
    }

    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 90) {
        return `${seconds} s`;
    }

    const minutes = Math.round(seconds / 60);

    if (minutes < 90) {
        return `${minutes} min`;
    }

    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;

    if (hours < 48) {
        return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
    }

    const days = Math.floor(hours / 24);

    return `${days} d ${hours % 24} h`;
}

/** A moment as text, in brackets, or nothing when it is not one a date can hold (a provider's huge number). */
export const when = (at: number) =>
    Number.isFinite(at) && Math.abs(at) <= 8.64e15
        ? ` (${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC)`
        : "";

export function failure(
    model: Model<Api>,
    started: number,
    stopReason: "error" | "aborted",
    errorMessage: string,
): AssistantMessage {
    return {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: ZERO_USAGE,
        stopReason,
        errorMessage,
        timestamp: started,
    };
}
