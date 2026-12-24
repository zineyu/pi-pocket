import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
    durationMs,
    durationOf,
    moment,
    parseLimitHeaders,
    parseUsageWindows,
    retryAfterMs,
    windowName,
} from "../src/models/limits.ts";

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5);

describe("limit header parsing", () => {
    test("Anthropic unified windows read utilization, status, and reset", () => {
        const windows = parseUsageWindows(
            {
                status: 200,
                headers: {
                    "anthropic-ratelimit-unified-5h-utilization": "0.59",
                    "anthropic-ratelimit-unified-5h-status": "allowed",
                    "anthropic-ratelimit-unified-5h-reset": "2026-01-02T08:04:05Z",
                    "anthropic-ratelimit-unified-7d-utilization": "0.9",
                    "anthropic-ratelimit-unified-7d-status": "rejected",
                    "anthropic-ratelimit-unified-7d-reset": "2026-01-09T03:04:05Z",
                },
            },
            NOW,
        );

        assert.equal(windows.length, 2);
        const fiveHour = windows.find((window) => window.id === "5h")!;
        const weekly = windows.find((window) => window.id === "7d")!;

        assert.equal(fiveHour.usedPercent, 59);
        assert.equal(fiveHour.state, "ok");
        assert.equal(fiveHour.tag, "5h");
        assert.equal(fiveHour.label, "5-hour window");
        assert.equal(fiveHour.resetAt, Date.UTC(2026, 0, 2, 8, 4, 5));
        assert.equal(weekly.usedPercent, 90);
        assert.equal(weekly.state, "limited");
        assert.equal(weekly.tag, "7d");
        assert.equal(weekly.label, "Weekly window");
        assert.equal(weekly.resetAt, Date.UTC(2026, 0, 9, 3, 4, 5));
    });

    test("Codex windows read used percent, window length, and reset", () => {
        const windows = parseUsageWindows(
            {
                status: 200,
                headers: {
                    "x-codex-primary-used-percent": "100",
                    "x-codex-primary-window-minutes": "300",
                    "x-codex-primary-reset-at": String(Math.round((NOW + 90_000) / 1000)),
                    "x-codex-secondary-used-percent": "40",
                    "x-codex-secondary-window-minutes": "10080",
                    "x-codex-secondary-reset-after-seconds": "3600",
                },
            },
            NOW,
        );

        assert.equal(windows.length, 2);
        const primary = windows.find((window) => window.id === "primary")!;
        const secondary = windows.find((window) => window.id === "secondary")!;

        assert.equal(primary.usedPercent, 100);
        assert.equal(primary.state, "limited");
        assert.equal(primary.tag, "5h");
        assert.equal(primary.label, "5-hour window");
        assert.equal(primary.resetAt, NOW + 90_000);
        assert.equal(secondary.usedPercent, 40);
        assert.equal(secondary.state, "ok");
        assert.equal(secondary.tag, "7d");
        assert.equal(secondary.label, "Weekly window");
        assert.equal(secondary.resetAt, NOW + 3_600_000);
    });

    test("counted token and request windows read remaining and reset", () => {
        const openai = parseUsageWindows(
            {
                status: 200,
                headers: {
                    "x-ratelimit-limit-tokens": "1000",
                    "x-ratelimit-remaining-tokens": "250",
                    "x-ratelimit-reset-tokens": "60s",
                },
            },
            NOW,
        );
        const anthropic = parseUsageWindows(
            {
                status: 200,
                headers: {
                    "anthropic-ratelimit-requests-limit": "100",
                    "anthropic-ratelimit-requests-remaining": "0",
                    "anthropic-ratelimit-requests-reset": "2026-01-02T03:09:05Z",
                },
            },
            NOW,
        );

        assert.equal(openai.length, 1);
        assert.equal(openai[0]!.id, "tokens");
        assert.equal(openai[0]!.usedPercent, 75);
        assert.equal(openai[0]!.state, "ok");
        assert.equal(openai[0]!.label, "Tokens per minute");
        assert.equal(openai[0]!.resetAt, NOW + 60_000);
        assert.equal(openai[0]!.detail, "250 of 1,000 left");
        assert.equal(anthropic.length, 1);
        assert.equal(anthropic[0]!.id, "requests");
        assert.equal(anthropic[0]!.usedPercent, 100);
        assert.equal(anthropic[0]!.state, "limited");
        assert.equal(anthropic[0]!.label, "Requests per minute");
        assert.equal(anthropic[0]!.resetAt, Date.UTC(2026, 0, 2, 3, 9, 5));
    });

    test("plain x-ratelimit windows read limit, remaining, and reset", () => {
        const windows = parseUsageWindows(
            {
                status: 200,
                headers: {
                    "x-ratelimit-limit": "200",
                    "x-ratelimit-remaining": "10",
                    "x-ratelimit-reset": "30s",
                },
            },
            NOW,
        );

        assert.equal(windows.length, 1);
        assert.equal(windows[0]!.id, "requests");
        assert.equal(windows[0]!.usedPercent, 95);
        assert.equal(windows[0]!.state, "low");
        assert.equal(windows[0]!.label, "Requests");
        assert.equal(windows[0]!.resetAt, NOW + 30_000);
        assert.equal(windows[0]!.detail, "10 of 200 left");
    });

    test("numeric reset values are durations, not epoch timestamps", () => {
        const plain = parseUsageWindows(
            {
                status: 200,
                headers: {
                    "x-ratelimit-limit": "200",
                    "x-ratelimit-remaining": "10",
                    "x-ratelimit-reset": "60",
                },
            },
            NOW,
        );
        const counted = parseUsageWindows(
            {
                status: 200,
                headers: {
                    "x-ratelimit-limit-tokens": "1000",
                    "x-ratelimit-remaining-tokens": "250",
                    "x-ratelimit-reset-tokens": "60",
                },
            },
            NOW,
        );
        const reading = parseLimitHeaders(
            {
                "x-ratelimit-limit": "100",
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": "60",
            },
            NOW,
        );

        assert.equal(plain[0]!.resetAt, NOW + 60_000);
        assert.equal(counted[0]!.resetAt, NOW + 60_000);
        assert.equal(reading?.resetAt, NOW + 60_000);
    });

    test("Retry-After on a 429 produces a retry window and reading", () => {
        const windows = parseUsageWindows({ status: 429, headers: { "retry-after": "30" } }, NOW);
        const ms = parseUsageWindows({ status: 429, headers: { "retry-after-ms": "1500" } }, NOW);
        const reading = parseLimitHeaders({ "retry-after": "30" }, NOW, { provider: "anthropic" });

        assert.equal(windows.length, 1);
        assert.equal(windows[0]!.id, "retry");
        assert.equal(windows[0]!.state, "limited");
        assert.equal(windows[0]!.resetAt, NOW + 30_000);
        assert.equal(ms[0]!.resetAt, NOW + 1500);
        assert.equal(retryAfterMs({ "retry-after": "12" }, NOW), 12_000);
        assert.deepEqual(reading, {
            resetAt: NOW + 30_000,
            scope: "model",
            kind: "reset",
            reason: "anthropic rate limit",
        });
    });

    test("parseLimitHeaders reads all four header families", () => {
        const unified = parseLimitHeaders(
            {
                "anthropic-ratelimit-unified-status": "rejected",
                "anthropic-ratelimit-unified-reset": "2026-01-02T04:04:05Z",
            },
            NOW,
        );
        const codex = parseLimitHeaders(
            {
                "x-codex-primary-used-percent": "100",
                "x-codex-primary-window-minutes": "10080",
                "x-codex-primary-reset-at": String(Math.round((NOW + 7200_000) / 1000)),
            },
            NOW,
        );
        const counted = parseLimitHeaders(
            {
                "x-ratelimit-limit-tokens": "1000",
                "x-ratelimit-remaining-tokens": "0",
                "x-ratelimit-reset-tokens": "60s",
            },
            NOW,
        );
        const plain = parseLimitHeaders(
            {
                "x-ratelimit-limit": "100",
                "x-ratelimit-remaining": "0",
                "x-ratelimit-reset": "45s",
            },
            NOW,
        );

        assert.equal(unified?.scope, "account");
        assert.equal(unified?.kind, "reset");
        assert.equal(unified?.resetAt, Date.UTC(2026, 0, 2, 4, 4, 5));
        assert.equal(codex?.scope, "account");
        assert.equal(codex?.long, true);
        assert.equal(codex?.resetAt, NOW + 7200_000);
        assert.equal(counted?.scope, "model");
        assert.equal(counted?.resetAt, NOW + 60_000);
        assert.equal(plain?.scope, "model");
        assert.equal(plain?.resetAt, NOW + 45_000);
        assert.equal(
            parseLimitHeaders(
                {
                    "x-ratelimit-limit": "200",
                    "x-ratelimit-remaining": "10",
                    "x-ratelimit-reset": "45s",
                },
                NOW,
            ),
            undefined,
        );
        assert.equal(
            parseLimitHeaders({ "anthropic-ratelimit-unified-5h-status": "rejected" }, NOW)?.kind,
            "backoff",
        );
    });

    test("helpers read durations, moments, and window names", () => {
        assert.equal(durationMs("6m0s"), 360_000);
        assert.equal(durationMs("20ms"), 20);
        assert.equal(durationMs("~5 min"), 300_000);
        assert.equal(durationOf("60"), 60_000);
        assert.equal(durationOf("1.5"), 1500);
        assert.equal(durationOf("30s"), 30_000);
        assert.equal(moment("2026-01-02T03:04:05Z"), Date.UTC(2026, 0, 2, 3, 4, 5));
        assert.equal(moment(String(Math.round(NOW / 1000))), NOW);
        assert.equal(moment("2026-01-02T03:04:05"), undefined);
        assert.deepEqual(windowName(300), { tag: "5h", label: "5-hour window" });
        assert.deepEqual(windowName(10080), { tag: "7d", label: "Weekly window" });
    });
});
