// PiP, "Pi in Pocket": the owner's assistant, in a small window over whatever is open, or (Appearance → PiP → Board)
// opened as a conversation in the session's place, with its top bar, menu, and every step. It stays out of the way until
// called: Alt+A, the rail's PiP button, the places, the launcher, or `/pip`; and a small mark in the corner shows only
// while PiP works, or has something new. The panel watches PiP's conversation through a view of its own (`pipview`
// events), so the session behind it stays as it was.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useTouchHoldToTalk } from "../lib/assistant-hold.js";
import { useBack } from "../core/back.js";
import { useDragToClose } from "../core/gestures.js";
import { usePipResize } from "../lib/window.js";
import { api, attempt, closeSheet, isRow, navigate, openSheet, store } from "../core/store.js";
import { Confirm } from "../core/model-confirm.js";
import { itemsOf, says } from "../lib/turns.js";
import {
    html,
    Icon,
    modelLabel,
    railState,
    shortModelName,
    Spinner,
    usePresence,
} from "../core/ui.js";
import {
    askPip,
    askPipFrom,
    clearSavedPipDraft,
    closePip,
    compactPip,
    focusComposer,
    markPipSeen,
    NARROW,
    openPip,
    pipAvailable,
    pipBoard,
    pipShown,
    pipUnread,
    quotePip,
    ROWS,
    savePipDraft,
    send,
    togglePip,
} from "../core/pip-state.js";
import {
    Composer,
    Item,
    linkPipSessions,
    PipContext,
    pipSessionOf,
    Waiting,
    Welcome,
} from "./panel-parts.js";
export {
    askPip,
    askPipFrom,
    clearSavedPipDraft,
    closePip,
    linkPipSessions,
    markPipSeen,
    openPip,
    pipAvailable,
    pipBoard,
    pipSessionOf,
    pipShown,
    pipUnread,
    quotePip,
    savePipDraft,
    togglePip,
};

/**
 * PiP's conversation as a board: in the session composer's place, PiP's own box (the panel's, with the same draft),
 * its model chip, the messages that wait over it, and `children` (the status line) under it.
 */
export function PipBoardBox({ children }) {
    const { view, pip, me } = store.state;
    const id = pip?.id ?? (view.conversation?.pip === true ? view.conversation.id : undefined);
    const ready = id !== undefined && view.conversation?.id === id;
    const live = ready ? view.live : { busy: false };
    const busy = live.busy === true;
    const compacting = ready && (live.compactions?.length ?? 0) > 0;
    const agent = ready ? view.agent : null;
    const model = modelLabel(agent);
    const thinking =
        agent?.reasoning && agent.thinkingLevel && agent.thinkingLevel !== "off"
            ? agent.thinkingLevel
            : "";
    const canChangeModel = ready && !busy && !compacting;

    return html`<footer class="composer-wrap pip-board-box" data-part="composer">
        <div class="pip-waiting"><${Waiting} id=${id} view=${view} busy=${busy} /></div>
        <${Composer} id=${id} busy=${busy} board=${true} />
        <div class="pip-board-tools">
            <button
                type="button"
                class=${`model-chip pip-board-model ${agent?.available === false ? "warn" : ""}`}
                data-part="model-chip"
                disabled=${!canChangeModel}
                aria-label=${`PiP model: ${model}${thinking ? `, thinking ${thinking}` : ""}${agent?.available === false ? ", unavailable" : ""}`}
                title=${
                    busy || compacting
                        ? "Wait for PiP to finish before changing model or thinking."
                        : "Change PiP's model and thinking level"
                }
                onClick=${() => openSheet({ type: "model", pipId: id, pipBoard: true })}
            >
                <${Icon} name="sparkle" size=${12} class="model-spark" />
                <span class="model-name">${shortModelName(model)}</span>
                ${
                    agent?.available === false
                        ? html`<span class="model-off">unavailable</span>`
                        : thinking && html`<span class="model-level">${thinking}</span>`
                }
                <${Icon} name="chevron" size=${12} stroke=${2.2} class="model-caret" />
            </button>
        </div>
        ${children}
    </footer>`;
}

/** Open PiP's full conversation over the current route, so closing it returns to the session behind it. */
export function openPipFullView(id) {
    if (id === undefined) {
        return;
    }

    const from = store.state.conversationId;

    closePip();
    navigate(id, { over: from !== null ? { id: from } : undefined });
}

