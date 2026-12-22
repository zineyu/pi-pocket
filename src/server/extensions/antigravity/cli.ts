/**
 * Antigravity CLI catalog, command builder, stream parser, summary formatter, and sidecar pruning helpers.
 */
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, realpath, rmdir, stat, unlink } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defang, quoted } from "../../infra/fence.ts";
import { ANSI, CONVERSATION_ID, type StepUsage, usageOf } from "./steps.ts";

export const ANTIGRAVITY_EXTENSION = "pocket-antigravity";
/** How much of the start of a run's output the live list reads for its model, agent, and conversation. */
export const PROGRESS_HEAD_BYTES = 131_072;
/** How much of a run's recent output the live list reads for its progress. */
export const PROGRESS_RECENT_CHARS = 200_000;

/** The key prefix of this module's background tasks: list, output, and stop see only these. */
export const KEY_PREFIX = "antigravity:";

/** Under the kernel's limit for one argument (128 KiB), at up to 4 bytes a character. */
export const MAX_TASK = 30_000;

/** How long `agy models` / `agy agents` may run and how much output they may print. */
const CLI_QUERY_TIMEOUT_MS = 15_000;
const MAX_CLI_QUERY_OUTPUT = 256 * 1024;

/** Cached `agy models` / `agy agents` TTL in memory (cleared on Refresh or binary change). */
export const CATALOG_CACHE_MS = 5 * 60_000;
/** Remove old task and conversation sidecar files after 30 days (swept at most once per hour). */
const PRUNE_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** What each mode adds to `agy`'s command line. Only the owner's setting chooses it; Pi cannot. */
export const MODES: Record<string, string[]> = {
    plan: ["--mode", "plan"],
    "accept-edits": ["--mode", "accept-edits"],
    auto: ["--mode", "auto"],
    "skip-permissions": ["--dangerously-skip-permissions"],
};

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const BAKED_EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i;

export type AgyModel = {
    id: string;
    label: string;
    family: string;
    variant: string;
    orchestrator: boolean;
    bakedEffort: boolean;
};

export type AgyAgent = {
    id: string;
    description: string;
};

type AgyToolActivity = {
    name: string;
    state: string;
    detail?: string;
    error?: string;
};

export type ParsedAgyStream = {
    hasEvents: boolean;
    conversationId?: string;
    model?: string;
    agent?: string;
    permissionMode?: string;
    status?: string;
    response?: string;
    error?: string;
    durationSeconds?: number;
    numTurns?: number;
    /** Why the run ended early (`print_timeout`, `interrupted`, `error`); absent on a normal end. */
    finishedReason?: string;
    usage?: StepUsage;
    streamedText: string;
    activeStep?: string;
    tools: AgyToolActivity[];
    notices: string[];
};

