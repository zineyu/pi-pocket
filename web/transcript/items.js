// Transcript item list, older history loader, approval jump button, and partial streaming entry wrapper.
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { agyViewer } from "./agy-links.js";
import { markdownRevision } from "../lib/markdown-ext.js";
import { slotKey } from "../core/slots.js";
import { actions, attempt, isRow, store } from "../core/store.js";
import { prefs } from "../core/theme.js";
import { itemsOf, STOPPED } from "../lib/turns.js";
import { html } from "../core/ui.js";
import { agentsKey, COARSE, Memo } from "../core/transcript-shared.js";
import { ActivityGroup, callDeps, InlineRow, stepLive } from "./activity.js";
import { EntryView, Reply, TurnRecovery } from "./entries.js";

const HISTORY_PAGE = 400;

export function History({ firstId, results, keepPlace, conversationId }) {
    const history = store.state.history;
    const historyMeta = store.state.historyMeta;
    const { entries } = store.state.view;
    const talk = true;
    const [loadingMore, setLoadingMore] = useState(false);
    // Built again only when the history or the entries change, not on each draw of the transcript.
    const items = useMemo(
        () =>
            history === null
                ? []
                : itemsOf(
                      history.filter((entry) => isRow(entry) && !entries.has(entry.id)),
                      null,
                      { prefix: "h", talk },
                  ),
        [history, entries, talk],
    );

    if (history === null) {
        return html`<div class="divider">
            <button
                class="link"
                disabled=${loadingMore}
                onClick=${() =>
                    attempt(async () => {
                        setLoadingMore(true);

                        try {
                            const earlier = await actions.history(firstId);
                            const current = store.state;

                            // A response belongs to the conversation and context that asked for it, not the one now open.
                            if (
                                current.conversationId !== conversationId ||
                                current.view.order[0] !== firstId
                            ) {
                                return;
                            }

                            keepPlace();
                            store.set({
                                history: earlier,
                                historyMeta: {
                                    detached: false,
                                    hasOlder: earlier.length >= HISTORY_PAGE,
                                },
                            });
                        } finally {
                            setLoadingMore(false);
                        }
                    })}
            >
                ${loadingMore ? "Loading earlier messages…" : "Show earlier messages"}
            </button>
        </div>`;
    }

    const oldestId = history.length > 0 ? history[0].id : null;
    const showLoadEarlier = oldestId !== null && historyMeta?.hasOlder !== false;

    const loadOlderPage = () =>
        attempt(async () => {
            if (loadingMore || oldestId === null) {
                return;
            }

            setLoadingMore(true);

            try {
                const batch = await actions.history(oldestId);
                const current = store.state;

                if (
                    current.conversationId !== conversationId ||
                    current.history === null ||
                    current.history[0]?.id !== oldestId
                ) {
                    return;
                }

                if (!Array.isArray(batch) || batch.length === 0) {
                    store.set({
                        historyMeta: { ...(current.historyMeta ?? {}), hasOlder: false },
                    });

                    return;
                }

                keepPlace();
                store.set({
                    history: [...batch, ...current.history],
                    historyMeta: {
                        ...(current.historyMeta ?? {}),
                        hasOlder: batch.length >= HISTORY_PAGE && batch[0].id < oldestId,
                    },
                });
            } finally {
                setLoadingMore(false);
            }
        });

    const backToCurrent = () => {
        store.set({ history: null, historyMeta: null, transcriptFrom: null });
    };

    return html`<div class="history">
        ${
            showLoadEarlier &&
            html`<div class="divider history-controls">
            <button class="link" disabled=${loadingMore} onClick=${loadOlderPage}>
                ${loadingMore ? "Loading earlier messages…" : "Load earlier messages"}
            </button>
        </div>`
        }
        <${Items}
            items=${items}
            results=${results}
            slots=${NO_SLOTS}
            approvals=${NO_APPROVALS}
            busy=${false}
            past=${true}
            conversationId=${conversationId}
        />
        ${
            historyMeta?.detached === true &&
            html`<div class="divider history-gap">
            <span class="history-gap-label">
                ${
                    historyMeta.aroundEntryId
                        ? `Archived context around e#${historyMeta.aroundEntryId} — later archived turns omitted`
                        : "Archived context — later archived turns omitted"
                }
            </span>
            <button class="link" onClick=${backToCurrent}>Back to current context</button>
        </div>`
        }
    </div>`;
}

/** How long a scroller may glide on after a finger lets go of it, at most. */
export const GLIDE_MS = 3000;

/** How long after a tap or a key in the conversation what grows there is what the reader opened, not new rows. */
export const OPENED_MS = 1000;