function PipPanel({ leaving, scrim }) {
    const { pip, pipView: view, me } = store.state;
    const ref = useRef(null);
    const body = useRef(null);
    const pinned = useRef(true);
    const id = pip?.id;
    const ready = id !== undefined && view.conversation?.id === id;
    const live = ready ? view.live : { busy: false };
    const rows = ready
        ? view.order
              .map((entryId) => view.entries.get(entryId))
              .filter((entry) => entry && isRow(entry))
              .slice(-ROWS)
        : [];
    const blocks = live.generation?.message?.blocks ?? [];
    const items = itemsOf(rows, blocks.length > 0 ? { kind: "assistant", blocks } : null);
    const speaking = blocks.some(says);
    const busy = live.busy === true;
    const model = modelLabel(view.agent);
    const thinking = view.agent?.thinkingLevel === "off" ? "" : (view.agent?.thinkingLevel ?? "");
    // Calls of PiP's held for approval: the panel cannot answer them, so it says so and leads to where they can be.
    const waiting = ready ? (view.approvals ?? []) : [];
    const compacting = ready && (live.compactions ?? []).length > 0;
    const status =
        waiting.length > 0 ? "needs you" : compacting ? "compacting…" : busy ? "working…" : "";
    // Where the focus was before the panel: read as it first renders, before its box takes the focus.
    const [before] = useState(() => document.activeElement);
    const [asking, setAsking] = useState(false);

    usePipResize(ref, me?.id);
    useDragToClose(ref, { dir: "down", onClose: closePip, enabled: NARROW.matches, scrim });
    // Take keys away from the session even on a phone, without bringing up its keyboard. A quick
    // reopen keeps the same box. Blur it at once on close: Enter can beat the browser's inert blur.
    useLayoutEffect(() => {
        const panel = ref.current;
        const active = document.activeElement;

        if (leaving) {
            if (panel.contains(active)) {
                active.blur();
            }
        } else if (!panel.contains(active) && !store.state.sheet && !store.state.launcher) {
            const target = NARROW.matches ? panel : panel.querySelector(".pip-composer textarea");

            target?.focus({ preventScroll: true });
        }
    }, [leaving]);
    // Return focus only if no destination took it and no touch keyboard would pop back up.
    useEffect(() => {
        const panel = ref.current;

        return () => {
            const active = document.activeElement;

            if (
                before instanceof HTMLElement &&
                before.isConnected &&
                (active === document.body || panel?.contains(active)) &&
                !(
                    matchMedia("(pointer: coarse)").matches &&
                    before.matches("input, textarea, [contenteditable]")
                )
            ) {
                before.focus({ preventScroll: true });
            }
        };
    }, []);
    // A new approval starts the strip even if someone scrolled down through attached files.
    useLayoutEffect(() => {
        if (waiting.length) {
            ref.current.querySelector(".pip-extras").scrollTop = 0;
        }
    }, [waiting.length]);
    // What shows now counts as seen.
    useEffect(markPipSeen, [pip?.endedAt]);

    // The welcome (no rows yet) stays at its greeting, also where a short screen cannot show it whole.
    const follow = () => {
        const box = body.current;

        if (box && pinned.current && items.length > 0) {
            box.scrollTop = box.scrollHeight;
        }
    };

    useLayoutEffect(follow);
    useLayoutEffect(() => {
        const observer = new ResizeObserver(follow);

        observer.observe(body.current);

        return () => observer.disconnect();
    }, []);

    const openLink = (event) => {
        const anchor = event.target.closest?.("a[href]");
        const session = anchor ? pipSessionOf(anchor) : null;

        if (session === null) {
            return;
        }

        event.preventDefault();
        navigate(session);

        // On a phone the session is behind the panel: it steps aside.
        if (NARROW.matches) {
            closePip();
        }
    };

    return html`<section
        class=${`pip-panel ${leaving ? "leaving" : ""}`}
        data-part="pip"
        data-state=${leaving ? "closing" : undefined}
        ref=${ref}
        role="dialog"
        tabindex="-1"
        inert=${leaving}
        aria-modal=${NARROW.matches ? "true" : undefined}
        aria-label="PiP, your assistant"
    >
        <div class="pip-resize pip-resize-left" data-pip-resize="left" aria-hidden="true"></div>
        <div class="pip-resize pip-resize-top" data-pip-resize="top" aria-hidden="true"></div>
        <div class="pip-resize pip-resize-corner" data-pip-resize="corner" aria-hidden="true"></div>
        <header class="pip-head">
            <div class="grip"></div>
            <span class=${`pip-mark ${busy ? "working" : ""}`} aria-hidden="true">
                <${Icon} name="pip" size=${18} />
            </span>
            <div class="pip-heading">
                <div class="pip-title-line">
                    <h2>PiP</h2>
                    <span class="pip-status" aria-live="polite">${status}</span>
                </div>
                <button
                    class="model-chip pip-model"
                    disabled=${!ready || busy || compacting}
                    aria-label=${`PiP model: ${model}${thinking ? ` · ${thinking}` : ""}`}
                    title="Change PiP's model and thinking level"
                    onClick=${() => openSheet({ type: "model", pipId: id })}
                >
                    <span class="model-name">
                        ${model.replace(/^(?:anthropic:\s*)?claude\s+/i, "")}
                    </span>
                    ${thinking && html`<span class="model-level">${thinking}</span>`}
                    <${Icon} name="down" size=${12} />
                </button>
            </div>
            ${
                ready &&
                html`<${PipContext} stats=${view.stats} window=${view.agent?.contextWindow} />`
            }
            <button
                class="icon-button"
                aria-label="Compact"
                title="Compact older messages"
                disabled=${!ready || busy || compacting || rows.length === 0}
                onClick=${() => compactPip(id)}
            >
                <${Icon} name="compact" size=${18} />
            </button>
            <button
                class="icon-button"
                aria-label="Start fresh"
                title="Start fresh: PiP forgets this conversation"
                disabled=${!ready || busy || rows.length === 0}
                aria-expanded=${asking}
                onClick=${() => setAsking(true)}
            >
                <${Icon} name="reload" size=${18} />
            </button>
            <button
                class="icon-button"
                aria-label="Open full view"
                title="Open full view"
                disabled=${!ready}
                onClick=${() => openPipFullView(id)}
            >
                <${Icon} name="fit" size=${18} />
            </button>
            <button class="icon-button" aria-label="Close PiP" title="Close (Esc)" onClick=${closePip}>
                <${Icon} name="close" size=${18} />
            </button>
        </header>
        ${
            asking &&
            ready &&
            html`<div class="pip-fresh-ask">
            <${Confirm}
                title="Start fresh?"
                text="PiP forgets this conversation. You can still read it."
                yes="Start fresh"
                onNo=${() => setAsking(false)}
                onYes=${() => {
                    ref.current?.focus({ preventScroll: true });
                    setAsking(false);
                    attempt(() => api(`c/${id}/reset`, {}));
                }}
            />
        </div>`
        }
        <div
            class="pip-body"
            ref=${body}
            onClick=${openLink}
            onScroll=${(event) => {
                const box = event.currentTarget;

                pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48;
            }}
        >
            ${
                !ready
                    ? html`<div class="pip-loading"><${Spinner} label="Waking PiP" /></div>`
                    : rows.length === 0 && !busy
                      ? html`<${Welcome}
                            id=${id}
                            name=${me?.name}
                            hasModel=${Boolean(view.agent?.model)}
                        />`
                      : items.map(
                            (item, index) =>
                                html`<${Item}
                                    key=${item.key}
                                    item=${item}
                                    last=${index === items.length - 1}
                                    busy=${busy}
                                    conversationId=${id}
                                />`,
                        )
            }
            ${
                ready &&
                busy &&
                !speaking &&
                items.at(-1)?.type !== "activity" &&
                html`<div class="pip-steps working">
                    <${Spinner} hidden=${true} />
                    <span>Thinking</span>
                </div>`
            }
            ${ready && html`<${Waiting} id=${id} view=${view} busy=${busy} />`}
        </div>
        <${Composer} id=${id} busy=${busy}>
            ${
                waiting.length > 0 &&
                html`<div class="pip-approval" role="status">
                    <${Icon} name="shield" size=${14} />
                    <span class="grow">PiP waits for your approval: ${waiting[0].tool}</span>
                    <button
                        type="button"
                        class="button small"
                        onClick=${() => openPipFullView(id)}
                    >
                        Review
                    </button>
                </div>`
            }
        <//>
    </section>`;
}

