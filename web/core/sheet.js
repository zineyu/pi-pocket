// Responsive media queries, bottom sheet modal/viewport handling, focus trap, and anchor popovers.

import { createContext } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useDragToClose } from "./gestures.js";
import { closeSheet, store } from "./store.js";
import { APPLE, html, Icon, Keys, scrollFromKeys } from "./primitives.js";

/** Re-render when a media query starts or stops matching. */
export function useMatches(query) {
    const [matches, setMatches] = useState(query.matches);

    useEffect(() => {
        const change = () => setMatches(query.matches);

        query.addEventListener("change", change);

        return () => query.removeEventListener("change", change);
    }, [query]);

    return matches;
}

/** Phones: sheets from the bottom edge, which drag back down to close, and menus that a swipe closes. */
export const BOTTOM_SHEETS = matchMedia("(max-width: 699px)");

/**
 * Wide screens, where the sidebar and the home screen's splash show (style.css's 960px). Narrower, the app does not
 * draw them at all: hidden, they cost a phone the list's whole draw again.
 */
export const WIDE = matchMedia("(min-width: 960px)");
export const DESKTOP = matchMedia("(min-width: 960px) and (pointer: fine)");

/** A session list, a working pane, and a navigation drawer fit side by side. */
export const NAV_BESIDE = matchMedia("(min-width: 1200px)");

// Each changing (a window resized, a phone turned, a mouse plugged in) draws the app again, with or without them: a sheet
// open as the phone turns gets its drag to close, or lets go of it.
for (const query of [WIDE, DESKTOP, NAV_BESIDE, BOTTOM_SHEETS]) {
    query.addEventListener("change", () => store.set({}));
}

/** The sheet host supplies a back action only when another sheet is under this one. */
export const SheetBack = createContext(null);

/**
 * The open sheet's type and whether it is closing (`sheets.js`), which `Sheet` puts on itself for themes: `data-sheet`,
 * and `data-state="closing"`.
 */
export const SheetInfo = createContext(null);

/**
 * A scrim's press: it closes its layer only when it starts on the scrim itself, not on what the scrim holds, and only
 * with the main button (a right click opens the browser's menu, and must not close anything; on a Mac, Ctrl+click is
 * one).
 */
export const scrimPress = (close) => (event) =>
    event.button === 0 &&
    !(APPLE && event.ctrlKey) &&
    event.target === event.currentTarget &&
    close();

/** A field that a phone's keyboard types into. */
const TEXT_FIELD =
    "textarea, [contenteditable], input:not([type=checkbox], [type=radio], [type=range], [type=button])";

/**
 * Some keyboards shrink only the visual viewport. Fit the overlay there, but leave pinch zoom to the browser. On a touch
 * screen, a keyboard or a turn shortens the layer without moving its focused field: bring the field back into view.
 */
export function useLayerViewport(ref) {
    useLayoutEffect(() => {
        const overlay = ref.current?.closest(".overlay, .launcher-overlay");
        const viewport = window.visualViewport;

        if (!overlay || !viewport) {
            return;
        }

        let frame = 0;

        const fit = () => {
            const inset = viewport.scale === 1 && viewport.height < innerHeight - 1;

            overlay.style.top = inset ? `${viewport.offsetTop}px` : "";
            overlay.style.bottom = inset
                ? `${Math.max(0, innerHeight - viewport.height - viewport.offsetTop)}px`
                : "";
        };

        const resize = () => {
            fit();
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => {
                const field = document.activeElement;

                if (
                    overlay.contains(field) &&
                    field.matches(TEXT_FIELD) &&
                    matchMedia("(pointer: coarse)").matches
                ) {
                    field.scrollIntoView({ block: "nearest" });
                }
            });
        };

        fit();
        viewport.addEventListener("resize", resize);
        viewport.addEventListener("scroll", fit);

        return () => {
            cancelAnimationFrame(frame);
            viewport.removeEventListener("resize", resize);
            viewport.removeEventListener("scroll", fit);
        };
    }, [ref]);
}