/**
 * Straight to the bottom of `element`. On an iPhone a scroller can still be gliding from a flick when the way to the
 * bottom is tapped, and WebKit keeps the glide's place over one set from script: the screen goes blank, and the next
 * touch carries on from where it was. Not scrolling for two frames ends the glide, so the jump holds. (Elsewhere a
 * scroll bar that went for a moment would shift the page.)
 */
export function toBottom(element) {
    element.scrollTop = element.scrollHeight;

    if (!COARSE.matches) {
        return;
    }

    element.style.overflowY = "hidden";
    requestAnimationFrame(() =>
        requestAnimationFrame(() => {
            element.style.overflowY = "";
            element.scrollTop = element.scrollHeight;
        }),
    );
}

// A row of its own: floating, the approval shortcut would cover a field, Allow or Send.
export function ApprovalJump({ scroller, column, touching, onJump, label }) {
    const ref = useRef(null);

    useLayoutEffect(() => {
        const row = ref.current;
        const button = row.firstElementChild;
        const element = scroller.current;
        const transcript = column.current;
        let frame;

        const position = () => {
            // Another approval can arrive during a press. Do not replace a response under
            // the finger with the shortcut before that press finishes.
            if (
                row.dataset.place === "reached" &&
                (touching.current || transcript.matches(":active"))
            ) {
                return;
            }

            const last = [...transcript.querySelectorAll(":scope > .approval")].at(-1);

            if (!last || !element.clientHeight) {
                return;
            }

            // The row ends at the same edge with or without the button's height. Its resize
            // must not reverse the decision that made it resize.
            const edge = row.getBoundingClientRect().bottom;
            const end = last.querySelector(".approval-actions") ?? last;
            // On a short screen, the row would take the room the question needs.
            const shown =
                end.getBoundingClientRect().bottom <= edge ||
                last.getBoundingClientRect().top <= edge - 88;
            const place = shown && document.activeElement !== button ? "reached" : "below";

            if (row.dataset.place !== place) {
                row.dataset.place = place;
            }
        };

        const released = () => {
            if (row.dataset.place === "reached") {
                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(position);
            }
        };

        const observer = new ResizeObserver(position);

        position();
        observer.observe(element);
        observer.observe(transcript);
        element.addEventListener("scroll", position, { passive: true });
        element.addEventListener("touchend", released, { passive: true });
        element.addEventListener("touchcancel", released, { passive: true });
        element.addEventListener("mouseup", released);
        button.addEventListener("blur", position);

        return () => {
            observer.disconnect();
            cancelAnimationFrame(frame);
            element.removeEventListener("touchend", released);
            element.removeEventListener("touchcancel", released);
            element.removeEventListener("mouseup", released);
            element.removeEventListener("scroll", position);
            button.removeEventListener("blur", position);
        };
    }, []);

    return html`<div ref=${ref} class="jump-row">
        <button
            class="jump jump-pill jump-approval"
            aria-label=${`${label}, jump to bottom`}
            onClick=${onJump}
        >
            <span>${label} ↓</span>
        </button>
    </div>`;
}

const NO_SLOTS = new Map();

const NO_APPROVALS = [];

/**
 * Everything a row shows besides its entry, as values that compare with Object.is. Each update from the server builds
 * new objects for the whole view, so this picks out the parts one row uses: a row whose parts did not change skips
 * rendering, and a long thread stays cheap while Pi streams into its newest message.
 */
function rowDeps(entry) {
    const { view, me, server } = store.state;
    const deps = [
        entry,
        me,
        server,
        view.conversation?.id,
        view.conversation?.kind,
        markdownRevision(),
    ];

    if (entry.kind === "user") {
        deps.push(view.authors?.[entry.id]);

        if (entry.text.startsWith("[subagent ")) {
            deps.push(agentsKey(view));
        }

        // An Antigravity run's end message opens its report once the antigravity module has loaded (`agy-links.js`).
        if (entry.text.includes("[background] Task ")) {
            deps.push(agyViewer());
        }

        // A linked session's message names its session: it shows again when the session's name or access changes.
        const address = /^\[via linked session (\S+)\] /.exec(entry.text)?.[1];

        if (address !== undefined) {
            const id = view.linkedPeers?.[address];
            const session = store.state.sessions.find((each) => each.id === id);

            deps.push(id, session === undefined ? undefined : (session.title ?? ""));
        }
    }

    return deps;
}

function replyDeps(item, actions, latest, busy) {
    const { view, me, server } = store.state;
    const { entry } = item;

    return [
        entry,
        item.blocks.length,
        item.end,
        item.anchor,
        latest,
        busy,
        me,
        server,
        view.conversation?.id,
        markdownRevision(),
        // The actions under it: the app's and extensions', as arranged (`slots.js`).
        actions,
    ];
}

