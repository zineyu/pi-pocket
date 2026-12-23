/**
 * Ordinary session compaction serialization and request shaping.
 *
 * Reuses Pi Durable's built-in `CompactionTask` lifecycle (range selection, checkpointed `{ tail, firstKept }`
 * pinning across retries/restarts, durable backoff sleeps, transactional usage accounting for every attempt,
 * abort handling, `compactionFailure` status, and summary placement) unchanged, substituting only the model
 * input serialization at the `models.completeSimple` boundary correlated via `HarnessOptions.telemetry`'s
 * `"pi.durable.phase"` span (`task.name === "pi.compaction"`, `phase === "summarize"`).
 *
 * Because PiP (`pocket-pip`) and module `beforeCompact` hooks decide in `CompactionTask`'s `select` phase,
 * they automatically take precedence and never enter `summarize`.
 *
 * The serializer:
 * - preserves tool names, ok/error status, and head+tail excerpts (weighted toward the tail on errors);
 * - marks image blocks as `[image]` instead of dropping them silently;
 * - keeps human prose intact by default (no blind 8 KB middle-clipping), shrinking bulky tool outputs,
 *   `<file>` mentions, and fenced data payloads first under budget pressure;
 * - structurally bounds `<file>` mentions and fenced external/agent payloads (`<relay-message>`,
 *   `<linked-session-message>`, `<subagent-report>`, `<webhook-payload>`, `<github-event>`, `<ci-log>`,
 *   `<outside-data>`, `<background-output>`, `<session-output>`, and custom inbox fences) inside their tags
 *   without ever splitting trust wrappers;
 * - structurally bounds oversized tool-call arguments while keeping path/command/action/identifier keys intact;
 * - enforces an overall character budget against the model's context window (retrying once tighter on overflow).
 */
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type {
    Api,
    AssistantMessage,
    Model,
    SimpleStreamOptions,
    TranscriptContext,
} from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import type {
    Conversation,
    ConversationId,
    EntryId,
    Harness,
    TaskId,
} from "@earendil-works/pi-durable";
import type { TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
import type { ConfigStore } from "../kernel/config.ts";
import type { SessionMeta } from "../docs.ts";

export interface SessionCompactionDeps {
    readonly harness: Pick<Harness, "commit" | "getTask" | "snapshot">;
    readonly config: Pick<ConfigStore, "modelAutoCompactAt">;
    readonly settings: SettingsManager;
    readonly pip: { ownerOf(id: ConversationId): string | undefined };
    readonly transcriptRecall: {
        compactionCitationsEnabled(): boolean;
        verifyCompactionSources(
            id: ConversationId,
            refs: readonly number[],
            options: { at?: EntryId; signal?: AbortSignal },
        ): Promise<VerifiedCompactionSources>;
    };
    conversation(id: ConversationId): Promise<Conversation>;
    parentOf(id: ConversationId): ConversationId | undefined;
    rootOf(id: ConversationId): ConversationId;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    now(): number;
}
import {
    extractInlineSourceRefs,
    formatHistoryFooter,
    upsertCompactionAnchor,
    validateAndNormalizeSummary,
    type VerifiedCompactionSources,
    type VerifiedSourceInfo,
} from "./compaction-evidence.ts";
import { normalCompactionReserve } from "./compaction.ts";
import { CompactionAnchorsDoc, type CompactionEpochAnchor } from "./compaction-evidence.ts";
import {
    boundFencedData,
    boundFileMentions,
    clipMiddle,
    combineUsage,
    DEFAULT_MAX_SOURCE_CHARS,
    defangSummaryTags,
    formatToolArguments,
    MAX_SOURCE_CHARS_CAP,
    MIN_SOURCE_CHARS,
    orderToolResults,
    serializeBlocks,
    serializeSessionConversation,
    serializeSessionEntriesWithSources,
    SESSION_SUMMARIZATION_SYSTEM_PROMPT,
    sessionSummaryPrompt,
    withoutCitations,
} from "./session-compact-serialize.ts";

export {
    boundFencedData,
    boundFileMentions,
    clipMiddle,
    formatToolArguments,
    serializeSessionConversation,
    serializeSessionEntriesWithSources,
    SESSION_SUMMARIZATION_SYSTEM_PROMPT,
    sessionSummaryPrompt,
};

const background = BACKGROUND_CONTEXT;

/** How Pi Durable wraps an earlier compaction summary. */

type CompleteSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => Promise<AssistantMessage>;

type CompactionPhaseSpan = { readonly taskId: number; readonly attempt: number };

type CompactionSummarizeCheckpoint = {
    readonly phase?: unknown;
    readonly tail?: EntryId;
    readonly firstKept?: EntryId;
    readonly maxTokens?: number;
};

const NOOP_SPAN: TelemetrySpan = {
    startSpan: async (_options, callback) => callback(NOOP_SPAN),
    addLink: () => {},
    addEvent: () => {},
    setAttributes: () => {},
    setStatus: () => {},
};

export class SessionCompaction {
    readonly #app: SessionCompactionDeps;
    readonly #spans = new WeakMap<object, CompactionPhaseSpan>();

    /**
     * Lightweight `TelemetryContext` passed to `Harness.open` so `CompactionTask`'s `"summarize"` phase
     * span is structurally identified at `models.completeSimple` without prompt-string matching.
     */
    readonly telemetry: TelemetryContext;

    constructor(app: SessionCompactionDeps) {
        this.#app = app;
        this.telemetry = {
            startSpan: async (options, callback) => {
                if (
                    options.name === "pi.durable.phase" &&
                    options.attributes?.["task.name"] === "pi.compaction" &&
                    options.attributes?.phase === "summarize" &&
                    options.attributes?.kind === "run" &&
                    typeof options.attributes?.["task.id"] === "number"
                ) {
                    const span: TelemetrySpan = {
                        startSpan: async (_childOptions, childCallback) => childCallback(NOOP_SPAN),
                        addLink: () => {},
                        addEvent: () => {},
                        setAttributes: () => {},
                        setStatus: () => {},
                    };

                    this.#spans.set(span, {
                        taskId: options.attributes["task.id"],
                        attempt:
                            typeof options.attributes.attempt === "number"
                                ? options.attributes.attempt
                                : 1,
                    });

                    return callback(span);
                }

                return callback(NOOP_SPAN);
            },
        };
    }

    /**
     * Wrap `models.completeSimple` in place so Pi Durable's built-in `CompactionTask.summarize` receives
     * our bounded, human-preserving, tail-preserving serialization for ordinary sessions while keeping
     * Durable's retry, sleep, range pinning, abort, status, and transactional usage accounting unchanged.
     */
    install(models: { completeSimple: CompleteSimple }): void {
        const underlying = models.completeSimple.bind(models);

        models.completeSimple = async (model, requestContext, options) => {
            const span = options?.telemetry;
            const info =
                span !== undefined && typeof span === "object" && span !== null
                    ? this.#spans.get(span)
                    : undefined;

            if (info === undefined) {
                return underlying(model, requestContext, options);
            }

            return this.#completeCompaction(info, model, requestContext, options, underlying);
        };
    }

    async #completeCompaction(
        info: CompactionPhaseSpan,
        model: Model<Api>,
        requestContext: TranscriptContext,
        options: SimpleStreamOptions | undefined,
        underlying: CompleteSimple,
    ): Promise<AssistantMessage> {
        const signal = options?.signal;
        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const task = await this.#app.harness.getTask(info.taskId as unknown as TaskId, callContext);

        if (
            task === undefined ||
            task.kind !== "pi.compaction" ||
            task.state.status !== "running" ||
            this.#app.pip.ownerOf(task.conversationId) !== undefined
        ) {
            return underlying(model, requestContext, options);
        }

        const checkpoint = task.state.checkpoint as CompactionSummarizeCheckpoint | undefined;

        if (
            checkpoint?.phase !== "summarize" ||
            checkpoint.tail === undefined ||
            checkpoint.firstKept === undefined
        ) {
            return underlying(model, requestContext, options);
        }

        // Read the exact pinned context range from Durable's checkpoint so retries/restarts never drift.
        const conversation = await this.#app.conversation(task.conversationId);
        const view = await conversation.context(callContext, { at: checkpoint.tail });
        const cut = view.entries.findIndex((entry) => entry.id === checkpoint.firstKept);

        if (cut < 0) {
            return underlying(model, requestContext, options);
        }

        const compactedEntries = view.entries.slice(0, cut);
        const compactedContributions = view.contributions.slice(0, cut);
        const instructions =
            typeof (task.input as { instructions?: unknown } | undefined)?.instructions === "string"
                ? (task.input as { instructions: string }).instructions
                : undefined;
        const maxTokens =
            typeof options?.maxTokens === "number"
                ? options.maxTokens
                : typeof checkpoint.maxTokens === "number"
                  ? checkpoint.maxTokens
                  : 8_192;
        let effectiveMaxTokens = maxTokens;
        let effectiveOptions = options;

        if (Object.hasOwn(this.#app.config.modelAutoCompactAt, `${model.provider}/${model.id}`)) {
            const normal = Math.floor(0.8 * normalCompactionReserve(this.#app.settings, model));
            const cap = model.maxTokens > 0 ? Math.min(normal, model.maxTokens) : normal;

            if (cap < effectiveMaxTokens) {
                effectiveMaxTokens = cap;
                effectiveOptions = { ...options, maxTokens: cap };
            }
        }

        const windowChars =
            model.contextWindow > 0
                ? Math.max(
                      MIN_SOURCE_CHARS,
                      Math.floor((model.contextWindow - effectiveMaxTokens - 4_096) * 2.5),
                  )
                : DEFAULT_MAX_SOURCE_CHARS;
        const budget = Math.min(MAX_SOURCE_CHARS_CAP, windowChars);
        const timestamp = requestContext.messages[0]?.timestamp ?? this.#app.now();
        const transcriptRecall = this.#app.transcriptRecall;
        const contextOf = (prompt: string): TranscriptContext => ({
            ...requestContext,
            messages: [
                { role: "system", content: SESSION_SUMMARIZATION_SYSTEM_PROMPT, timestamp },
                { role: "user", content: [{ type: "text", text: prompt }], timestamp },
            ],
        });

        const summarize = async (promptAt: (maxChars: number) => string) => {
            const message = await underlying(model, contextOf(promptAt(budget)), effectiveOptions);
            const tighter = Math.max(MIN_SOURCE_CHARS, Math.floor(budget / 2));

            // If even the bounded source overflowed the provider's window, tighten once and carry any usage forward.
            if (
                signal?.aborted ||
                message.stopReason !== "error" ||
                !isContextOverflow(message, model.contextWindow) ||
                tighter >= budget
            ) {
                return message;
            }

            const retry = await underlying(model, contextOf(promptAt(tighter)), effectiveOptions);

            return message.usage.totalTokens > 0 || message.usage.cost.total > 0
                ? { ...retry, usage: combineUsage(message.usage, retry.usage) }
                : retry;
        };

        if (
            !transcriptRecall.compactionCitationsEnabled() ||
            this.#app.parentOf(task.conversationId) !== undefined ||
            this.#app.sessionMeta(this.#app.rootOf(task.conversationId)) === undefined
        ) {
            const sourceMessages = orderToolResults(
                compactedContributions.flat().map((message) => ({ message })),
            ).map((item) => item.message);

            const message = await summarize((maxChars) =>
                sessionSummaryPrompt(sourceMessages, instructions, maxChars),
            );

            return defangSummaryTags(withoutCitations(message));
        }

        // Gather candidate source IDs carried from anchored prior compaction summaries being folded.
        // Only IDs recorded in the matching `CompactionAnchorsDoc` epoch AND still present in the summary's
        // effective text may carry forward: legacy uncited summaries, pruned refs, or plain `[e#id]` prose
        // syntax can never resurrect an unanchored or omitted source.
        const storedAnchors =
            (
                await this.#app.harness.snapshot(
                    CompactionAnchorsDoc,
                    task.conversationId,
                    callContext,
                )
            )?.epochs ?? [];
        const candidateSet = new Set<number>();

        for (let i = 0; i < compactedEntries.length; i++) {
            const entry = compactedEntries[i]!;

            if (entry.kind !== "pi.compaction") {
                continue;
            }

            const entryId = Number(entry.id);
            const firstKept = Number(entry.head ?? 0);
            let matchingAnchor: CompactionEpochAnchor | undefined;

            for (let a = storedAnchors.length - 1; a >= 0; a--) {
                const candidate = storedAnchors[a]!;

                if (candidate.firstKept === firstKept && candidate.tail < entryId) {
                    matchingAnchor = candidate;
                    break;
                }
            }

            if (matchingAnchor === undefined) {
                continue;
            }

            const anchoredIds = new Set<number>();

            for (const point of matchingAnchor.points) {
                for (const sourceId of point.sources) {
                    anchoredIds.add(sourceId);
                }
            }

            if (anchoredIds.size === 0) {
                continue;
            }

            for (const msg of compactedContributions[i] ?? []) {
                const text = serializeBlocks(msg.content, (block) => block);

                for (const refId of extractInlineSourceRefs(text)) {
                    if (anchoredIds.has(refId)) {
                        candidateSet.add(refId);
                    }
                }
            }
        }

        let verified: VerifiedCompactionSources = {
            valid: new Map(),
            latestResetId: 0,
            epochs: [],
        };

        try {
            verified = await transcriptRecall.verifyCompactionSources(
                task.conversationId,
                [...candidateSet],
                { at: checkpoint.tail, signal },
            );
        } catch {
            signal?.throwIfAborted();
            // Fall back to validating only directly submitted entries so compaction never fails.
        }

        let active!: ReturnType<typeof serializeSessionEntriesWithSources>;
        const message = await summarize((maxChars) => {
            active = serializeSessionEntriesWithSources(compactedEntries, compactedContributions, {
                maxTotalChars: maxChars,
                priorValidSources: verified.valid,
            });

            return sessionSummaryPrompt(active.serialized, instructions, undefined, true);
        });

        const rawText = message.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("\n")
            .trim();

        if (
            message.stopReason !== "stop" ||
            message.content.some((block) => block.type === "toolCall") ||
            rawText.length === 0
        ) {
            return defangSummaryTags(message);
        }

        const withSummary = (text: string): AssistantMessage =>
            defangSummaryTags({
                ...message,
                content: [
                    ...message.content.filter((block) => block.type !== "text"),
                    { type: "text", text },
                ],
            });
        const uncited = () => withSummary(validateAndNormalizeSummary(rawText, new Map()).summary);
        const citationsActive = () =>
            transcriptRecall.compactionCitationsEnabled() &&
            this.#app.parentOf(task.conversationId) === undefined &&
            this.#app.sessionMeta(this.#app.rootOf(task.conversationId)) !== undefined;

        if (!citationsActive()) {
            return uncited();
        }

        // Only sources sent to the summarizer and still visible after the model call can be cited.
        const sentIds = new Set<number>([...active.submitted.keys(), ...active.carriedSent]);
        let postVerified: VerifiedCompactionSources = {
            valid: new Map(),
            latestResetId: verified.latestResetId,
            epochs: verified.epochs,
        };

        try {
            postVerified = await transcriptRecall.verifyCompactionSources(
                task.conversationId,
                [...sentIds],
                { signal },
            );
        } catch {
            signal?.throwIfAborted();
        }

        if (!citationsActive()) {
            return uncited();
        }

        const allowed = new Map<number, VerifiedSourceInfo>();

        if (postVerified.incomplete !== true) {
            for (const id of sentIds) {
                const liveInfo = postVerified.valid.get(id);

                if (liveInfo === undefined) {
                    continue;
                }

                const submittedInfo = active.submitted.get(id);
                const clipped = liveInfo.clipped || Boolean(submittedInfo?.clipped);
                const clipReason = liveInfo.clipReason ?? submittedInfo?.clipReason;

                allowed.set(id, {
                    entryId: liveInfo.entryId,
                    role: liveInfo.role,
                    clipped,
                    ...(clipReason === undefined ? {} : { clipReason }),
                });
            }
        } else {
            // Incomplete controls: drop carried refs; keep submitted entries after the latest reset.
            for (const [id, submittedInfo] of active.submitted) {
                if (id > postVerified.latestResetId) {
                    allowed.set(id, submittedInfo);
                }
            }
        }

        const normalized = validateAndNormalizeSummary(rawText, allowed);
        const footer = formatHistoryFooter({
            epochs: postVerified.epochs,
            currentSpanMin: active.spanMin,
            currentSpanMax: active.spanMax,
            citedCount: normalized.validRefCount,
            clippedCount: normalized.clippedRefCount,
        });
        const finalSummary = `${normalized.summary}${footer}`;

        const anchor: CompactionEpochAnchor = {
            taskId: info.taskId,
            firstKept: checkpoint.firstKept as unknown as number,
            tail: checkpoint.tail as unknown as number,
            ...(active.spanMin === undefined ? {} : { spanMin: active.spanMin }),
            ...(active.spanMax === undefined ? {} : { spanMax: active.spanMax }),
            sourceCount: active.sourceCount,
            points: normalized.points,
            at: this.#app.now(),
        };

        signal?.throwIfAborted();

        let persistedAnchors = false;
        let disabledDuringCommit = false;

        try {
            await this.#app.harness.commit(async (tx) => {
                const citationsActiveNow = () =>
                    transcriptRecall.compactionCitationsEnabled() &&
                    this.#app.pip.ownerOf(task.conversationId) === undefined &&
                    this.#app.parentOf(task.conversationId) === undefined &&
                    this.#app.sessionMeta(this.#app.rootOf(task.conversationId)) !== undefined;

                if (!citationsActiveNow()) {
                    disabledDuringCommit = true;

                    return;
                }

                const doc = await tx.doc(CompactionAnchorsDoc, task.conversationId);

                if (!citationsActiveNow()) {
                    disabledDuringCommit = true;

                    throw new Error("compaction metadata aborted: disabled");
                }

                doc.epochs = upsertCompactionAnchor(doc.epochs, anchor, postVerified.latestResetId);
                persistedAnchors = true;
            }, callContext);
        } catch {
            persistedAnchors = false;
            signal?.throwIfAborted();
        }

        return disabledDuringCommit ||
            (!persistedAnchors && !transcriptRecall.compactionCitationsEnabled())
            ? uncited()
            : withSummary(finalSummary);
    }
}