/** Orchestrator models configure planner/executor effort internally and do not take standalone `--effort`. */
export function isOrchestratorModel(model: string): boolean {
    const trimmed = model.trim();

    return (
        /^gemini-pro-orchestrator(?:$|[-\s(])/i.test(trimmed) ||
        /^orchestrator(?:$|[-\s(])/i.test(trimmed)
    );
}

/**
 * Whether `model` already carries its thinking level in its slug (e.g. `gemini-4-neon-xhigh`) or is an Orchestrator
 * model: passing a separate `--effort` alongside these either conflicts with the chosen level or does not apply.
 */
export function modelHasBakedEffort(model: string): boolean {
    const trimmed = model.trim();

    return trimmed !== "" && (isOrchestratorModel(trimmed) || BAKED_EFFORT_SUFFIX.test(trimmed));
}

function cleanCliLine(rawLine: string): string {
    // Terminal spinners overwrite the current line with `\r`: keep only what landed after the last `\r`.
    const segment = rawLine.includes("\r") ? rawLine.slice(rawLine.lastIndexOf("\r") + 1) : rawLine;

    return segment.trim();
}

/** `agy models` prints `<slug>\t<Label>` when piped and padded columns (`<slug>  <Label>`) on a TTY: both are read. */
export function parseAgyModels(output: string): AgyModel[] {
    const seen = new Set<string>();
    const models: AgyModel[] = [];

    for (const rawLine of output.replace(ANSI, "").split("\n")) {
        const line = cleanCliLine(rawLine);

        if (
            line === "" ||
            /^-+$/.test(line) ||
            /^available models\b/i.test(line) ||
            /^fetching\b/i.test(line)
        ) {
            continue;
        }

        const match = /^([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\t+|\s{2,})(.+)$/.exec(line);

        if (match === null) {
            continue;
        }

        const id = match[1]!;
        const label = match[2]!.trim();

        if (
            id.toLowerCase() === "id" ||
            id.toLowerCase() === "model" ||
            id.toLowerCase() === "name" ||
            seen.has(id)
        ) {
            continue;
        }

        const grouped = /^(.*?)\s*\(([^()]+)\)$/.exec(label);
        const family = grouped !== null && grouped[1]!.trim() !== "" ? grouped[1]!.trim() : label;
        const variant = grouped !== null ? grouped[2]!.trim() : "";
        const orchestrator = isOrchestratorModel(id) || isOrchestratorModel(label);

        seen.add(id);
        models.push({
            id,
            label,
            family,
            variant,
            orchestrator,
            bakedEffort: orchestrator || BAKED_EFFORT_SUFFIX.test(id),
        });
    }

    return models;
}

/** Parse the output of `agy agents` (tab-separated, space-padded, or single-token agent names). */
export function parseAgyAgents(output: string): AgyAgent[] {
    const seen = new Set<string>();
    const agents: AgyAgent[] = [];

    for (const rawLine of output.replace(ANSI, "").split("\n")) {
        const line = cleanCliLine(rawLine);

        if (
            line === "" ||
            /^-+$/.test(line) ||
            /^(?:available|no)\s+agents?\b/i.test(line) ||
            /^fetching\b/i.test(line)
        ) {
            continue;
        }

        const tabular = /^([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\t+|\s{2,})(.+)$/.exec(line);
        const bare = tabular === null ? /^([A-Za-z0-9][A-Za-z0-9._:/-]*)$/.exec(line) : null;
        const id = tabular?.[1] ?? bare?.[1];

        if (id === undefined) {
            continue;
        }

        if (id.toLowerCase() === "name" || id.toLowerCase() === "agent" || seen.has(id)) {
            continue;
        }

        seen.add(id);
        agents.push({ id, description: tabular?.[2]?.trim() ?? "" });
    }

    return agents;
}

/** Run a short read-only `agy <subcommand>` query (never reads credentials or config directly). */
function runAgyQuery(binary: string, subcommand: string, signal?: AbortSignal): Promise<string> {
    return new Promise((resolveOut, rejectOut) => {
        if (signal?.aborted) {
            rejectOut(new Error(`agy ${subcommand} was cancelled.`));

            return;
        }

        const child = spawn(binary, [subcommand], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;

        const finish = (fn: () => void) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            fn();
        };

        const kill = () => {
            try {
                child.kill("SIGTERM");
            } catch {
                // Already exited.
            }
        };

        const onAbort = () => {
            kill();
            finish(() => rejectOut(new Error(`agy ${subcommand} was cancelled.`)));
        };

        const timer = setTimeout(() => {
            timedOut = true;
            kill();
            finish(() =>
                rejectOut(
                    new Error(
                        `agy ${subcommand} timed out after ${Math.round(CLI_QUERY_TIMEOUT_MS / 1000)}s.`,
                    ),
                ),
            );
        }, CLI_QUERY_TIMEOUT_MS);

        signal?.addEventListener("abort", onAbort, { once: true });

        child.stdout.on("data", (chunk: Buffer) => {
            if (stdout.length < MAX_CLI_QUERY_OUTPUT) {
                stdout += chunk.toString("utf8").slice(0, MAX_CLI_QUERY_OUTPUT - stdout.length);
            }
        });

        child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < MAX_CLI_QUERY_OUTPUT) {
                stderr += chunk.toString("utf8").slice(0, MAX_CLI_QUERY_OUTPUT - stderr.length);
            }
        });

        child.once("error", (error) => {
            finish(() => rejectOut(new Error(`Could not run agy ${subcommand}: ${error.message}`)));
        });

        child.once("close", (code) => {
            if (timedOut) {
                return;
            }

            if (code !== 0) {
                const detail = (stderr || stdout)
                    .replace(ANSI, "")
                    .split(/\r?\n/)
                    .map(cleanCliLine)
                    .filter((line) => line !== "")
                    .slice(-3)
                    .join(" ");

                finish(() =>
                    rejectOut(
                        new Error(
                            detail !== ""
                                ? `agy ${subcommand} exited with ${code ?? "a signal"}: ${detail}`
                                : `agy ${subcommand} exited with ${code ?? "a signal"}.`,
                        ),
                    ),
                );

                return;
            }

            finish(() => resolveOut(stdout));
        });
    });
}

export async function listAgyModels(binary: string, signal?: AbortSignal): Promise<AgyModel[]> {
    return parseAgyModels(await runAgyQuery(binary, "models", signal));
}

export async function listAgyAgents(binary: string, signal?: AbortSignal): Promise<AgyAgent[]> {
    return parseAgyAgents(await runAgyQuery(binary, "agents", signal));
}

/** One word for a POSIX shell, in single quotes: nothing in it is expanded. */
export function shellQuote(word: string): string {
    return `'${word.replace(/'/g, `'\\''`)}'`;
}

export type AgyOptions = {
    binary: string;
    taskFile: string;
    folder: string;
    mode: string;
    model: string;
    effort: string;
    agent?: string;
    sandbox: boolean;
    timeLimitMinutes: number;
    /** A conversation id (a UUID) that `agy --conversation` continues. */
    conversation?: string;
    /** Environment for agy and its hooks, such as the steering inbox. */
    env?: Record<string, string>;
};

/** A background task's id: 6 hex digits, or more for attempt ids (from 0x1000000). */
export const RUN_ID = /^[0-9a-f]{6,16}$/i;

/** The conversation id in the first lines of a run's stream-json output: the `init` event's, or a step's. */
export function conversationOf(output: string): string | undefined {
    for (const line of output.split("\n")) {
        if (!line.startsWith("{")) {
            continue;
        }

        try {
            const event = JSON.parse(line) as {
                conversation_id?: unknown;
                step_update?: { conversation_id?: unknown };
                result?: { conversation_id?: unknown };
            };
            const id =
                event.conversation_id ??
                event.step_update?.conversation_id ??
                event.result?.conversation_id;

            if (typeof id === "string" && CONVERSATION_ID.test(id)) {
                return id.toLowerCase();
            }
        } catch {
            // Not a JSON line.
        }
    }

    return undefined;
}

function toolDetail(parameters: unknown): string | undefined {
    if (parameters === null || typeof parameters !== "object") {
        return undefined;
    }

    const params = parameters as Record<string, unknown>;

    for (const key of ["CommandLine", "command", "Path", "path", "TargetFile", "query", "url"]) {
        const value = params[key];

        if (typeof value === "string" && value.trim() !== "") {
            const oneLine = value.replace(/\s+/g, " ").trim();

            return oneLine.length > 80 ? `${oneLine.slice(0, 77)}...` : oneLine;
        }
    }

    return undefined;
}

/**
 * Parse `agy --output-format stream-json` NDJSON output (init, step_update, result) plus any plain stderr notices
 * into a snapshot.
 */
export function parseAgyStream(output: string): ParsedAgyStream {
    const parsed: ParsedAgyStream = {
        hasEvents: false,
        streamedText: "",
        tools: [],
        notices: [],
    };
    const toolsByStep = new Map<number, AgyToolActivity>();
    const seenNotices = new Set<string>();

    for (const rawLine of output.replace(ANSI, "").split("\n")) {
        const line = cleanCliLine(rawLine);

        if (line === "") {
            continue;
        }

        if (!line.startsWith("{")) {
            // The end of an event line whose start fell before a read window: not something agy said.
            if (/[}\]]$/.test(line) && /"[\w$-]+":/.test(line)) {
                continue;
            }

            if (!seenNotices.has(line) && parsed.notices.length < 12) {
                seenNotices.add(line);
                parsed.notices.push(line);
            }

            continue;
        }

        let record: Record<string, unknown>;

        try {
            record = JSON.parse(line) as Record<string, unknown>;
        } catch {
            continue;
        }

        const kind = typeof record.event === "string" ? record.event : undefined;

        if (kind === undefined) {
            continue;
        }

        parsed.hasEvents = true;

        if (
            typeof record.conversation_id === "string" &&
            CONVERSATION_ID.test(record.conversation_id)
        ) {
            parsed.conversationId = record.conversation_id.toLowerCase();
        }

        if (kind === "init" && record.init !== null && typeof record.init === "object") {
            const init = record.init as Record<string, unknown>;

            if (typeof init.model === "string" && init.model !== "") {
                parsed.model = init.model;
            }

            if (typeof init.agent === "string" && init.agent !== "") {
                parsed.agent = init.agent;
            }

            if (typeof init.permission_mode === "string" && init.permission_mode !== "") {
                parsed.permissionMode = init.permission_mode;
            }

            continue;
        }

        if (
            kind === "step_update" &&
            record.step_update !== null &&
            typeof record.step_update === "object"
        ) {
            const step = record.step_update as Record<string, unknown>;

            if (
                typeof step.conversation_id === "string" &&
                CONVERSATION_ID.test(step.conversation_id)
            ) {
                parsed.conversationId = step.conversation_id.toLowerCase();
            }

            const stepType = typeof step.step_type === "string" ? step.step_type : "";
            const state = typeof step.state === "string" ? step.state : "";
            const stepIndex =
                typeof step.step_index === "number" ? step.step_index : parsed.tools.length;

            if (typeof step.text_delta === "string" && step.text_delta !== "") {
                parsed.streamedText += step.text_delta;
            }

            if (stepType === "tool") {
                const info =
                    step.tool_info !== null && typeof step.tool_info === "object"
                        ? (step.tool_info as Record<string, unknown>)
                        : undefined;
                const name =
                    (typeof info?.name === "string" && info.name) ||
                    (typeof step.tool_name === "string" && step.tool_name) ||
                    "tool";
                const detail = toolDetail(info?.parameters);
                const errObj =
                    info?.error !== null && typeof info?.error === "object"
                        ? (info.error as Record<string, unknown>)
                        : undefined;
                const errMsg =
                    typeof errObj?.message === "string"
                        ? errObj.message
                        : typeof info?.error === "string"
                          ? info.error
                          : undefined;
                const existing = toolsByStep.get(stepIndex);

                if (existing !== undefined) {
                    existing.name = name;
                    existing.state = state || existing.state;

                    if (detail !== undefined) {
                        existing.detail = detail;
                    }

                    if (errMsg !== undefined) {
                        existing.error = errMsg;
                    }
                } else {
                    const entry: AgyToolActivity = {
                        name,
                        state: state || "DONE",
                        ...(detail === undefined ? {} : { detail }),
                        ...(errMsg === undefined ? {} : { error: errMsg }),
                    };

                    toolsByStep.set(stepIndex, entry);
                    parsed.tools.push(entry);
                }

                parsed.activeStep =
                    state === "ACTIVE"
                        ? `${name}${detail === undefined ? "" : ` (${detail})`}`
                        : undefined;
            } else if (stepType === "agent_response") {
                parsed.activeStep = state === "ACTIVE" ? "writing response" : undefined;
            } else if (step.subagent_info !== null && typeof step.subagent_info === "object") {
                const sub = step.subagent_info as {
                    subagents?: { role?: string; type_name?: string }[];
                };
                const first = sub.subagents?.[0];
                const label = first?.role || first?.type_name || "subagent";

                parsed.activeStep = state === "ACTIVE" ? `subagent: ${label}` : undefined;
            }

            continue;
        }

        if (kind === "result" && record.result !== null && typeof record.result === "object") {
            const res = record.result as Record<string, unknown>;

            if (
                typeof res.conversation_id === "string" &&
                CONVERSATION_ID.test(res.conversation_id)
            ) {
                parsed.conversationId = res.conversation_id.toLowerCase();
            }

            if (typeof res.status === "string" && res.status !== "") {
                parsed.status = res.status;
            }

            if (typeof res.response === "string") {
                parsed.response = res.response;
            }

            if (typeof res.error === "string" && res.error !== "") {
                parsed.error = res.error;
            }

            if (typeof res.duration_seconds === "number" && Number.isFinite(res.duration_seconds)) {
                parsed.durationSeconds = res.duration_seconds;
            }

            if (typeof res.num_turns === "number" && Number.isFinite(res.num_turns)) {
                parsed.numTurns = res.num_turns;
            }

            if (typeof res.finished_reason === "string" && res.finished_reason !== "") {
                parsed.finishedReason = res.finished_reason;
            }

            const usage = usageOf(res.usage);

            if (usage !== undefined) {
                parsed.usage = usage;
            }

            parsed.activeStep = undefined;
        }
    }

    return parsed;
}

/** One line of the run's own words outside the fence: no tag, no line break, cut to `max`. */
const plain = (text: string, max: number) => quoted(text, max).slice(1, -1);

/**
 * Format parsed `stream-json` events into a short report for Pi. The run's own words are data: outside the
 * `<antigravity-response>` fence each one is a single quoted line, and the response inside it is defanged.
 */
export function formatAgyParsed(parsed: ParsedAgyStream): string {
    const parts: string[] = [];
    const meta: string[] = [];

    if (parsed.finishedReason !== undefined) {
        parts.push(
            `ENDED EARLY (${plain(parsed.finishedReason, 80)}): the run did not finish its turn, so its work and report can be incomplete.`,
        );
    }

    if (parsed.status !== undefined) {
        meta.push(`status ${plain(parsed.status, 80)}`);
    }

    if (parsed.model !== undefined) {
        meta.push(`model ${plain(parsed.model, 80)}`);
    }

    if (parsed.agent !== undefined) {
        meta.push(`agent ${plain(parsed.agent, 80)}`);
    }

    if (parsed.durationSeconds !== undefined) {
        meta.push(`${parsed.durationSeconds.toFixed(1)}s`);
    }

    if (parsed.numTurns !== undefined) {
        meta.push(`${parsed.numTurns} ${parsed.numTurns === 1 ? "turn" : "turns"}`);
    }

    if (meta.length > 0) {
        parts.push(meta.join(" · "));
    }

    if (parsed.usage !== undefined) {
        parts.push(`Tokens: ${usageLine(parsed.usage)}`);
    }

    if (parsed.activeStep !== undefined) {
        parts.push(`Active step: ${plain(parsed.activeStep, 200)}`);
    }

    if (parsed.tools.length > 0) {
        const shown = parsed.tools
            .slice(-12)
            .map((tool) => {
                const detail = tool.detail === undefined ? "" : `(${quoted(tool.detail, 100)})`;
                const err = tool.error === undefined ? "" : ` [error: ${quoted(tool.error, 300)}]`;

                return `${plain(tool.name, 60)}${detail}${err}`;
            })
            .join(", ");
        const prefix =
            parsed.tools.length > 12
                ? `Tools (${parsed.tools.length}, last 12)`
                : `Tools (${parsed.tools.length})`;

        parts.push(`${prefix}: ${shown}`);
    }

    if (parsed.error !== undefined) {
        parts.push(`Error: ${quoted(parsed.error, 600)}`);
    }

    if (parsed.notices.length > 0) {
        parts.push(`Notices:\n${parsed.notices.map((notice) => quoted(notice, 300)).join("\n")}`);
    }

    const body = (parsed.response ?? parsed.streamedText).trim();

    if (body !== "") {
        parts.push(`<antigravity-response>\n${defang(body)}\n</antigravity-response>`);
    }

    return parts.join("\n");
}

export const thousands = (value: number) => value.toLocaleString("en-US");

function usageLine(usage: StepUsage): string {
    return `${thousands(usage.input)} in, ${thousands(usage.output)} out, ${thousands(usage.thinking)} thinking, ${thousands(usage.cacheRead)} read from cache`;
}

/** When a conversation gets this long, the report suggests a fresh one with a short handoff file. */
export const LONG_CONVERSATION_RUNS = 6;
export const LONG_CONVERSATION_TOKENS = 20_000_000;

/** How much of a run's report its end message shows; the whole report is one `output` away. */
const END_RESPONSE_CHARS = 1_500;

/**
 * The short message Pi gets when a run ends, from the end of its output: how it ended, its tokens, and the start of its
 * report. Undefined when the output holds no result event (then the raw tail is shown).
 */
export function summarizeAgyEnd(tail: string, id: string): string | undefined {
    const parsed = parseAgyStream(tail);

    if (parsed.status === undefined && parsed.response === undefined) {
        return undefined;
    }

    const lines: string[] = [];

    if (parsed.finishedReason !== undefined) {
        lines.push(
            `ENDED EARLY (${parsed.finishedReason}): the run did not finish its turn, so its work and report can be incomplete.`,
        );
    }

    lines.push(
        [
            parsed.status === undefined ? undefined : `status ${parsed.status}`,
            parsed.numTurns === undefined
                ? undefined
                : `${parsed.numTurns} ${parsed.numTurns === 1 ? "turn" : "turns"}`,
            parsed.conversationId === undefined
                ? undefined
                : `conversation ${parsed.conversationId}`,
        ]
            .filter((part) => part !== undefined)
            .join(" · "),
    );

    if (parsed.usage !== undefined) {
        lines.push(`Tokens: ${usageLine(parsed.usage)}`);
    }

    if (parsed.error !== undefined) {
        lines.push(`Error: ${parsed.error}`);
    }

    const response = (parsed.response ?? "").trim();

    if (response !== "") {
        lines.push(
            response.length > END_RESPONSE_CHARS
                ? `${response.slice(0, END_RESPONSE_CHARS)}…`
                : response,
        );
    }

    lines.push(`Read the whole report with the antigravity tool: action output, id ${id}.`);

    return lines.filter((line) => line !== "").join("\n");
}

/**
 * Kinds of secret that `text` seems to hold. Google may review what Antigravity is sent, so a task or a steering
 * message with one is refused before it reaches `agy`.
 */
export function secretKinds(text: string): string[] {
    const patterns: [string, RegExp][] = [
        ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
        ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
        ["a Hugging Face token", /\bhf_[A-Za-z0-9]{30,}\b/],
        ["an API key", /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/],
        ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
        ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
        ["a bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/],
    ];

    return patterns.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
}

/**
 * The owner's auto-compact threshold for `AGY_CLI_AUTO_COMPACT_OVERRIDE`: a token count (`250000`, `250K`, `1.5M`) of
 * at least 100K, or a share of the context window (`40%`) of at least 20%. Empty: agy's default. Too small a value
 * makes agy fail, so it is refused.
 */
export function autoCompactValue(setting: string): string | undefined {
    const value = setting.trim();

    if (value === "") {
        return undefined;
    }

    const percent = /^(\d{1,3})%$/.exec(value);

    if (percent !== null) {
        const share = Number(percent[1]);

        if (share >= 20 && share <= 100) {
            return value;
        }
    }

    const count = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(value);

    if (count !== null) {
        const scale = { "": 1, k: 1_000, m: 1_000_000 }[count[2]!.toLowerCase()] ?? 1;

        if (Number(count[1]) * scale >= 100_000) {
            return value;
        }
    }

    throw new Error(
        `The auto-compact threshold ${value} is not valid: give a token count of at least 100K (such as 250K) or a share of at least 20% (such as 40%). Change it in Menu → Extensions → Antigravity.`,
    );
}

/**
 * The bash command a run is: `agy` in print mode with stream-json output, in `folder`. The task never enters the command
 * text: the shell reads it from `taskFile` into one argument (`"$(cat …)"` is not parsed again), so nothing in it is
 * expanded or run. Every other word is quoted. Flags come first and `-p` last, so a Go flag parser reads them all.
 */
export function agyCommand(options: AgyOptions): string {
    const words = [
        options.binary,
        "--output-format",
        "stream-json",
        // A task is text for the agent: no slash command or skill in it expands.
        "--disable-slash-commands",
        ...(MODES[options.mode] ?? MODES.plan!),
        ...(options.sandbox ? ["--sandbox"] : []),
        ...(options.model === "" ? [] : ["--model", options.model]),
        ...(EFFORTS.includes(options.effort) && !modelHasBakedEffort(options.model)
            ? ["--effort", options.effort]
            : []),
        ...(options.agent !== undefined && options.agent !== "" ? ["--agent", options.agent] : []),
        ...(options.timeLimitMinutes > 0
            ? ["--print-timeout", `${Math.round(options.timeLimitMinutes)}m`]
            : []),
        ...(options.conversation !== undefined && CONVERSATION_ID.test(options.conversation)
            ? ["--conversation", options.conversation]
            : []),
    ];

    const env = Object.entries(options.env ?? {})
        .filter(([name]) => /^[A-Z_][A-Z0-9_]*$/.test(name))
        .map(([name, value]) => `${name}=${value}`);
    const prefix = env.length === 0 ? [] : ["env", ...env];

    return `cd -- ${shellQuote(options.folder)} && exec ${[...prefix, ...words].map(shellQuote).join(" ")} -p "$(cat -- ${shellQuote(options.taskFile)})" < /dev/null`;
}

/** The `agy` to run: the owner's path, or the first `agy` on PATH. A clear error when there is none. */
export async function findAgy(setting: string, path = process.env.PATH ?? ""): Promise<string> {
    const executable = async (file: string) => {
        try {
            await access(file, constants.X_OK);

            return (await stat(file)).isFile();
        } catch {
            return false;
        }
    };

    if (setting !== "") {
        if (!isAbsolute(setting)) {
            throw new Error(
                `The path to agy must be absolute: ${setting}. Change it in Menu → Extensions → Antigravity.`,
            );
        }

        if (!(await executable(setting))) {
            throw new Error(
                `The Antigravity CLI is not at ${setting}, or it cannot run. Change the path in Menu → Extensions → Antigravity.`,
            );
        }

        return setting;
    }

    for (const dir of path.split(delimiter)) {
        if (dir !== "" && isAbsolute(dir) && (await executable(join(dir, "agy")))) {
            return join(dir, "agy");
        }
    }

    throw new Error(
        "The Antigravity CLI (agy) is not on the server's PATH. Install it, or set its path in Menu → Extensions → Antigravity.",
    );
}

/** `folder`, relative to the session's folder, as a real path inside it; an error when it leaves it. */
export async function folderIn(cwd: string, folder: string | undefined): Promise<string> {
    const root = await realpath(cwd);

    if (folder === undefined || folder.trim() === "") {
        return root;
    }

    let real: string;

    try {
        real = await realpath(resolve(root, folder.trim()));
    } catch {
        throw new Error(`There is no folder ${folder} in the session's folder.`);
    }

    const inside = relative(root, real);

    if (inside.startsWith(`..${sep}`) || inside === ".." || isAbsolute(inside)) {
        throw new Error("The folder must be inside the session's folder.");
    }

    if (!(await stat(real)).isDirectory()) {
        throw new Error(`${folder} is not a folder.`);
    }

    return real;
}

