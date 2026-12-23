import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type {
    AgentState,
    ContextEdit,
    Conversation,
    ConversationId,
    Cursor,
    EntryId,
    EntryRecord,
    Harness,
    Storage,
} from "@earendil-works/pi-durable";
import type { Attribution } from "./attribution.ts";
import type { ConfigStore, User } from "../kernel/config.ts";
import type { SessionMeta } from "../docs.ts";
import type { HiddenValues } from "./hidden.ts";
import type { CoreSecrets } from "./core-secrets.ts";

export interface TranscriptRecallDeps {
    readonly attribution: Pick<Attribution, "requesterOf">;
    readonly config: Pick<ConfigStore, "extensionChoice" | "extensionSettings">;
    readonly harness: Pick<Harness, "conversation">;
    readonly hidden: Pick<HiddenValues, "replace">;
    readonly loader: { extensionNames(): readonly string[] } | undefined;
    readonly pip: { ownerOf(id: ConversationId): string | undefined };
    readonly secrets: Pick<CoreSecrets, "sync">;
    agentState(id: ConversationId): Promise<AgentState | undefined>;
    conversation(id: ConversationId): Promise<Conversation>;
    durableStorage(): Storage | undefined;
    parentOf(id: ConversationId): ConversationId | undefined;
    rootOf(id: ConversationId): ConversationId;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    activeOwner(id: ConversationId, personId: string | undefined): User | undefined;
}
import { isCitableEntry, type VerifiedCompactionSources } from "./compaction-evidence.ts";
import type { RecallEditRef, RecallIndexState } from "./transcript-recall-core.ts";
import { defang } from "../infra/fence.ts";
import {
    applyEntryToIndex,
    budgetReached,
    buildLimitExceededReadResult,
    buildLimitExceededSearchResult,
    buildSnippet,
    captureSnapshotTail,
    clampedArg,
    cloneIndexState,
    type ControlIndexResult,
    effectiveEditMapAt,
    emptyIndexState,
    entryIdArg,
    EVIDENCE_OVERHEAD,
    fitDefanged,
    formatReadHeader,
    formatSearchHitLine,
    type HeadMarkerScanResult,
    inferOverflowReason,
    innerCharsFor,
    isWithheld,
    jsonArgs,
    lookupReplacementEdit,
    MAX_BUDGET_KEYS,
    MAX_INDEX_CACHE_CONVERSATIONS,
    MAX_NEIGHBOR_SEEK_ENTRIES,
    MIN_RESPONSE_BUDGET,
    normalizeRecallEntry,
    type NormalizedEntry,
    originalIndex,
    PROVIDER_WITHHELD_MESSAGE,
    rawEntryChars,
    RECALL_DEFAULT_READ_CHARS,
    RECALL_DEFAULT_SEARCH_LIMIT,
    RECALL_MAX_CALLS_PER_TURN,
    RECALL_MAX_CHARS_PER_TURN,
    RECALL_MAX_KEYWORDS,
    RECALL_MAX_QUERY_CHARS,
    RECALL_MAX_READ_CHARS,
    RECALL_MAX_SCAN_CHARS,
    RECALL_MAX_SCAN_ENTRIES,
    RECALL_MAX_SEARCH_LIMIT,
    RECALL_MAX_SEARCH_RESPONSE_CHARS,
    RECALL_MAX_SNIPPET_CHARS,
    RECALL_MAX_WINDOW,
    RECALL_MIN_PAGE_CHARS,
    RECALL_READ_LEAD_CHARS,
    RECALL_SCAN_PAGE_SIZE,
    type RecallCallMeta,
    type RecallSearchMode,
    type RecallSearchRole,
    resolveEntryProvider,
    scanHeadMarkers,
    TRANSCRIPT_RECALL_EXTENSION,
    TRANSCRIPT_RECALL_FILE,
    TRANSCRIPT_RECALL_MODULE,
    type TranscriptReadRequest,
    type TranscriptReadResult,
    type TranscriptSearchHit,
    type TranscriptSearchRequest,
    type TranscriptSearchResult,
    type TurnBudget,
    type VerifyCompactionSourcesOptions,
    verifyCompactionSourcesImpl,
    wrapEvidence,
    yieldToEventLoop,
} from "./transcript-recall-core.ts";

export {
    RECALL_DEFAULT_READ_CHARS,
    RECALL_DEFAULT_SEARCH_LIMIT,
    RECALL_MAX_CALLS_PER_TURN,
    RECALL_MAX_QUERY_CHARS,
    RECALL_MAX_READ_CHARS,
    RECALL_MAX_SCAN_ENTRIES,
    RECALL_MAX_SEARCH_LIMIT,
    RECALL_MAX_WINDOW,
    TRANSCRIPT_RECALL_EXTENSION,
    TRANSCRIPT_RECALL_FILE,
    TRANSCRIPT_RECALL_MODULE,
};

