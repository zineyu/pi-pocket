import type { UsageWindow } from "@pi-pocket/shared";

const LOW_AT = 15;
const LIMITED_STATUS = /^(rejected|limited|exhausted|blocked|denied)$/i;

export interface HeaderFacts {
    status?: number;
    headers: Record<string, string>;
}

const UNITS: Record<string, number> = {
    ms: 1,
    millisecond: 1,
    milliseconds: 1,
    s: 1000,
    sec: 1000,
    secs: 1000,
    second: 1000,
    seconds: 1000,
    m: 60_000,
    min: 60_000,
    mins: 60_000,
    minute: 60_000,
    minutes: 60_000,
    h: 3_600_000,
    hr: 3_600_000,
    hrs: 3_600_000,
    hour: 3_600_000,
    hours: 3_600_000,
    d: 86_400_000,
    day: 86_400_000,
    days: 86_400_000,
};

/** A duration as a provider writes it, in milliseconds: `34s`, `6m0s`, `1h2m3.5s`, `20ms`, `~5 min`. */
export function durationMs(text: string): number | undefined {
    let total = 0;
    let found = false;

    for (const part of text.matchAll(/(\d+(?:\.\d+)?)\s*(ms|[a-z]+)/gi)) {
        const unit = UNITS[part[2]!.toLowerCase()];

        if (unit === undefined) {
            return undefined;
        }

        total += Number(part[1]) * unit;
        found = true;
    }

    return found ? Math.round(total) : undefined;
}

/** A reset duration: bare numbers are seconds, other values use `durationMs`. */
export function durationOf(text: string | undefined): number | undefined {
    const value = text?.trim() ?? "";

    if (value === "") {
        return undefined;
    }

    return /^\d+(\.\d+)?$/.test(value) ? Math.round(Number(value) * 1000) : durationMs(value);
}

function epochMs(value: number): number {
    return value < 1e11 ? value * 1000 : value;
}

/** A moment as epoch seconds or milliseconds, or an ISO date. */
export function moment(value: string | number | undefined, requireTz = true): number | undefined {
    if (value === undefined || value === "") {
        return undefined;
    }

    const text = typeof value === "string" ? value.trim() : value;

    if (text === "") {
        return undefined;
    }

    const number = typeof text === "number" ? text : Number(text);

    if (Number.isFinite(number)) {
        return Math.round(epochMs(number));
    }

    if (requireTz && !/(?:Z|[+-]\d{2}:?\d{2}|\bUTC|\bGMT)$/i.test(String(text))) {
        return undefined;
    }

    const parsed = Date.parse(String(text));

    return Number.isNaN(parsed) ? undefined : parsed;
}

/** When `Retry-After` (seconds or date) or `retry-after-ms` says to try again, as epoch ms. */
export function retryAfter(headers: Record<string, string>, now: number): number | undefined {
    const ms = headers["retry-after-ms"];

    if (ms !== undefined && Number.isFinite(Number(ms))) {
        return now + Number(ms);
    }

    const value = headers["retry-after"];

    if (value === undefined || value === "") {
        return undefined;
    }

    const seconds = Number(value);

    if (Number.isFinite(seconds)) {
        return now + seconds * 1000;
    }

    const date = Date.parse(value);

    return Number.isNaN(date) ? undefined : date;
}

export function retryAfterMs(headers: Record<string, string>, now: number): number | undefined {
    const at = retryAfter(headers, now);

    return at === undefined ? undefined : Math.max(0, at - now);
}

/** Keep only limit-related response headers. */
const KEPT_HEADER =
    /^(retry-after(-ms)?|anthropic-ratelimit-.+|x-ratelimit-.+|x-codex-.+|x-should-retry)$/;

export function responseFacts(
    status: number,
    headers: { forEach(callback: (value: string, name: string) => void): void },
): HeaderFacts {
    const kept: Record<string, string> = {};

    headers.forEach((value, name) => {
        const lower = name.toLowerCase();

        if (KEPT_HEADER.test(lower)) {
            kept[lower] = value.slice(0, 200);
        }
    });

    return { status, headers: kept };
}