/** Sweep old `.md` task files and `.conversation` sidecars under `<dataDir>/antigravity/`. */
export async function pruneOldSidecars(baseDir: string, now: number): Promise<void> {
    const sessions = await readdir(baseDir, { withFileTypes: true }).catch(() => []);

    for (const entry of sessions) {
        if (!entry.isDirectory()) {
            continue;
        }

        const dir = join(baseDir, entry.name);
        const files = await readdir(dir, { withFileTypes: true }).catch(() => []);

        for (const file of files) {
            if (!file.isFile() || !/\.(?:md|conversation|agent|unfinished)$/.test(file.name)) {
                continue;
            }

            const full = join(dir, file.name);
            const info = await stat(full).catch(() => undefined);

            if (info !== undefined && now - info.mtimeMs > PRUNE_AGE_MS) {
                await unlink(full).catch(() => undefined);
            }
        }
    }

    await pruneInbox(join(baseDir, "inbox"), now);
}

/**
 * Old steering messages: queued or delivered ones (and cut-off writes) older than 30 days, and the folders they leave
 * empty. A run lasts hours, so a message that old belongs to no run that is still working.
 */
async function pruneInbox(inbox: string, now: number): Promise<void> {
    const conversations = await readdir(inbox, { withFileTypes: true }).catch(() => []);

    for (const conversation of conversations) {
        if (!conversation.isDirectory()) {
            continue;
        }

        const dir = join(inbox, conversation.name);

        for (const folder of [join(dir, "delivered"), dir]) {
            const files = await readdir(folder, { withFileTypes: true }).catch(() => []);

            for (const file of files) {
                if (!file.isFile() || !/\.(?:json|tmp)$/.test(file.name)) {
                    continue;
                }

                const full = join(folder, file.name);
                const info = await stat(full).catch(() => undefined);

                if (info !== undefined && now - info.mtimeMs > PRUNE_AGE_MS) {
                    await unlink(full).catch(() => undefined);
                }
            }

            // Removes the folder only when nothing is left in it.
            await rmdir(folder).catch(() => undefined);
        }
    }
}

/** How many runs the viewer keeps parsed, and how much of a log one look reads at most (the next look reads on). */