const background = BACKGROUND_CONTEXT;

type ControlCache = {
    state: RecallIndexState;
    editEntryCache: Map<number, EntryRecord | null>;
};

export class TranscriptRecall {
    readonly #app: TranscriptRecallDeps;
    readonly #budgets = new Map<string, TurnBudget>();
    readonly #controls = new Map<ConversationId, ControlCache>();
    readonly #building = new Map<ConversationId, Promise<void>>();
    #epoch = 0;

    constructor(app: TranscriptRecallDeps) {
        this.#app = app;
    }

    enabled(): boolean {
        return (
            this.#app.config.extensionChoice(TRANSCRIPT_RECALL_FILE) !== false &&
            this.#app.loader?.extensionNames().includes(TRANSCRIPT_RECALL_EXTENSION) === true
        );
    }

    onDisabled(): void {
        this.#epoch++;
        this.#controls.clear();
        this.#building.clear();
    }

    #isEligibleConversation(id: ConversationId): boolean {
        return (
            this.#app.pip.ownerOf(id) === undefined &&
            this.#app.parentOf(id) === undefined &&
            this.#app.sessionMeta(id) !== undefined
        );
    }

    #setting(name: string): string | number | boolean | undefined {
        const byModule = this.#app.config.extensionSettings(TRANSCRIPT_RECALL_MODULE);

        if (Object.hasOwn(byModule, name)) {
            return byModule[name];
        }

        const byFile = this.#app.config.extensionSettings(TRANSCRIPT_RECALL_FILE);

        return Object.hasOwn(byFile, name) ? byFile[name] : undefined;
    }

    compactionCitationsEnabled(): boolean {
        return this.enabled() && this.#setting("compactionCitations") !== false;
    }

    crossProviderEnabled(): boolean {
        return this.enabled() && this.#setting("crossProviderRecall") !== false;
    }

    #storage(): Storage {
        const storage = this.#app.durableStorage();

        if (storage === undefined) {
            throw new Error("Total Recall storage is unavailable.");
        }

        return storage;
    }

    #remember(id: ConversationId, cache: ControlCache): void {
        this.#controls.delete(id);
        this.#controls.set(id, cache);

        if (this.#controls.size > MAX_INDEX_CACHE_CONVERSATIONS) {
            for (const oldestId of this.#controls.keys()) {
                if (!this.#building.has(oldestId) && oldestId !== id) {
                    this.#controls.delete(oldestId);
                    break;
                }
            }
        }
    }

    async #lookupVisibleEntry(
        id: ConversationId,
        entryId: number,
        callContext: typeof background,
    ): Promise<EntryRecord | undefined> {
        const stored = await this.#storage().entry(id, entryId as unknown as EntryId, callContext);

        return stored?.entry;
    }

    async #effective(
        id: ConversationId,
        entry: EntryRecord,
        editMap: ReadonlyMap<number, RecallEditRef>,
        editEntryCache: Map<number, EntryRecord | null>,
        callContext: typeof background,
    ): Promise<{ edit: ContextEdit | undefined; messages: readonly Message[] }> {
        const ref = editMap.get(Number(entry.id));
        const edit =
            ref === undefined
                ? undefined
                : await lookupReplacementEdit(
                      this.#storage(),
                      id,
                      ref,
                      editEntryCache,
                      callContext,
                  );

        return {
            edit,
            messages:
                edit?.action === "omit"
                    ? []
                    : edit?.action === "replace"
                      ? edit.messages
                      : (entry.model ?? []),
        };
    }

    async #ensureControlIndex(
        id: ConversationId,
        conversation: Conversation,
        snapshotTail: number,
        headInfo: HeadMarkerScanResult,
        callContext: typeof background,
    ): Promise<ControlIndexResult> {
        for (;;) {
            const epoch = this.#epoch;
            const active = () =>
                this.enabled() && this.#epoch === epoch && this.#isEligibleConversation(id);
            const unavailable: ControlIndexResult = {
                complete: false,
                state: emptyIndexState(),
                effectiveResetId: headInfo.latestResetId,
            };

            while (this.#building.has(id)) {
                await this.#building.get(id);
            }

            if (!active()) {
                if (this.enabled() && this.#isEligibleConversation(id)) {
                    continue;
                }

                return unavailable;
            }

            let cache = this.#controls.get(id);

            if (cache === undefined) {
                cache = { state: emptyIndexState(), editEntryCache: new Map() };
                this.#remember(id, cache);
            }

            if (
                cache.state.watermark < snapshotTail ||
                headInfo.latestResetId > cache.state.latestResetId
            ) {
                const current = cache;
                const work = (async () => {
                    if (headInfo.latestResetId > current.state.latestResetId) {
                        current.state = {
                            ...emptyIndexState(),
                            watermark: headInfo.latestResetId,
                            latestResetId: headInfo.latestResetId,
                        };
                    }

                    await this.#scanIntoState(
                        conversation,
                        current.state,
                        snapshotTail,
                        callContext,
                        active,
                    );
                })();

                this.#building.set(id, work);

                try {
                    await work;
                } finally {
                    if (this.#building.get(id) === work) {
                        this.#building.delete(id);
                    }
                }

                if (!active()) {
                    if (this.enabled() && this.#isEligibleConversation(id)) {
                        continue;
                    }

                    return unavailable;
                }
            }

            const state = cache.state;
            const effectiveResetId = Math.max(headInfo.latestResetId, state.latestResetId);

            if (!headInfo.complete || state.overflowed === true) {
                return {
                    complete: false,
                    limitExceeded: true,
                    limitReason: headInfo.complete ? inferOverflowReason(state) : "head_markers",
                    state: cloneIndexState(state),
                    effectiveResetId,
                };
            }

            return {
                complete: true,
                state: cloneIndexState(state),
                effectiveResetId,
            };
        }
    }

    async #scanIntoState(
        conversation: Conversation,
        state: RecallIndexState,
        snapshotTail: number,
        callContext: typeof background,
        active: () => boolean,
    ): Promise<void> {
        const startId = state.watermark + 1;
        let cursor: Cursor | undefined;

        if (startId > snapshotTail) {
            return;
        }

        do {
            callContext.abortSignal?.throwIfAborted();

            const page = await conversation.entries(
                {
                    minEntryId: startId as unknown as EntryId,
                    maxEntryId: snapshotTail as unknown as EntryId,
                    order: "ascending",
                },
                RECALL_SCAN_PAGE_SIZE,
                cursor,
                callContext,
            );

            if (!active()) {
                return;
            }

            for (const entry of page.items) {
                applyEntryToIndex(state, entry);
            }

            cursor = page.next;

            if (cursor !== undefined) {
                await yieldToEventLoop();
            }
        } while (cursor !== undefined);

        state.watermark = Math.max(state.watermark, snapshotTail);
    }

    #assertAuthorized(id: ConversationId, signal?: AbortSignal): void {
        signal?.throwIfAborted();

        if (!this.enabled()) {
            throw new Error("Total Recall is turned off.");
        }

        if (this.#app.pip.ownerOf(id) !== undefined) {
            throw new Error("Total Recall is not available in PiP.");
        }

        if (this.#app.parentOf(id) !== undefined) {
            throw new Error("Total Recall is only available in ordinary parent sessions.");
        }

        const by = this.#app.attribution.requesterOf(id);

        if (
            this.#app.sessionMeta(this.#app.rootOf(id)) === undefined ||
            by === undefined ||
            this.#app.activeOwner(id, by) === undefined
        ) {
            throw new Error("Total Recall requires an authorized steering user in this session.");
        }
    }

    #budgetFor(id: ConversationId, turnKey: string | undefined): TurnBudget {
        const key = `${String(id)}:${turnKey ?? "default"}`;
        const existing = this.#budgets.get(key);

        if (existing !== undefined) {
            this.#budgets.delete(key);
            this.#budgets.set(key, existing);

            return existing;
        }

        if (this.#budgets.size >= MAX_BUDGET_KEYS) {
            const oldest = this.#budgets.keys().next().value;

            if (oldest !== undefined) {
                this.#budgets.delete(oldest);
            }
        }

        const created: TurnBudget = { calls: 0, chars: 0 };

        this.#budgets.set(key, created);

        return created;
    }

    #reserveCall(id: ConversationId, turnKey: string | undefined): TurnBudget {
        const budget = this.#budgetFor(id, turnKey);

        if (budget.calls >= RECALL_MAX_CALLS_PER_TURN) {
            throw new Error(
                `Per-turn Total Recall call limit (${String(RECALL_MAX_CALLS_PER_TURN)}) reached. Continue with what you already recalled or verify live state directly.`,
            );
        }

        if (RECALL_MAX_CHARS_PER_TURN - budget.chars < MIN_RESPONSE_BUDGET) {
            throw budgetReached();
        }

        budget.calls += 1;

        return budget;
    }

    async search(
        id: ConversationId,
        request: TranscriptSearchRequest,
        meta?: RecallCallMeta,
    ): Promise<TranscriptSearchResult> {
        const signal = meta?.signal;

        this.#assertAuthorized(id, signal);

        if (typeof request?.query !== "string") {
            throw new Error("query must be a non-empty string.");
        }

        const query = request.query.trim();

        if (query.length === 0) {
            throw new Error("query must not be empty.");
        }

        if (query.length > RECALL_MAX_QUERY_CHARS) {
            throw new Error(`query must be at most ${String(RECALL_MAX_QUERY_CHARS)} characters.`);
        }

        const mode: RecallSearchMode = request.mode ?? "keywords";

        if (mode !== "keywords" && mode !== "substring") {
            throw new Error('mode must be "keywords" or "substring".');
        }

        const role: RecallSearchRole = request.role ?? "all";

        if (role !== "all" && role !== "user" && role !== "assistant" && role !== "toolResult") {
            throw new Error('role must be "all", "user", "assistant", or "toolResult".');
        }

        const beforeEntryId = entryIdArg(request.beforeEntryId, "beforeEntryId", 1);
        const afterEntryId = entryIdArg(request.afterEntryId, "afterEntryId", 0);
        const requestedSnapshot = entryIdArg(request.snapshotEntryId, "snapshotEntryId", 1);
        const limit = clampedArg(
            request.limit,
            "limit",
            RECALL_DEFAULT_SEARCH_LIMIT,
            1,
            RECALL_MAX_SEARCH_LIMIT,
        );

        const needle = query.toLowerCase();
        const keywords =
            mode === "keywords"
                ? [...new Set(needle.split(/\s+/).filter(Boolean))].slice(0, RECALL_MAX_KEYWORDS)
                : [];

        const budget = this.#reserveCall(id, meta?.turnKey);

        this.#app.secrets.sync();

        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const conversation = await this.#app.conversation(id);
        const liveTail = await captureSnapshotTail(conversation, undefined, callContext);

        if (liveTail === 0) {
            this.#assertAuthorized(id, signal);
            const inner = `Search query=${JSON.stringify(query)} | mode=${mode} | role=${role} | shown=0/0\n\nNo matching entries found.`;
            const text = wrapEvidence(inner);

            budget.chars += text.length;

            return {
                text,
                details: {
                    kind: "transcript_search",
                    query,
                    mode,
                    role,
                    totalHits: 0,
                    hits: [],
                },
            };
        }

        // An older snapshot only bounds the page; the controls come from the live tail.
        const pageCeiling =
            requestedSnapshot === undefined ? liveTail : Math.min(requestedSnapshot, liveTail);
        const controlTail = liveTail;
        const headInfo = await scanHeadMarkers(this.#storage(), id, controlTail, callContext);
        const indexResult = await this.#ensureControlIndex(
            id,
            conversation,
            controlTail,
            headInfo,
            callContext,
        );

        if (!indexResult.complete) {
            this.#assertAuthorized(id, signal);

            return buildLimitExceededSearchResult(budget, {
                query,
                mode,
                role,
                pageCeiling,
                indexResult,
            });
        }

        const editMap = effectiveEditMapAt(indexResult.state.edits, controlTail);
        const editEntryCache = this.#controls.get(id)?.editEntryCache ?? new Map();
        const minId = Math.max(
            indexResult.effectiveResetId + 1,
            afterEntryId === undefined ? 1 : afterEntryId + 1,
        );
        const maxId =
            beforeEntryId === undefined ? pageCeiling : Math.min(pageCeiling, beforeEntryId - 1);

        const initialProvider = (await this.#app.agentState(id))?.model?.provider;
        const scannedCandidates: NormalizedEntry[] = [];
        let scannedEntries = 0;
        let scannedChars = 0;
        let truncatedByScan = false;
        let lastScannedEntryId: number | undefined;

        if (maxId >= minId) {
            let cursor: Cursor | undefined;
            let stop = false;

            do {
                signal?.throwIfAborted();

                const page = await conversation.entries(
                    {
                        minEntryId: minId as unknown as EntryId,
                        maxEntryId: maxId as unknown as EntryId,
                        order: "descending",
                    },
                    RECALL_SCAN_PAGE_SIZE,
                    cursor,
                    callContext,
                );

                for (const entry of page.items) {
                    const entryId = Number(entry.id);

                    if (entry.kind === "pi.reset") {
                        stop = true;
                        break;
                    }

                    const { edit, messages: effectiveMessages } = await this.#effective(
                        id,
                        entry,
                        editMap,
                        editEntryCache,
                        callContext,
                    );
                    const entryChars = rawEntryChars(effectiveMessages);

                    if (
                        scannedEntries >= RECALL_MAX_SCAN_ENTRIES ||
                        (scannedEntries > 0 && scannedChars + entryChars > RECALL_MAX_SCAN_CHARS)
                    ) {
                        truncatedByScan = true;
                        stop = true;
                        break;
                    }

                    scannedEntries++;
                    scannedChars += entryChars;
                    lastScannedEntryId = entryId;

                    const normalized = normalizeRecallEntry(
                        entry,
                        edit,
                        resolveEntryProvider(
                            entry,
                            effectiveMessages,
                            indexResult.state.providers,
                            editMap,
                            controlTail,
                            initialProvider,
                        ),
                        (value: string) => this.#app.hidden.replace(value, id),
                    );

                    if (normalized !== undefined) {
                        scannedCandidates.push(normalized);
                    }
                }

                cursor = stop ? undefined : page.next;

                if (cursor !== undefined) {
                    await yieldToEventLoop();
                }
            } while (cursor !== undefined);
        }

        // Settings, permissions, and secrets can change while the scan awaits I/O.
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const crossProvider = this.crossProviderEnabled();

        const lowerMatch = (lower: string): number => {
            if (mode === "substring") {
                return lower.indexOf(needle);
            }

            let earliest = -1;

            for (const term of keywords) {
                const pos = lower.indexOf(term);

                if (pos === -1) {
                    return -1;
                }

                if (earliest === -1 || pos < earliest) {
                    earliest = pos;
                }
            }

            return earliest;
        };

        const matchText = (text: string): number => {
            const lower = text.toLowerCase();

            return originalIndex(text, lower, lowerMatch(lower));
        };

        let sawProviderWithheld = false;
        let totalHits = 0;
        // Newest first, so `beforeEntryId` paging reaches every eligible hit exactly once.
        const selected: TranscriptSearchHit[] = [];

        for (const normalized of scannedCandidates) {
            if (isWithheld(normalized, currentProvider, crossProvider)) {
                sawProviderWithheld = true;
                continue;
            }

            if (role !== "all" && normalized.role !== role) {
                continue;
            }

            // Re-apply latest hidden values in case a secret was registered while awaiting I/O.
            const freshText = this.#app.hidden.replace(normalized.text, id);
            const matchPos = matchText(freshText);

            if (matchPos === -1) {
                continue;
            }

            totalHits++;

            if (selected.length < limit) {
                selected.push({
                    entryId: normalized.entryId,
                    role: normalized.role,
                    ...(normalized.toolName === undefined
                        ? {}
                        : { toolName: this.#app.hidden.replace(normalized.toolName, id) }),
                    ...(normalized.authorAtTime === undefined
                        ? {}
                        : { authorAtTime: this.#app.hidden.replace(normalized.authorAtTime, id) }),
                    ...(normalized.at === undefined ? {} : { at: normalized.at }),
                    snippet: buildSnippet(freshText, matchPos, RECALL_MAX_SNIPPET_CHARS),
                    ...(matchPos > RECALL_READ_LEAD_CHARS
                        ? { offset: matchPos - RECALL_READ_LEAD_CHARS }
                        : {}),
                    ...(normalized.clipped ? { clipped: true } : {}),
                    ...(normalized.clipReason === undefined
                        ? {}
                        : { clipReason: normalized.clipReason }),
                });
            }
        }

        const maxInnerChars = innerCharsFor(budget, RECALL_MAX_SEARCH_RESPONSE_CHARS);
        const effectiveMinId = Math.max(minId, indexResult.effectiveResetId + 1);
        const scanContinuation =
            truncatedByScan &&
            lastScannedEntryId !== undefined &&
            lastScannedEntryId > effectiveMinId
                ? lastScannedEntryId
                : undefined;

        const buildHeader = (shownCount: number, isTruncated: boolean, nextBefore?: number) => {
            const headerParts = [
                `Search query=${JSON.stringify(query)}`,
                `mode=${mode}`,
                `role=${role}`,
                `shown=${String(shownCount)}/${String(totalHits)}`,
            ];

            if (isTruncated) {
                headerParts.push("truncated=true");
            }

            if (nextBefore !== undefined) {
                headerParts.push(`nextBeforeEntryId=${String(nextBefore)}`);
                headerParts.push(`snapshotEntryId=${String(pageCeiling)}`);
            }

            if (sawProviderWithheld) {
                headerParts.push(
                    "providerWithheld=true (earlier-provider turns withheld while cross-provider recall is off)",
                );
            }

            return headerParts.join(" | ");
        };

        const included: TranscriptSearchHit[] = [];
        const hitLines: string[] = [];

        for (const hit of selected) {
            const line = formatSearchHitLine(hit);
            const shown = included.length + 1;
            const hasMoreInScan = shown < totalHits;
            const candidateTruncated = hasMoreInScan || scanContinuation !== undefined;
            const candidateNextBefore = hasMoreInScan ? hit.entryId : scanContinuation;
            const candidateHeader = buildHeader(shown, candidateTruncated, candidateNextBefore);
            const candidateInner =
                hitLines.length === 0
                    ? `${candidateHeader}\n\n${line}`
                    : `${candidateHeader}\n\n${hitLines.join("\n")}\n${line}`;

            if (defang(candidateInner).length > maxInnerChars) {
                break;
            }

            included.push(hit);
            hitLines.push(line);
        }

        if (totalHits > 0 && included.length === 0) {
            throw budgetReached();
        }

        const hasMoreInScan = included.length < totalHits;
        const nextBeforeEntryId = hasMoreInScan ? included.at(-1)!.entryId : scanContinuation;
        const truncated = hasMoreInScan || scanContinuation !== undefined;

        const finalHeader = buildHeader(included.length, truncated, nextBeforeEntryId);
        const nextCall = () =>
            `transcript_search(${jsonArgs({
                query,
                ...(mode === "keywords" ? {} : { mode }),
                ...(role === "all" ? {} : { role }),
                ...(afterEntryId === undefined ? {} : { afterEntryId }),
                ...(request.limit === undefined ? {} : { limit }),
                beforeEntryId: nextBeforeEntryId,
                snapshotEntryId: pageCeiling,
            })})`;
        const empty =
            nextBeforeEntryId === undefined
                ? "No matching entries found."
                : `No matches in e#${String(nextBeforeEntryId)}–e#${String(maxId)}. Entries before e#${String(nextBeforeEntryId)} were not searched yet, so this is not evidence that they do not match. Continue with ${nextCall()}.`;
        let inner =
            hitLines.length === 0
                ? `${finalHeader}\n\n${empty}`
                : `${finalHeader}\n\n${hitLines.join("\n")}`;

        if (defang(inner).length > maxInnerChars) {
            inner = fitDefanged(inner, maxInnerChars);
        }

        const text = wrapEvidence(inner);

        budget.chars += text.length;

        return {
            text,
            details: {
                kind: "transcript_search",
                query,
                mode,
                role,
                totalHits,
                ...(truncated ? { truncated: true } : {}),
                ...(nextBeforeEntryId === undefined ? {} : { nextBeforeEntryId }),
                snapshotEntryId: pageCeiling,
                ...(sawProviderWithheld ? { providerWithheld: true } : {}),
                hits: included.map((hit) => ({
                    entryId: hit.entryId,
                    role: hit.role,
                    ...(hit.toolName === undefined ? {} : { toolName: hit.toolName }),
                    ...(hit.at === undefined ? {} : { at: hit.at }),
                    snippet: hit.snippet,
                    ...(hit.offset === undefined ? {} : { offset: hit.offset }),
                    ...(hit.clipped === true ? { clipped: true } : {}),
                })),
            },
        };
    }

    async read(
        id: ConversationId,
        request: TranscriptReadRequest,
        meta?: RecallCallMeta,
    ): Promise<TranscriptReadResult> {
        const signal = meta?.signal;

        this.#assertAuthorized(id, signal);

        if (
            typeof request?.entryId !== "number" ||
            !Number.isSafeInteger(request.entryId) ||
            request.entryId < 1
        ) {
            throw new Error("Entry not found.");
        }

        const targetEntryId = request.entryId;

        const before = clampedArg(request.before, "before", 1, 0, RECALL_MAX_WINDOW);
        const after = clampedArg(request.after, "after", 1, 0, RECALL_MAX_WINDOW);

        let offset = 0;

        if (request.offset !== undefined) {
            if (
                typeof request.offset !== "number" ||
                !Number.isFinite(request.offset) ||
                request.offset < 0
            ) {
                throw new Error("offset must be a non-negative integer.");
            }

            offset = Math.trunc(request.offset);
        }

        const maxChars = clampedArg(
            request.maxChars,
            "maxChars",
            RECALL_DEFAULT_READ_CHARS,
            200,
            RECALL_MAX_READ_CHARS,
        );

        const budget = this.#reserveCall(id, meta?.turnKey);

        const notFound = (): never => {
            this.#assertAuthorized(id, signal);

            throw new Error("Entry not found.");
        };

        this.#app.secrets.sync();

        const callContext = signal === undefined ? background : withAbortSignal(signal, background);
        const conversation = await this.#app.conversation(id);
        const snapshotTail = await captureSnapshotTail(conversation, undefined, callContext);

        if (snapshotTail === 0 || targetEntryId > snapshotTail) {
            notFound();
        }

        const headInfo = await scanHeadMarkers(this.#storage(), id, snapshotTail, callContext);

        if (headInfo.complete && targetEntryId <= headInfo.latestResetId) {
            notFound();
        }

        const targetEntry = await this.#lookupVisibleEntry(id, targetEntryId, callContext);

        if (targetEntry === undefined || !isCitableEntry(targetEntry)) {
            notFound();
        }

        const indexResult = await this.#ensureControlIndex(
            id,
            conversation,
            snapshotTail,
            headInfo,
            callContext,
        );

        if (!indexResult.complete) {
            this.#assertAuthorized(id, signal);

            return buildLimitExceededReadResult(budget, {
                targetEntryId,
                controlTail: snapshotTail,
                indexResult,
            });
        }

        if (targetEntryId <= indexResult.effectiveResetId) {
            notFound();
        }

        const editMap = effectiveEditMapAt(indexResult.state.edits, snapshotTail);
        const editEntryCache = this.#controls.get(id)?.editEntryCache ?? new Map();
        const currentProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const crossProvider = this.crossProviderEnabled();

        const normalize = async (entry: EntryRecord): Promise<NormalizedEntry | undefined> => {
            const { edit, messages } = await this.#effective(
                id,
                entry,
                editMap,
                editEntryCache,
                callContext,
            );
            const provider = resolveEntryProvider(
                entry,
                messages,
                indexResult.state.providers,
                editMap,
                snapshotTail,
                currentProvider,
            );

            return normalizeRecallEntry(entry, edit, provider, (value: string) =>
                this.#app.hidden.replace(value, id),
            );
        };

        const resolvedTarget = (await normalize(targetEntry!)) ?? notFound();

        const withheldResult = (): TranscriptReadResult => {
            budget.chars += PROVIDER_WITHHELD_MESSAGE.length;

            return {
                text: PROVIDER_WITHHELD_MESSAGE,
                details: { kind: "transcript_read", targetEntryId, entries: [] },
            };
        };

        if (isWithheld(resolvedTarget, currentProvider, crossProvider)) {
            this.#assertAuthorized(id, signal);

            return withheldResult();
        }

        const seek = async (
            count: number,
            order: "ascending" | "descending",
        ): Promise<NormalizedEntry[]> => {
            const found: NormalizedEntry[] = [];
            const [minId, maxId] =
                order === "descending"
                    ? [indexResult.effectiveResetId + 1, targetEntryId - 1]
                    : [targetEntryId + 1, snapshotTail];
            let cursor: Cursor | undefined;
            let checked = 0;

            if (offset !== 0 || count === 0 || minId > maxId) {
                return found;
            }

            do {
                signal?.throwIfAborted();

                const page = await conversation.entries(
                    {
                        minEntryId: minId as unknown as EntryId,
                        maxEntryId: maxId as unknown as EntryId,
                        order,
                    },
                    Math.max(16, count * 4),
                    cursor,
                    callContext,
                );

                for (const entry of page.items) {
                    checked++;

                    if (entry.kind === "pi.reset" || checked > MAX_NEIGHBOR_SEEK_ENTRIES) {
                        return found;
                    }

                    const normalized = await normalize(entry);

                    if (
                        normalized !== undefined &&
                        !isWithheld(normalized, currentProvider, crossProvider)
                    ) {
                        found.push(normalized);

                        if (found.length >= count) {
                            return found;
                        }
                    }
                }

                cursor = page.next;
            } while (cursor !== undefined);

            return found;
        };

        const beforeBuffer = await seek(before, "descending");
        const afterBuffer = await seek(after, "ascending");

        const postProvider = (await this.#app.agentState(id))?.model?.provider;

        this.#app.secrets.sync();
        this.#assertAuthorized(id, signal);
        const postCrossProvider = this.crossProviderEnabled();
        const isWithheldNow = (entry: NormalizedEntry): boolean =>
            isWithheld(entry, postProvider, postCrossProvider);

        if (isWithheldNow(resolvedTarget)) {
            return withheldResult();
        }

        const freshRedactEntry = (entry: NormalizedEntry): NormalizedEntry => ({
            ...entry,
            text: this.#app.hidden.replace(entry.text, id),
            ...(entry.toolName === undefined
                ? {}
                : { toolName: this.#app.hidden.replace(entry.toolName, id) }),
            ...(entry.authorAtTime === undefined
                ? {}
                : { authorAtTime: this.#app.hidden.replace(entry.authorAtTime, id) }),
        });

        const finalTarget = freshRedactEntry(resolvedTarget);
        const beforeEntries =
            offset === 0
                ? beforeBuffer
                      .filter((entry) => !isWithheldNow(entry))
                      .map(freshRedactEntry)
                      .reverse()
                : [];
        const afterEntries =
            offset === 0
                ? afterBuffer.filter((entry) => !isWithheldNow(entry)).map(freshRedactEntry)
                : [];

        const maxInnerChars = innerCharsFor(budget, maxChars);
        const showCrossProviderFor = (entry: NormalizedEntry): boolean =>
            postCrossProvider &&
            postProvider !== undefined &&
            entry.providerAtTime !== undefined &&
            entry.providerAtTime !== postProvider;
        const neighborCount = beforeEntries.length + afterEntries.length;
        const perNeighborCap =
            neighborCount > 0
                ? Math.max(160, Math.floor(Math.floor(maxInnerChars * 0.4) / neighborCount))
                : 0;

        const formatNeighbor = (entry: NormalizedEntry): string => {
            const header = formatReadHeader(entry, false, showCrossProviderFor(entry));

            if (entry.text.length <= perNeighborCap) {
                return `${header}${entry.text}`;
            }

            const notice = `\n… [neighbor truncated; call transcript_read({ entryId: ${String(entry.entryId)} }) for full text]`;

            return `${header}${entry.text.slice(0, Math.max(1, perNeighborCap - notice.length))}${notice}`;
        };

        const targetText = finalTarget.text;
        const targetHeader = formatReadHeader(finalTarget, true, showCrossProviderFor(finalTarget));
        const moreFooter = (next: number) =>
            `\n--- more: call transcript_read({ entryId: ${String(finalTarget.entryId)}, offset: ${String(next)} }) ---`;
        let includedBefore = beforeEntries;
        let includedAfter = afterEntries;
        let nextOffset: number | undefined;
        let tooSmall = false;

        const render = (): string => {
            const shownBefore = includedBefore.map(formatNeighbor);
            const shownAfter = includedAfter.map(formatNeighbor);
            const room =
                maxInnerChars -
                defang([...shownBefore, targetHeader, ...shownAfter].join("\n\n")).length;
            const rest = targetText.slice(offset);
            let body = rest;

            nextOffset = undefined;
            tooSmall = false;

            if (offset >= targetText.length) {
                body =
                    targetText.length === 0
                        ? "(empty)"
                        : `(end of entry reached at offset ${String(offset)}; total length ${String(targetText.length)} chars)`;
            } else if (defang(rest).length > room) {
                const fitted = fitDefanged(rest, room - moreFooter(targetText.length).length);
                const end = offset + Math.max(1, fitted.length);

                tooSmall = fitted.length < Math.min(RECALL_MIN_PAGE_CHARS, rest.length);

                body = targetText.slice(offset, end);
                nextOffset = end < targetText.length ? end : undefined;
            }

            const footer = nextOffset === undefined ? "" : moreFooter(nextOffset);

            return [...shownBefore, `${targetHeader}${body}${footer}`, ...shownAfter].join("\n\n");
        };

        let inner = render();

        const starved = () =>
            nextOffset !== undefined && nextOffset - offset < RECALL_MIN_PAGE_CHARS;

        if (
            neighborCount > 0 &&
            (defang(inner).length > maxInnerChars || nextOffset !== undefined)
        ) {
            const withNeighbors = { inner, nextOffset, starved: starved() };

            includedBefore = [];
            includedAfter = [];
            inner = render();

            // Neighbors give way only when the target then fits whole, or would be starved with them.
            if (
                nextOffset !== undefined &&
                !withNeighbors.starved &&
                defang(withNeighbors.inner).length <= maxInnerChars
            ) {
                includedBefore = beforeEntries;
                includedAfter = afterEntries;
                inner = withNeighbors.inner;
                nextOffset = withNeighbors.nextOffset;
            }
        }

        // A page must hold its footer and some text, so that nextOffset never skips text.
        if (tooSmall) {
            if (maxInnerChars + EVIDENCE_OVERHEAD < maxChars) {
                throw budgetReached();
            }

            const needed =
                EVIDENCE_OVERHEAD +
                defang(`${targetHeader}${moreFooter(targetText.length)}`).length +
                RECALL_MIN_PAGE_CHARS;

            throw new Error(
                `maxChars=${String(maxChars)} cannot hold e#${String(finalTarget.entryId)}'s header, ${String(RECALL_MIN_PAGE_CHARS)} characters, and the page footer. Call again with a maxChars of at least ${String(needed)}.`,
            );
        }

        if (defang(inner).length > maxInnerChars) {
            inner = fitDefanged(inner, maxInnerChars);
        }

        const hasMore = nextOffset !== undefined;
        const text = wrapEvidence(inner);

        budget.chars += text.length;

        const windowEntries = [...includedBefore, finalTarget, ...includedAfter];

        return {
            text,
            details: {
                kind: "transcript_read",
                targetEntryId: finalTarget.entryId,
                ...(hasMore ? { hasMore: true, nextOffset } : {}),
                entries: windowEntries.map((entry) => ({
                    entryId: entry.entryId,
                    role: entry.role,
                    ...(entry.toolName === undefined ? {} : { toolName: entry.toolName }),
                    ...(entry.at === undefined ? {} : { at: entry.at }),
                    ...(entry.entryId === finalTarget.entryId ? { isTarget: true } : {}),
                    ...(entry.clipped ? { clipped: true } : {}),
                    ...(entry.clipReason === undefined ? {} : { clipReason: entry.clipReason }),
                })),
            },
        };
    }

    async verifyCompactionSources(
        id: ConversationId,
        candidateIds: Iterable<number>,
        options?: VerifyCompactionSourcesOptions,
    ): Promise<VerifiedCompactionSources> {
        return verifyCompactionSourcesImpl(
            {
                enabled: () => this.enabled(),
                isEligible: (cid) => this.#isEligibleConversation(cid),
                conversation: (cid, ctx) => this.#app.harness.conversation(cid, ctx),
                storage: () => this.#storage(),
                ensureControlIndex: (cid, conv, tail, headInfo, ctx) =>
                    this.#ensureControlIndex(cid, conv, tail, headInfo, ctx),
                lookupVisibleEntry: (cid, eid, ctx) => this.#lookupVisibleEntry(cid, eid, ctx),
                effective: (cid, entry, editMap, cache, ctx) =>
                    this.#effective(cid, entry, editMap, cache, ctx),
            },
            id,
            candidateIds,
            options,
        );
    }
}