/** The mark in the corner: only while PiP works, or has something new. */
/**
 * How far the session's message box rises above the bottom of the window, as it grows (a held-messages bar, a queue,
 * a long draft) and as the window changes; null while there is none. The mark keeps above it.
 */
function useComposerRise(on) {
    const [rise, setRise] = useState(null);

    useEffect(() => {
        if (!on) {
            return undefined;
        }

        let box = null;
        let frame = 0;

        const measure = () => {
            frame = 0;
            const top = box?.getBoundingClientRect().top;

            setRise(top === undefined ? null : Math.max(0, Math.round(window.innerHeight - top)));
        };

        const later = () => {
            frame ||= requestAnimationFrame(measure);
        };

        const resized = new ResizeObserver(later);

        // The box comes and goes with the session in view: found again when the page changes.
        const find = () => {
            const found = document.querySelector('footer.composer-wrap[data-part="composer"]');

            if (found !== box) {
                resized.disconnect();
                box = found;

                if (box) {
                    resized.observe(box);
                }

                later();
            }
        };

        const changes = new MutationObserver(find);

        find();
        changes.observe(document.body, { childList: true, subtree: true });
        window.addEventListener("resize", later);
        window.visualViewport?.addEventListener("resize", later);

        return () => {
            cancelAnimationFrame(frame);
            resized.disconnect();
            changes.disconnect();
            window.removeEventListener("resize", later);
            window.visualViewport?.removeEventListener("resize", later);
        };
    }, [on]);

    return rise;
}

