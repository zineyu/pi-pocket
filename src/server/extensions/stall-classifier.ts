/** Shared classifier settings and verdict parsing for subagents and Agent Teams stall watches. */
import { classifierFor } from "../classify.ts";
import { classifyFor } from "../classifier-activity.ts";
import type { SettingField } from "../extension-settings.ts";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import { STALL_VERDICT_QUESTIONS, type StallVerdictResult } from "../stall-facts.ts";

export const STALLED_MINUTES = 30;
export const STOP_MINUTES = 60;
const VERDICT_TIMEOUT_MS = 10_000;

export const classifyModelSetting = (): SettingField => ({
    name: "classifyModel",
    label: "Classify model",
    description:
        "provider/modelId (empty uses Providers classifier). Sends the last 5 calls, arguments, and 800 chars of output.",
    type: "text",
    default: "",
});

export const activeLoopChecksSetting = (): SettingField => ({
    name: "activeLoopChecks",
    label: "Check active workers for loops",
    description:
        "Every 5 min while busy, sends the last 5 calls and 800 chars of output to the classifier to catch loops. Adds periodic classifier calls.",
    type: "boolean",
    default: false,
});

export function minutesSetting(
    web: ExtensionWeb | undefined,
    name: string,
    fallback: number,
): number {
    const value = web?.setting(name);

    return (typeof value === "number" ? value : fallback) * 60_000;
}

export async function classifyVerdict(
    host: PocketHost,
    web: ExtensionWeb | undefined,
    feature: Parameters<typeof classifyFor>[1],
    state: Record<string, unknown>,
    questions: typeof STALL_VERDICT_QUESTIONS,
): Promise<StallVerdictResult | undefined> {
    const call = typeof host.classify === "function" ? host.classify : undefined;

    if (call === undefined) {
        return undefined;
    }

    const model = classifierFor(host, web?.setting("classifyModel"));

    if (model === undefined) {
        return undefined;
    }

    const answers = await classifyFor(
        call,
        feature,
        { model, state, questions },
        VERDICT_TIMEOUT_MS,
    );
    const answer = answers?.verdict;

    return answer?.type === "choice" &&
        (answer.choice === "progressing" ||
            answer.choice === "looping" ||
            answer.choice === "stuck")
        ? {
              verdict: answer.choice,
              confidence:
                  typeof answer.confidence === "number" && Number.isFinite(answer.confidence)
                      ? answer.confidence
                      : 0,
          }
        : undefined;
}

export const classifierChosen = (host: PocketHost, web: ExtensionWeb | undefined): boolean =>
    classifierFor(host, web?.setting("classifyModel")) !== undefined;