/** A bottom sheet on phones, a centered dialog on wide screens. */
export function Sheet({
    title,
    onClose,
    children,
    wide = false,
    size = null,
    actions = null,
    className = "",
    eyebrow = null,
}) {
    const ref = useRef(null);
    const onBack = useContext(SheetBack);
    const info = useContext(SheetInfo);

    const beside = info?.navigation === "beside" || info?.navigation === "sidebar";
    const hosted = info !== null;
    const tier = size && (["small", "form", "list", "wide"].includes(size) ? size : "form");

    useLayerViewport(ref);
    useDragToClose(ref, { dir: "down", onClose, enabled: BOTTOM_SHEETS.matches });

    // Not the Esc that ends an input method's composing, which belongs to the field.
    useEffect(() => {
        const onKey = (event) => {
            if (
                event.key !== "Escape" ||
                event.isComposing ||
                event.keyCode === 229 ||
                event.defaultPrevented ||
                store.state.launcher ||
                (store.state.auth && hosted) ||
                info?.closing
            ) {
                return;
            }

            event.preventDefault();
            (info?.navigationTrail ? (onBack ?? onClose) : onClose)();
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [onClose, onBack, hosted, info?.closing, info?.navigationTrail]);
    // Keys go to the sheet, not the message box behind it, unless something inside already took focus. Its field marked
    // autofocus takes them where a keyboard is at hand (the browser skips the attribute, the page already having focus);
    // on touch screens the sheet does, so no keyboard pops up over it.
    useEffect(() => {
        const sheet = ref.current;

        if (sheet && !sheet.contains(document.activeElement)) {
            const field = matchMedia("(pointer: coarse)").matches
                ? null
                : sheet.querySelector("[autofocus]");
            const opener = document.activeElement;

            (field ?? sheet).focus({ preventScroll: true });

            // Standalone sign-in is outside the sheet trail, which normally restores focus.
            if (!hosted && opener && !matchMedia("(pointer: coarse)").matches) {
                return () => {
                    const active = document.activeElement;

                    if (sheet.contains(active) || active === document.body) {
                        opener.focus({ preventScroll: true });
                    }
                };
            }
        }
    }, [beside, hosted]);

    return html`<div
        class="overlay"
        data-part="scrim"
        data-for="sheet"
        onMouseDown=${scrimPress(onClose)}
    >
        <section
            class=${`sheet ${wide ? "wide" : ""} ${tier ? "dialog" : ""} ${className}`}
            data-part="sheet"
            data-sheet=${info?.type ?? undefined}
            data-size=${tier || (wide ? "wide" : undefined)}
            data-state=${info?.closing ? "closing" : undefined}
            ref=${ref}
            role=${beside ? "region" : "dialog"}
            aria-modal=${beside ? undefined : "true"}
            aria-label=${title}
            tabindex="-1"
            onKeyDown=${scrollFromKeys}
        >
            <header class="sheet-head" data-part="sheet-head">
                <div class="grip" aria-hidden="true"></div>
                ${
                    onBack &&
                    html`<button class="icon-button sheet-back" onClick=${onBack} aria-label="Back">
                        <${Icon} name="back" size=${18} />
                    </button>`
                }
                ${eyebrow && html`<div class="sheet-eyebrow"><${Icon} name="grid" size=${13} /> ${eyebrow}</div>`}
                <h2>${title}</h2>
                ${actions}
                <button class="icon-button" onClick=${onClose} aria-label="Close">
                    <${Icon} name="close" />
                </button>
            </header>
            <div class="sheet-body" data-part="sheet-body">${children}</div>
            ${
                info?.navigation &&
                !BOTTOM_SHEETS.matches &&
                html`<footer class="navigation-keys">
                    <kbd>Esc</kbd> ${onBack ? "Go back" : "Close menu"}
                </footer>`
            }
        </section>
    </div>`;
}

/** What Tab reaches in `box`, in order. */
function tabStops(box) {
    const all = box.querySelectorAll(
        'a[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable="true"]',
    );

    return [...all].filter(
        (each) =>
            each.tabIndex >= 0 &&
            !each.disabled &&
            !each.closest("[inert]") &&
            (each.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) ??
                each.getClientRects().length > 0),
    );
}

// Tab stays in the dialog on top (a sheet, a menu, the Files tile or Browser panel over the app), as in a browser's own
// modal dialog: past its last control it goes round to the first, and from outside it goes in.
addEventListener("keydown", (event) => {
    if (
        event.key !== "Tab" ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
    ) {
        return;
    }

    const box = [...document.querySelectorAll('[aria-modal="true"]')]
        .filter((each) => !each.closest("[inert]"))
        .at(-1);

    if (!box) {
        return;
    }

    const active = document.activeElement;

    // Focus in a layer that comes after the dialog and is not one itself (PiP's window, or the drawer, over a covering
    // Files tile or Browser panel) is above it: Tab moves there, as before.
    if (
        active !== null &&
        !box.contains(active) &&
        box.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING
    ) {
        return;
    }

    const stops = tabStops(box);
    const toward = event.shiftKey
        ? Node.DOCUMENT_POSITION_PRECEDING
        : Node.DOCUMENT_POSITION_FOLLOWING;
    const more =
        box.contains(active) &&
        stops.some((each) => each !== active && active.compareDocumentPosition(each) & toward);

    if (!more) {
        event.preventDefault();
        (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
    }
});

/**
 * Where a menu opens from the control `selector` names: above it and aligned with it, or below it for a control near the
 * top of the screen, within what shows of the page (a phone's keyboard can cover it), and as tall as its rows need up to
 * a menu's height. Null, for the middle of the screen, when the control is gone or scrolled away, or has too little
 * room on either side.
 */
export function popAnchor(selector) {
    const rect = document.querySelector(selector)?.getBoundingClientRect();

    if (!rect || rect.width === 0) {
        return null;
    }

    const top = visualViewport?.offsetTop ?? 0;
    const bottom = top + (visualViewport?.height ?? innerHeight);

    // Scrolled away above. One under a phone's keyboard opens from the keyboard's top edge.
    if (rect.bottom < top) {
        return null;
    }

    const width = Math.min(420, innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, innerWidth - width - 8));
    const at = Math.min(rect.top, bottom - 8);
    const above = at - top - 14;

    if (above >= 220) {
        return { left, bottom: innerHeight - at + 6, width, height: Math.min(540, above) };
    }

    const below = bottom - rect.bottom - 14;

    return below >= 220 && rect.bottom <= bottom
        ? { left, top: rect.bottom + 6, width, height: Math.min(540, below), down: true }
        : null;
}

/** A model or branch picker. A phone keeps its keyboard down until the search field is tapped. */
export function usePicker(box, search, list, measure) {
    const [anchor, setAnchor] = useState(measure);

    useLayerViewport(box);
    useDragToClose(box, {
        dir: anchor?.down ? "up" : "down",
        onClose: closeSheet,
        enabled: BOTTOM_SHEETS.matches,
    });
    useEffect(() => {
        const place = () => setAnchor(measure?.() ?? null);

        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !event.defaultPrevented &&
                !store.state.launcher &&
                !store.state.auth &&
                !box.current?.closest("[inert]")
            ) {
                event.preventDefault();
                closeSheet();
            }
        };

        addEventListener("resize", place);
        visualViewport?.addEventListener("resize", place);
        visualViewport?.addEventListener("scroll", place);
        addEventListener("keydown", onKey);

        if (!box.current?.contains(document.activeElement)) {
            const field = matchMedia("(pointer: coarse)").matches ? null : search.current;

            (field ?? list.current)?.focus({ preventScroll: true });
        }

        return () => {
            removeEventListener("resize", place);
            visualViewport?.removeEventListener("resize", place);
            visualViewport?.removeEventListener("scroll", place);
            removeEventListener("keydown", onKey);
        };
    }, [measure]);

    return anchor;
}

/** A `popAnchor` as a menu's style: nothing for the middle of the screen. */
export function anchorStyle(anchor) {
    if (!anchor) {
        return "";
    }

    const { left, top, bottom, width, height, down } = anchor;
    const position = down ? `top:${top}px` : `bottom:${bottom}px`;
    const room = innerHeight - (down ? top : bottom);
    const inset = down ? "safe-area-inset-bottom" : "safe-area-inset-top";

    return `left:${left}px;${position};width:${width}px;max-height:min(${height}px, calc(${room}px - env(${inset})))`;
}