/** The answer being written, as an entry: the same object for as long as its blocks stay the same. */
const partials = new WeakMap();

export function partialEntry(blocks) {
    if (blocks.length === 0) {
        return null;
    }

    if (!partials.has(blocks)) {
        partials.set(blocks, { kind: "assistant", blocks });
    }

    return partials.get(blocks);
}

/**
 * The transcript's items, each rendered again only when what it shows changed. A group is live while one of its calls
 * works or waits, or while it is the last thing in a run; groups after the last person's message are the newest turn.
 */
export function Items({ items, results, slots, approvals, busy, past = false, conversationId }) {
    let lastMessage = -1;
    const actions = slotKey("reply");

    items.forEach((item, index) => {
        if (item.type === "row" && item.entry.kind === "user") {
            lastMessage = index;
        }
    });

    return items.flatMap((item, index) => {
        if (item.type === "row") {
            return html`<${Memo} key=${item.key} deps=${rowDeps(item.entry)}>
                <${EntryView} entry=${item.entry} />
            <//>`;
        }

        if (item.type === "inline") {
            const { block, entry, streaming, canRun } = item.step;

            return html`<${Memo}
                key=${item.key}
                deps=${[
                    block,
                    entry,
                    streaming,
                    canRun,
                    busy,
                    conversationId,
                    item.anchors.join(),
                    ...callDeps(block, results, slots, approvals),
                ]}
            >
                <${InlineRow}
                    item=${item}
                    results=${results}
                    slots=${slots}
                    approvals=${approvals}
                    busy=${busy}
                    conversationId=${conversationId}
                />
            <//>`;
        }

        // An answer with nothing to show (blank words): only where a jump to it lands.
        if (item.type === "mark") {
            return html`<span
                key=${item.key}
                class="entry-anchor entry-mark"
                id=${`entry-${item.entry.id}`}
            ></span>`;
        }

        if (item.type === "reply") {
            const latest = !past && index === items.length - 1;

            return html`<${Memo} key=${item.key} deps=${replyDeps(item, actions, latest, busy)}>
                <${Reply} item=${item} conversationId=${conversationId} latest=${latest} busy=${busy} />
            <//>`;
        }

        const live =
            !past &&
            (item.steps.some((step) => stepLive(step, results, slots, approvals, busy)) ||
                (busy && index === items.length - 1));
        const newest = !past && index > lastMessage;
        // When what came before it was stored: a group still streaming began about then, also before a reload.
        const before = items[index - 1];
        const after = before?.entry?.at ?? before?.step?.entry?.at;
        const deps = [
            item.steps.length,
            item.before.length,
            item.before[0]?.block,
            item.before.at(-1)?.block,
            item.anchors.join(),
            live,
            newest,
            busy,
            conversationId,
            after,
            prefs().showThinking,
            // Keep activity folded: a group drawn before the switch moved opens or folds with it.
            prefs().foldActivity === true,
            // Lessons in folded activity: cards under the line, or a badge on it.
            prefs().foldedLessons === "badge",
        ];

        // The calls before the rows shown count in the group's line: their results, for its time.
        for (const step of item.before) {
            if (step.block.type === "toolCall") {
                deps.push(results.get(step.block.id));
            }
        }

        for (const step of item.steps) {
            deps.push(step.block, step.entry, step.streaming, step.canRun);

            if (step.block.type === "toolCall") {
                deps.push(...callDeps(step.block, results, slots, approvals));
            }
        }

        const group = html`<${Memo} key=${item.key} deps=${deps}>
            <${ActivityGroup}
                item=${item}
                live=${live}
                newest=${newest}
                after=${after}
                busy=${busy}
                results=${results}
                slots=${slots}
                approvals=${approvals}
                conversationId=${conversationId}
            />
        <//>`;
        const lastCall = item.steps.findLast((step) => step.block.type === "toolCall");

        // Stopped in a call, no answer follows to say so: the run ends here, as a stopped answer does.
        if (
            past ||
            busy ||
            index !== items.length - 1 ||
            !STOPPED.test(results.get(lastCall?.block.id)?.text ?? "")
        ) {
            return group;
        }

        return [
            group,
            html`<div key=${`${item.key}:stopped`} class="reply" data-part="reply">
                <div class="stopped-end">
                    <span class="muted small">Stopped.</span>
                    <${TurnRecovery} kind="stopped" />
                </div>
            </div>`,
        ];
    });
}

/**
 * Which rows to render: from the row `store.state.transcriptFrom` names down. Older rows wait behind "Show earlier
 * messages", so opening a long session and streaming into it stay fast on a phone. Without that row (none chosen yet,
 * or gone after a compaction), the newest `TRANSCRIPT_ROWS`.
 */