function PipBubble() {
    const { pip } = store.state;
    const unread = pipUnread();
    // Its conversation in view says the same.
    const [kept, leaving] = usePresence(
        pip && !pipBoard() && (pip.busy || unread) ? (pip.busy ? "busy" : "news") : null,
        150,
    );
    const rise = useComposerRise(kept !== null);
    const hold = useTouchHoldToTalk();

    if (kept === null) {
        return null;
    }

    return html`<button
        class=${`pip-bubble ${kept} ${leaving ? "leaving" : ""}`}
        style=${rise === null ? undefined : `--composer-rise: ${rise}px`}
        aria-label=${kept === "busy" ? "PiP is working: open PiP" : "PiP has something new: open PiP"}
        title="PiP (Alt+A)"
        onPointerDown=${hold.onPointerDown}
        onClick=${() => openPip()}
    >
        <${Icon} name="pip" size=${22} />
        ${kept === "news" && html`<span class="pip-dot" aria-hidden="true"></span>`}
    </button>`;
}

/** PiP's panel while it is open (kept a moment after, to animate out), or its mark while it is not. */
export function PipHost() {
    // Never in both places: while PiP's conversation is in the session's place (moving from there to the corner, say),
    // the panel waits.
    const open = store.state.pipOpen && pipAvailable() && !pipBoard();
    const [kept, leaving] = usePresence(open || null, 180);
    // What a drag on the sheet dims as it goes: the scrim, not the app behind it.
    const scrim = useRef(null);

    // Back closes it, as it closes a sheet.
    useBack(Boolean(open), closePip);

    // As a board, not even the floating panel on its way out.
    if (!pipAvailable() || pipBoard()) {
        return null;
    }

    if (!kept) {
        return html`<${PipBubble} />`;
    }

    // On phones a scrim dims what is behind the sheet, and a tap on it closes it; wide screens have none.
    return html`<div
            class=${`pip-scrim ${leaving ? "leaving" : ""}`}
            ref=${scrim}
            aria-hidden="true"
            onClick=${closePip}
        ></div>
        <${PipPanel} leaving=${leaving} scrim=${scrim} />`;
}

/** PiP in the rail: the way to it that is always there, marked while it works or has something new. */
export function PipRailButton() {
    const hold = useTouchHoldToTalk({ onBeforeStart: closeSheet });

    if (!pipAvailable()) {
        return null;
    }

    const { pip } = store.state;
    const pipOpen = pipShown();
    const unread = pipUnread();

    return html`<button
        class=${`list-item menu-row tool-row rail-button rail-pip ${pip?.busy ? "lit" : ""} ${pipOpen ? "open" : ""}`}
        data-part="rail-button"
        data-state=${railState(pipOpen, Boolean(pip?.busy))}
        title="PiP, your assistant (Alt+A)"
        aria-label=${["PiP", pip?.busy && "working", unread && "something new"].filter(Boolean).join(", ")}
        aria-pressed=${pipOpen}
        onPointerDown=${hold.onPointerDown}
        onClick=${() => {
            closeSheet();
            togglePip();
        }}
    >
        <${Icon} name="pip" size=${18} />
        <span class="tool-label">PiP</span>
        ${unread && html`<span class="rail-news" aria-hidden="true"></span>`}
    </button>`;
}