function numberOf(value: string | undefined): number | undefined {
    if (value === undefined || value.trim() === "") {
        return undefined;
    }

    const number = Number(value);

    return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function timeOf(value: string | undefined): number | undefined {
    return moment(value, false);
}

const clampPercent = (value: number): number => Math.max(0, Math.min(100, Math.round(value)));

const count = (value: number): string => {
    if (value >= 1_000_000) {
        return `${Number((value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1))}M`;
    }

    if (value >= 100_000) {
        return `${Math.round(value / 1000)}k`;
    }

    return Math.round(value).toLocaleString("en-US");
};

export function windowName(minutes: number): { tag: string; label: string } {
    if (minutes >= 10_080 && minutes % 10_080 === 0) {
        const weeks = minutes / 10_080;

        return weeks === 1
            ? { tag: "7d", label: "Weekly window" }
            : { tag: `${weeks * 7}d`, label: `${weeks}-week window` };
    }

    if (minutes >= 1440 && minutes % 1440 === 0) {
        const days = minutes / 1440;

        return days === 1
            ? { tag: "1d", label: "Daily window" }
            : { tag: `${days}d`, label: `${days}-day window` };
    }

    if (minutes >= 60 && minutes % 60 === 0) {
        return { tag: `${minutes / 60}h`, label: `${minutes / 60}-hour window` };
    }

    return { tag: `${minutes}m`, label: `${minutes}-minute window` };
}

function state(exhausted: boolean, rawLeft: number): UsageWindow["state"] {
    if (exhausted) {
        return "limited";
    }

    return clampPercent(rawLeft) < LOW_AT ? "low" : "ok";
}

function unifiedWindows(headers: Record<string, string>): UsageWindow[] {
    const ids = new Set<string>();

    for (const name of Object.keys(headers)) {
        const match =
            /^anthropic-ratelimit-unified-(\d+[hd][a-z0-9_]*)-(utilization|remaining|status|reset)$/.exec(
                name,
            );

        if (match?.[1] !== undefined) {
            ids.add(match[1]);
        }
    }

    const windows: UsageWindow[] = [];

    for (const id of [...ids].sort()) {
        const get = (part: string) => headers[`anthropic-ratelimit-unified-${id}-${part}`];
        const utilization = numberOf(get("utilization"));
        const remaining = numberOf(get("remaining"));
        const rawLeft =
            utilization !== undefined
                ? (1 - Math.min(1, utilization)) * 100
                : remaining !== undefined
                  ? Math.min(1, remaining) * 100
                  : undefined;
        const limited = LIMITED_STATUS.test(get("status") ?? "");
        const exhausted =
            limited || (utilization !== undefined && utilization >= 1) || remaining === 0;

        if (rawLeft === undefined && !exhausted) {
            continue;
        }

        const resetAt = timeOf(get("reset"));
        const length = /^(\d+)([hd])/.exec(id);
        const minutes =
            length === null ? undefined : Number(length[1]) * (length[2] === "d" ? 1440 : 60);
        const name = minutes === undefined ? { tag: id, label: id } : windowName(minutes);
        const measured =
            rawLeft === undefined
                ? { usedPercent: 100, state: "limited" as const }
                : {
                      usedPercent: 100 - clampPercent(rawLeft),
                      state: state(exhausted, rawLeft),
                  };

        windows.push({
            id,
            tag: name.tag,
            label: name.label,
            ...measured,
            ...(resetAt === undefined ? {} : { resetAt }),
        });
    }

    return windows;
}

function codexWindows(headers: Record<string, string>, at: number): UsageWindow[] {
    const windows: UsageWindow[] = [];

    for (const which of ["primary", "secondary"] as const) {
        const used = numberOf(headers[`x-codex-${which}-used-percent`]);

        if (used === undefined) {
            continue;
        }

        const rawLeft = 100 - Math.min(100, used);
        const minutes = numberOf(headers[`x-codex-${which}-window-minutes`]);
        const after = numberOf(headers[`x-codex-${which}-reset-after-seconds`]);
        const resetAt =
            timeOf(headers[`x-codex-${which}-reset-at`]) ??
            (after === undefined ? undefined : at + Math.round(after * 1000));
        const name =
            minutes !== undefined && minutes > 0
                ? windowName(Math.round(minutes))
                : { tag: "", label: which === "primary" ? "Primary window" : "Secondary window" };

        windows.push({
            id: which,
            tag: name.tag,
            label: name.label,
            usedPercent: clampPercent(used),
            state: state(used >= 100, rawLeft),
            ...(resetAt === undefined ? {} : { resetAt }),
        });
    }

    return windows;
}

const COUNTED = [
    { part: "requests", name: "Requests", id: "requests", tag: "req" },
    { part: "tokens", name: "Tokens", id: "tokens", tag: "tok" },
    { part: "input-tokens", name: "Input tokens", id: "input-tokens", tag: "in" },
    { part: "output-tokens", name: "Output tokens", id: "output-tokens", tag: "out" },
] as const;

function countedWindows(headers: Record<string, string>, at: number): UsageWindow[] {
    const windows: UsageWindow[] = [];

    for (const each of COUNTED) {
        for (const family of ["anthropic", "openai"] as const) {
            const limit = numberOf(
                headers[
                    family === "anthropic"
                        ? `anthropic-ratelimit-${each.part}-limit`
                        : `x-ratelimit-limit-${each.part}`
                ],
            );
            const remaining = numberOf(
                headers[
                    family === "anthropic"
                        ? `anthropic-ratelimit-${each.part}-remaining`
                        : `x-ratelimit-remaining-${each.part}`
                ],
            );
            const reset =
                headers[
                    family === "anthropic"
                        ? `anthropic-ratelimit-${each.part}-reset`
                        : `x-ratelimit-reset-${each.part}`
                ];

            if (remaining === undefined || (limit === undefined && remaining > 0)) {
                continue;
            }

            if (windows.some((window) => window.id === each.id)) {
                continue;
            }

            const resetAt =
                family === "anthropic"
                    ? timeOf(reset)
                    : (() => {
                          const after = durationOf(reset);

                          return after === undefined ? timeOf(reset) : at + after;
                      })();
            const rawLeft =
                limit !== undefined && limit > 0
                    ? (Math.min(remaining, limit) / limit) * 100
                    : remaining <= 0
                      ? 0
                      : undefined;
            const minute =
                family === "anthropic" || (resetAt !== undefined && resetAt - at <= 120_000);

            windows.push({
                id: each.id,
                tag: each.tag,
                label: minute ? `${each.name} per minute` : each.name,
                usedPercent:
                    rawLeft === undefined ? 0 : remaining <= 0 ? 100 : 100 - clampPercent(rawLeft),
                state: state(remaining <= 0, rawLeft ?? 100),
                ...(limit === undefined || limit <= 0
                    ? {}
                    : { detail: `${count(remaining)} of ${count(limit)} left` }),
                ...(resetAt === undefined ? {} : { resetAt }),
            });
        }
    }

    return windows;
}

function plainWindow(headers: Record<string, string>, at: number): UsageWindow[] {
    const limit = numberOf(headers["x-ratelimit-limit"]);
    const remaining = numberOf(headers["x-ratelimit-remaining"]);

    if (limit === undefined || limit <= 0 || remaining === undefined) {
        return [];
    }

    const reset = headers["x-ratelimit-reset"];
    const after = /^\d{9,}/.test(reset ?? "") ? undefined : durationOf(reset);
    const resetAt = after === undefined ? timeOf(reset) : at + after;
    const rawLeft = (Math.min(remaining, limit) / limit) * 100;

    return [
        {
            id: "requests",
            tag: "req",
            label: "Requests",
            usedPercent: remaining <= 0 ? 100 : 100 - clampPercent(rawLeft),
            state: state(remaining <= 0, rawLeft),
            detail: `${count(remaining)} of ${count(limit)} left`,
            ...(resetAt === undefined ? {} : { resetAt }),
        },
    ];
}

/** Read a response's limit headers into normalized usage windows. */
export function parseUsageWindows(
    facts: { status?: number; headers: Record<string, string> },
    at: number,
): UsageWindow[] {
    const headers = facts.headers;
    const windows = [
        ...unifiedWindows(headers),
        ...codexWindows(headers, at),
        ...countedWindows(headers, at),
        ...plainWindow(headers, at),
    ];

    if (
        (facts.status === 429 || facts.status === 529) &&
        !windows.some((window) => window.state === "limited")
    ) {
        const ms = retryAfterMs(headers, at);

        if (ms !== undefined && ms > 0) {
            windows.push({
                id: "retry",
                label: "Rate limit",
                usedPercent: 100,
                state: "limited",
                resetAt: at + ms,
            });
        }
    }

    return windows;
}

export interface LimitHeaderReading {
    resetAt?: number;
    scope: "account" | "model";
    kind: "reset" | "backoff";
    long?: true;
    reason: string;
}

/** Read whether limit headers close the gate, for how long, and at what scope. */
export function parseLimitHeaders(
    headers: Record<string, string>,
    now: number,
    options: { provider?: string; modelId?: string } = {},
): LimitHeaderReading | undefined {
    const lookLower = (name: string) => headers[name.toLowerCase()];
    const unified = lookLower("anthropic-ratelimit-unified-status");
    const claim = lookLower("anthropic-ratelimit-unified-representative-claim")?.trim() ?? "";
    const modelLimited = /opus|sonnet|haiku|fable/i.test(claim);
    const week = lookLower("anthropic-ratelimit-unified-7d-status") === "rejected";
    const hours5 = lookLower("anthropic-ratelimit-unified-5h-status") === "rejected";

    if (week || hours5) {
        const named = lookLower(`anthropic-ratelimit-unified-${week ? "7d" : "5h"}-reset`);
        const resetAt =
            moment(named) ??
            moment(lookLower("anthropic-ratelimit-unified-reset")) ??
            retryAfter(headers, now);

        return {
            ...(resetAt === undefined ? {} : { resetAt }),
            scope: modelLimited ? "model" : "account",
            kind: resetAt === undefined ? "backoff" : "reset",
            ...(week ? { long: true as const } : {}),
            reason: week ? "usage limit of days" : "account usage limit",
        };
    }

    if (unified !== undefined || lookLower("anthropic-ratelimit-unified-reset") !== undefined) {
        const rejected = unified === undefined || unified === "rejected";
        const resetAt =
            moment(lookLower("anthropic-ratelimit-unified-reset")) ?? retryAfter(headers, now);

        if (rejected) {
            return {
                ...(resetAt === undefined ? {} : { resetAt }),
                scope: modelLimited ? "model" : "account",
                kind: resetAt === undefined ? "backoff" : "reset",
                reason: modelLimited ? "model usage limit" : "account usage limit",
            };
        }
    }

    const codex: number[] = [];
    let full = false;
    let long = false;

    for (const window of ["primary", "secondary"]) {
        const used = Number(lookLower(`x-codex-${window}-used-percent`));

        if (used >= 100) {
            full = true;
            long ||= Number(lookLower(`x-codex-${window}-window-minutes`)) > 300;

            const at = moment(lookLower(`x-codex-${window}-reset-at`));
            const after = Number(lookLower(`x-codex-${window}-reset-after-seconds`));

            if (at !== undefined) {
                codex.push(at);
            } else if (Number.isFinite(after)) {
                codex.push(now + after * 1000);
            }
        }
    }

    if (full) {
        const resetAt = codex.length > 0 ? Math.max(...codex) : retryAfter(headers, now);

        return {
            ...(resetAt === undefined ? {} : { resetAt }),
            scope: "account",
            kind: resetAt === undefined ? "backoff" : "reset",
            ...(long ? { long: true as const } : {}),
            reason: long ? "usage limit of days" : "account usage limit",
        };
    }

    const resets: { at: number; empty: boolean }[] = [];

    for (const [name, value] of Object.entries(headers)) {
        const open = /^x-ratelimit-reset-(.+)$/.exec(name);
        const dated = /^anthropic-ratelimit-(?!unified)(.+)-reset$/.exec(name);
        const what = open?.[1] ?? dated?.[1];

        if (what === undefined) {
            continue;
        }

        const openAfter = /^\d{9,}/.test(value) ? undefined : durationOf(value);
        const openAt = openAfter === undefined ? moment(value, false) : now + openAfter;
        const at = open !== null ? openAt : moment(value);
        const remaining =
            headers[`x-ratelimit-remaining-${what}`] ??
            headers[`anthropic-ratelimit-${what}-remaining`];

        if (
            at !== undefined &&
            Number.isFinite(at) &&
            (remaining === undefined || Number(remaining) <= 0)
        ) {
            resets.push({ at, empty: remaining !== undefined && Number(remaining) <= 0 });
        }
    }

    const plainReset = headers["x-ratelimit-reset"];

    if (plainReset !== undefined) {
        const after = /^\d{9,}/.test(plainReset) ? undefined : durationOf(plainReset);
        const at = after !== undefined ? now + after : moment(plainReset, false);
        const remaining = numberOf(headers["x-ratelimit-remaining"]);

        if (at !== undefined && (remaining === undefined || remaining <= 0)) {
            resets.push({ at, empty: remaining !== undefined && remaining <= 0 });
        }
    }

    const wait = retryAfter(headers, now);
    const empty = resets.filter((each) => each.empty).map((each) => each.at);
    const fromLimits =
        empty.length > 0
            ? Math.max(...empty)
            : resets.length > 0
              ? Math.min(...resets.map((each) => each.at))
              : undefined;
    const chosen = wait ?? fromLimits;
    const hasLimit = chosen !== undefined || empty.length > 0;
    const onlyRetry = Object.keys(headers).some((name) => name.startsWith("retry-after"));

    if (!hasLimit && !onlyRetry) {
        return undefined;
    }

    return {
        ...(chosen === undefined ? {} : { resetAt: chosen }),
        scope: "model",
        kind: chosen === undefined ? "backoff" : "reset",
        reason: options.provider === undefined ? "rate limit" : `${options.provider} rate limit`,
    };
}
