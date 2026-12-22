// Core Preact primitives: htm binding, image/URL helpers, icons, layout/motion hooks, memo helpers, and small controls.

import htm from "htm";
import { Component, h } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { openSheet, store } from "./store.js";

// `this[0] = 3` stops htm from keeping the elements a template makes: a kept element keeps the app's tree it was first
// drawn in, and through the rows of the session list, every tree after it. Templates stay parsed once.
export const html = htm.bind(function () {
    this[0] = 3;

    return h.apply(null, arguments);
});

// ─── Images ──────────────────────────────────────────────────────────────────────

export const currentConversation = () => store.state.view.conversation?.id;

/** An image file on the server (absolute, `~/…`, or relative to the session's folder), shown through the app. */
export const fileUrl = (path, conversationId = currentConversation()) =>
    `/api/c/${conversationId}/file?path=${encodeURIComponent(path)}`;

/** A regular file saved to this device, with the same access checks as the file viewer. */
export const downloadUrl = (path, conversationId = currentConversation()) =>
    `/api/c/${conversationId}/download?path=${encodeURIComponent(path)}`;

/** The `index`th image stored in a message: a pasted image or one a tool returned. */
export const entryImageUrl = (entryId, index, conversationId = currentConversation()) =>
    `/api/c/${conversationId}/image/${entryId}/${index}`;

/** Attached types that go to a model that takes images, up to this size (`model-images.ts`). */
const MODEL_IMAGE_TYPES = new Set([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/heic",
    "image/heif",
    "image/heic-sequence",
]);
const MAX_MODEL_IMAGE = 5 * 1024 * 1024;
/** Photos a browser cannot show: the server sends them to the model as JPEG. */
const HEIC_TYPES = new Set(["image/heic", "image/heif", "image/heic-sequence"]);

/**
 * A file named with `@` that can go to the model as an image, before the attached ones. It is not in the entry's `files`,
 * which lists only the text files sent along.
 */
const MENTIONED_IMAGE = /(?:^|[\s([{])@(?:"[^"\n]*|[^\s"]*)\.(?:png|jpe?g|gif|webp|heic|heif)\b/i;

/**
 * Where a sent attachment's thumbnail loads from, or null when it shows as a file chip. `files` are the message's
 * attachment lines (`{ path, mime, size, noted }`); `entry` the message, with its text and how many images it stores
 * (`images`). A HEIC or HEIF photo shows the JPEG the model got, the stored image in its place among the attached ones.
 * Only when that place is sure: its line says it was converted, no file sent by name can be an image, and every
 * attached image is stored, so a failed one cannot shift another into its place.
 */
export function attachedPictureSrc(file, files, entry, conversationId) {
    if (!file.path || !file.mime.startsWith("image/")) {
        return null;
    }

    if (!HEIC_TYPES.has(file.mime)) {
        return fileUrl(file.path, conversationId);
    }

    const sent = files.filter(
        (each) => MODEL_IMAGE_TYPES.has(each.mime) && each.size <= MAX_MODEL_IMAGE,
    );
    const mentioned = MENTIONED_IMAGE.test(entry.text ?? "");

    if (!file.noted || mentioned || (entry.images ?? 0) !== sent.length) {
        return null;
    }

    return entryImageUrl(entry.id, sent.indexOf(file), conversationId);
}

/** Where the browser loads `![alt](src)` from. Web and data URLs stay; paths and file:// URLs point at the server. */
export function imageSource(src, conversationId) {
    const value = String(src ?? "").trim();

    if (value === "" || conversationId === undefined || conversationId === null) {
        return value;
    }

    if (value.startsWith("/api/") || value.startsWith("/a/")) {
        return value;
    }

    const file = /^file:\/\//i.test(value);
    // A Windows path (C:\shot.png) is not a URL scheme.
    const drive = /^[a-z]:[\\/]/i.test(value);

    if (!file && !drive && /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) {
        return value;
    }

    // file:///C:/shot.png names C:/shot.png.
    let path = file
        ? value.replace(/^file:\/\/(localhost)?/i, "").replace(/^\/([a-z]:)/i, "$1")
        : value;

    try {
        path = decodeURIComponent(path);
    } catch {
        // keep it as written
    }

    return fileUrl(path, conversationId);
}

/** A tappable image thumbnail that opens full screen, or a chip when the image cannot load. */
export function Thumb({ src, alt = "image", size }) {
    const [state, setState] = useState("loading");

    if (state === "broken") {
        return html`<span class="chip" title="This image could not be loaded">🖼 ${alt}</span>`;
    }

    return html`<button
        class="thumb"
        type="button"
        onClick=${() => openSheet({ type: "image", src, alt })}
    >
        <img
            src=${src}
            alt=${alt}
            loading="lazy"
            decoding="async"
            style=${state === "loading" ? size : undefined}
            onLoad=${size && (() => setState("loaded"))}
            onError=${() => setState("broken")}
        />
    </button>`;
}

const ICONS = {
    menu: "M3 6h18M3 12h18M3 18h18",
    // PiP: a small orb with a glint.
    pip: "M12 20a8 8 0 100-16 8 8 0 000 16zM8.5 11a3.5 3.5 0 013.5-3.5",
    more: "M5 12h.01M12 12h.01M19 12h.01",
    // A page with lines of text: Plan, in the message box's ⋯ menu.
    plan: "M6 3h9l4 4v14H6zM9 12h7M9 16h5",
    close: "M6 6l12 12M18 6L6 18",
    reply: "M9 14L4 9l5-5M4 9h10a6 6 0 016 6v4",
    send: "M12 19V5M5 12l7-7 7 7",
    stop: "M7 7h10v10H7z",
    pause: "M8 5v14M16 5v14",
    play: "M7 5l12 7-12 7z",
    mic: "M12 3a3 3 0 00-3 3v6a3 3 0 006 0V6a3 3 0 00-3-3zM19 11a7 7 0 01-14 0M12 18v3",
    clip: "M21 11.5l-8.6 8.6a5 5 0 01-7.1-7.1l8.6-8.6a3.3 3.3 0 014.7 4.7l-8.6 8.6a1.7 1.7 0 01-2.4-2.4l7.9-7.9",
    plus: "M12 5v14M5 12h14",
    artifact: "M4 5h16v14H4zM4 9h16M8 5v4",
    trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
    folder: "M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z",
    file: "M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5",
    diff: "M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8zM14 3v5h5M9 11.5h6M12 8.5v6M9 17.5h6",
    back: "M15 18l-6-6 6-6",
    clock: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2",
    chevron: "M9 6l6 6-6 6",
    down: "M6 9l6 6 6-6",
    up: "M12 19V5M5 12l7-7 7 7",
    download: "M12 4v11M7 10l5 5 5-5M5 20h14",
    eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 100-6 3 3 0 000 6z",
    search: "M11 18a7 7 0 100-14 7 7 0 000 14zM21 21l-4.3-4.3",
    shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z",
    external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5",
    key: "M15 7a4 4 0 11-3.9 4.9L3 20v-3h3v-3h3l1.1-1.1A4 4 0 0115 7z",
    users: "M16 20v-1a4 4 0 00-4-4H6a4 4 0 00-4 4v1M9 11a4 4 0 100-8 4 4 0 000 8zM22 20v-1a4 4 0 00-3-3.9M16 3.1a4 4 0 010 7.8",
    sparkle: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
    chat: "M21 12a8 8 0 01-11.6 7.1L4 20l1-4.6A8 8 0 1121 12z",
    fork: "M6 3v12M18 9a3 3 0 100-6 3 3 0 000 6zM6 21a3 3 0 100-6 3 3 0 000 6zM18 9a9 9 0 01-9 9",
    command: "M9 6a3 3 0 10-3 3h12a3 3 0 10-3-3v12a3 3 0 103-3H6a3 3 0 103 3z",
    sidebar: "M4 4h16v16H4zM9 4v16",
    tiles: "M3 5h12v14H3zM17 5h4v6h-4zM17 13h4v6h-4z",
    grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
    pin: "M9 4h6M10 4v6l-3 4h10l-3-4V4M12 14v6",
    star: "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z",
    palette:
        "M12 3a9 9 0 100 18c1 0 1.5-.8 1.5-1.5 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.8.7-1.5 1.5-1.5H16a5 5 0 005-5c0-4.4-4-7.8-9-7.8zM7.5 12.5h.01M9.5 8h.01M14.5 8h.01M17 11.5h.01",
    pulse: "M3 12h4l2-6 4 12 2-6h6",
    keyboard: "M3 6h18v12H3zM7 10h.01M11 10h.01M15 10h.01M7 14h10",
    swatch: "M4 4h7v16H4zM11 9l6-4 3 5-9 6M11 16h9v4h-9",
    home: "M3 11l9-7 9 7M5 10v10h14V10",
    archive: "M3 4h18v4H3zM5 8v12h14V8M10 12h4",
    unarchive: "M3 4h18v4H3zM5 8v12h14V8M12 18v-6M9 15l3-3 3 3",
    unread: "M3 6h18v12H3zM3 7l9 5 9-5M20.5 3.5h.01",
    check: "M5 12l5 5L20 7",
    logout: "M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10",
    globe: "M12 21a9 9 0 100-18 9 9 0 000 18zM3.5 9h17M3.5 15h17M12 3a14 14 0 010 18M12 3a14 14 0 000 18",
    reload: "M20 12a8 8 0 11-2.3-5.7M20 4v5h-5",
    copy: "M9 9h10a1 1 0 011 1v10a1 1 0 01-1 1H9a1 1 0 01-1-1V10a1 1 0 011-1zM5 15H4a1 1 0 01-1-1V4a1 1 0 011-1h10a1 1 0 011 1v1",
    undo: "M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-4",
    phone: "M8 3h8a1 1 0 011 1v16a1 1 0 01-1 1H8a1 1 0 01-1-1V4a1 1 0 011-1zM11 18h2",
    tablet: "M5 4h14a1 1 0 011 1v14a1 1 0 01-1 1H5a1 1 0 01-1-1V5a1 1 0 011-1zM11 17h2",
    monitor: "M3 4h18v12H3zM8 20h8M12 16v4",
    terminal: "M4 5h16v14H4zM8 10l2 2-2 2M12 14h4",
    fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
    // Compact: two rules, and what is between them pressed toward the middle.
    compact: "M4 3h16M4 21h16M12 6v5M9 8l3 3 3-3M12 18v-5M9 16l3-3 3 3",
    // Fold all folders: two chevrons pointing toward the middle.
    collapse: "M7 20l5-5 5 5M7 4l5 5 5-5",
    // Settings: three horizontal sliders.
    sliders: "M4 6h5M13 6h7M9 4v4M4 12h11M19 12h1M15 10v4M4 18h3M11 18h9M7 16v4",
    // Taking turns: a steering wheel.
    wheel: "M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18zM12 10a2 2 0 1 0 0 4 2 2 0 1 0 0-4zM3.3 11.2l6.7.6M20.7 11.2l-6.7.6M12 14v6.9",
};

/** How far each key scrolls a sheet's body, by its height. */
const SCROLL_KEYS = {
    ArrowDown: 0.1,
    ArrowUp: -0.1,
    PageDown: 0.9,
    PageUp: -0.9,
    " ": 0.9,
    End: 1e6,
    Home: -1e6,
};

/**
 * The keys that scroll a page scroll a sheet focused as a whole (as it is when it opens), when its body holds nothing to
 * focus: a sheet only read, such as Keyboard shortcuts. One with controls keeps its keys (the menu's arrows).
 */
export function scrollFromKeys(event) {
    const share = SCROLL_KEYS[event.key];
    const body = event.currentTarget.querySelector(":scope > .sheet-body");

    if (
        share === undefined ||
        event.defaultPrevented ||
        event.target !== event.currentTarget ||
        !body ||
        body.querySelector("a[href], button, input, select, textarea, [tabindex]") ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
    ) {
        return;
    }

    event.preventDefault();
    body.scrollTop += (event.shiftKey && event.key === " " ? -1 : 1) * share * body.clientHeight;
}

/** An icon's SVG path, for marks drawn outside Preact (gestures.js); "" for a name that is not one of the icons. */
export const iconPath = (name) =>
    typeof name === "string" && Object.hasOwn(ICONS, name) ? ICONS[name] : "";

/** Text with the letters at `hits` (indexes) marked, as matches of what someone searched for. */
export function Marked({ text, hits }) {
    if (!hits || hits.length === 0) {
        return text;
    }

    const set = new Set(hits);
    const parts = [];
    let run = "";
    let lit = false;

    for (let index = 0; index < text.length; index++) {
        const on = set.has(index);

        if (on !== lit && run !== "") {
            parts.push(lit ? html`<mark>${run}</mark>` : run);
            run = "";
        }

        lit = on;
        run += text[index];
    }

    if (run !== "") {
        parts.push(lit ? html`<mark>${run}</mark>` : run);
    }

    return parts;
}

/** One of the app's icons by `name`, or any 24×24 stroked path as `path` (extensions' own icons). */
export function Icon({ name, path, size = 20, class: className = "", stroke = 2, part }) {
    return html`<svg
        class=${`icon ${className}`}
        data-part=${part}
        width=${size}
        height=${size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width=${stroke}
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
    >
        <path d=${typeof path === "string" ? path : iconPath(name)} />
    </svg>`;
}

/**
 * The app's loaders, after Omarchy's: a quadrant block that steps around a square like a terminal spinner, and a flat
 * bar that eases toward 70% the way Omarchy's boot screen does while it waits.
 */
export function Spinner({ label = "Working", hidden = false }) {
    // Hidden from screen readers beside words that say the same.
    return hidden
        ? html`<span class="spinner" aria-hidden="true"></span>`
        : html`<span class="spinner" role="img" aria-label=${label}></span>`;
}

/** A spinner with a short line about what is loading, for sheets and panels. */
export function Loader({ label = "Loading" }) {
    return html`<div class="loader" role="status">
        <${Spinner} label=${label} />
        <span>${label}…</span>
    </div>`;
}

/** The full-screen loader: π over Omarchy's boot bar, and what is happening under it. */
export function Boot({ caption = "starting", detail = "", inline = false }) {
    return html`<div
        class=${`boot ${inline ? "inline" : ""}`}
        data-part="boot"
        role="status"
        aria-live="polite"
    >
        <div class="boot-mark" data-part="brand-mark" aria-hidden="true">π</div>
        <div class="boot-bar" aria-hidden="true"><span></span></div>
        <div class="boot-caption">${caption}</div>
        ${detail && html`<div class="boot-detail">${detail}</div>`}
    </div>`;
}

/** The element each edge was last published from (`useEdge`): one replacing another is not undone as the old goes. */
const edges = new Map();

/**
 * A ref that keeps `name` (a CSS variable on the page's root) at where its element reaches, `measure(rect)` px, as it
 * or the window resizes; unset while the element is hidden or gone. PiP's window keeps clear of the session's top bar
 * with it (`--topbar-h`).
 */
export function useEdge(name, measure) {
    const [ref] = useState(() => {
        let stop = null;

        const publish = (element) => {
            const root = document.documentElement;

            const update = () => {
                // Another element took the name since (a frame queued before this one went): it says, not this one.
                if (edges.get(name) !== element) {
                    return;
                }

                const rect = element.getBoundingClientRect();

                if (rect.height === 0) {
                    root.style.removeProperty(name);
                } else {
                    root.style.setProperty(name, `${Math.max(0, Math.round(measure(rect)))}px`);
                }
            };

            // Its first measure too, once the page is laid out and before it paints: measured as it mounts, it would lay
            // out the page in the middle of a draw.
            const observer = new ResizeObserver(update);
            // A pane popping in (`popin` scales it) moves the element without resizing it: measured again as an
            // animation around it ends. Not for the others (a row that rose in, a group that unrolled).
            let frame = 0;

            const settled = (event) => {
                if (!(event.target instanceof Node) || !event.target.contains(element)) {
                    return;
                }

                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(update);
            };

            edges.set(name, element);
            observer.observe(element);
            addEventListener("resize", update);
            document.addEventListener("animationend", settled);

            return () => {
                observer.disconnect();
                removeEventListener("resize", update);
                document.removeEventListener("animationend", settled);
                cancelAnimationFrame(frame);

                if (edges.get(name) === element) {
                    edges.delete(name);
                    root.style.removeProperty(name);
                }
            };
        };

        return (element) => {
            stop?.();
            stop = element ? publish(element) : null;
        };
    });

    return ref;
}

/**
 * Say where a scroller has more than it shows: `data-more` is "up", "down", or "both" while it can scroll that way, and
 * gone while everything shows. The stylesheet fades that edge, so a list whose scrollbar is hidden still says it
 * scrolls. It follows scrolling, the scroller's size, and what is added to it or taken away. Returns a ref callback:
 * give it to the scroller as its `ref`.
 */
export function useScrollMore() {
    const [ref] = useState(() => {
        let stop = null;

        const watch = (element) => {
            let frame = 0;

            const update = () => {
                frame = 0;
                const up = element.scrollTop > 1;
                const down = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
                const more = up && down ? "both" : up ? "up" : down ? "down" : null;

                if (more === null) {
                    element.removeAttribute("data-more");
                } else if (element.dataset.more !== more) {
                    element.dataset.more = more;
                }
            };

            const later = () => {
                frame ||= requestAnimationFrame(update);
            };

            const sizes = new ResizeObserver(later);
            const content = new MutationObserver(later);

            sizes.observe(element);
            content.observe(element, { childList: true, subtree: true });
            element.addEventListener("scroll", later, { passive: true });
            later();

            return () => {
                cancelAnimationFrame(frame);
                sizes.disconnect();
                content.disconnect();
                element.removeEventListener("scroll", later);
            };
        };

        return (element) => {
            stop?.();
            stop = element ? watch(element) : null;
        };
    });

    return ref;
}

/**
 * Keep showing a value for `ms` after it goes away (null or undefined), so what it shows can animate out. Returns the
 * value to show and whether it is leaving.
 */
export function usePresence(value, ms = 200) {
    const [kept, setKept] = useState(value ?? null);
    const [leaving, setLeaving] = useState(false);
    const timer = useRef(0);

    useEffect(() => {
        clearTimeout(timer.current);

        if (value !== null && value !== undefined) {
            setKept(value);
            setLeaving(false);
        } else if (kept !== null) {
            if (document.documentElement.dataset.motion === "reduced") {
                setKept(null);

                return;
            }

            setLeaving(true);
            timer.current = setTimeout(() => {
                setKept(null);
                setLeaving(false);
            }, ms);
        }
    }, [value]);
    useEffect(() => () => clearTimeout(timer.current), []);

    return value !== null && value !== undefined
        ? [value, false]
        : [kept, leaving || kept !== null];
}

/**
 * Where a sliding indicator goes: the offset and size of the element matching `selector` inside `ref`. null when there
 * is none, or it is in a folded group. `instant` is true the first time it shows, so it appears in place instead of
 * sliding in from the top. `key` says which element is selected: it is measured again when `key` changes, and when the
 * list resizes or settles, not after every render. Measured after every render, each copy of the list laid the page out
 * early, and Back to the list on a phone froze the longer for it.
 */
export function useSlide(ref, selector, axis = "y", key = undefined) {
    const [box, setBox] = useState(null);
    const hidden = useRef(true);

    const measure = () => {
        const target = ref.current?.querySelector(selector);
        const next =
            target && !target.closest(".closed")
                ? axis === "y"
                    ? { at: target.offsetTop, size: target.offsetHeight }
                    : { at: target.offsetLeft, size: target.offsetWidth }
                : null;

        setBox((box) => (next?.at === box?.at && next?.size === box?.size ? box : next));
    };

    useLayoutEffect(measure, [key]);
    // Rows move without a render while a group folds, or the window resizes: measure again when they settle.
    useEffect(() => {
        const host = ref.current;

        if (!host) {
            return;
        }

        const settle = (event) => event.target !== host && measure();
        // A theme's stylesheets can move the element without resizing the list.
        const again = () => measure();

        host.addEventListener("transitionend", settle);
        document.addEventListener("pocket:theme", again);
        const observer =
            typeof ResizeObserver === "function" ? new ResizeObserver(() => measure()) : null;

        observer?.observe(host);

        return () => {
            host.removeEventListener("transitionend", settle);
            document.removeEventListener("pocket:theme", again);
            observer?.disconnect();
        };
    }, [ref.current]);
    const instant = hidden.current;

    useEffect(() => {
        hidden.current = box === null;
    });

    return box === null ? null : { ...box, instant };
}

/** The bar a `useSlide` box draws. */
export function Slide({ box, axis = "y" }) {
    if (!box) {
        return null;
    }

    const style =
        axis === "y"
            ? `transform:translateY(${box.at}px);height:${box.size}px`
            : `transform:translateX(${box.at}px);width:${box.size}px`;

    return html`<span
        class=${`slide-${axis} ${box.instant ? "instant" : ""}`}
        data-part="segment-thumb"
        style=${style}
        aria-hidden="true"
    ></span>`;
}

/**
 * Which side of the screen an element stands on, `left` or `right`, as it is laid out now: a theme may move the sidebar
 * or the drawer to the right, and what is dragged by its edge must follow. Looked at again as the window resizes and
 * when a theme's stylesheets load (`pocket:theme`, from `theme.js`). `of` gives the element from the ref's.
 */
export function useSide(ref, of = (element) => element) {
    const [side, setSide] = useState("left");
    const look = useRef(null);

    const watched = useRef(null);
    const watcher = useRef(null);

    look.current = () => {
        const element = ref.current && of(ref.current);
        const box = element?.getBoundingClientRect();

        if (box && box.width > 0) {
            setSide(box.left + box.width / 2 > innerWidth / 2 ? "right" : "left");
        }
    };

    // Measured when the browser lays the element out anyway, before the frame is painted: as it comes, shows, or changes
    // size (a ResizeObserver says so). Measured after each draw instead, it laid the whole page out early, and opening a
    // session froze the longer for it on a phone.
    useLayoutEffect(() => {
        const element = ref.current && of(ref.current);

        if (element === watched.current) {
            return;
        }

        watched.current = element;
        watcher.current ??= new ResizeObserver(() => look.current());
        watcher.current.disconnect();

        if (element) {
            watcher.current.observe(element);
        }
    });
    // And when the window or the theme changes, which can move it without resizing it.
    useLayoutEffect(() => {
        const again = () => look.current();

        addEventListener("resize", again);
        document.addEventListener("pocket:theme", again);

        return () => {
            removeEventListener("resize", again);
            document.removeEventListener("pocket:theme", again);
            watcher.current?.disconnect();
        };
    }, []);

    return side;
}

/** How far the pointer goes before a press on an edge is a drag: a double click on it stays a double click. */
const DRAG_SLOP = 3;

/**
 * Drag an edge to resize a window (the sidebar, the Files tile, the Browser panel), from the edge's `pointerdown`. As the
 * pointer moves, `widthAt(event)` gives the width, set as the window's own `property` (`width`, `flex-basis`) and nothing
 * else: a variable on the page's root restyled every element at each move, the session list's hundreds of rows too. A
 * layer over the page shows the cursor and keeps what is under the pointer from hovering or selecting. Once the pointer
 * lets go, `done(width)` keeps the width, and the window's own value goes.
 */
export function dragWidth(event, { element, property, widthAt, done }) {
    const { clientX: x, clientY: y, pointerId } = event;
    let veil = null;
    let width = null;

    const move = (each) => {
        if (each.pointerId !== pointerId) {
            return;
        }

        // Let go where the page did not hear it (another window, outside the page): the drag ends.
        if (each.buttons === 0) {
            stop();

            return;
        }

        if (veil === null) {
            if (Math.hypot(each.clientX - x, each.clientY - y) < DRAG_SLOP) {
                return;
            }

            veil = document.createElement("div");
            veil.className = "resize-veil";
            document.body.append(veil);
            element.classList.add("resizing");
            getSelection()?.removeAllRanges();
        }

        width = widthAt(each);
        element.style.setProperty(property, `${width}px`);
    };

    const stop = () => {
        removeEventListener("pointermove", move);
        removeEventListener("pointerup", stop);
        removeEventListener("pointercancel", stop);
        removeEventListener("blur", stop);

        if (veil === null) {
            return;
        }

        veil.remove();
        element.classList.remove("resizing");
        done(width);
        element.style.removeProperty(property);
    };

    addEventListener("pointermove", move);
    addEventListener("pointerup", stop);
    addEventListener("pointercancel", stop);
    addEventListener("blur", stop);
}

/**
 * A rail button's state for themes (`data-state`): `open` while what it opens shows, `busy` while it counts work that
 * goes on; both, or neither (undefined).
 */
export const railState = (open, busy = false) =>
    [open && "open", busy && "busy"].filter(Boolean).join(" ") || undefined;

/** Keys as they are on this device: ⌘ on Apple keyboards, Ctrl elsewhere. */
export const APPLE = /Mac|iPhone|iPad/.test(navigator.platform ?? "");

const MOD = APPLE ? "⌘" : "Ctrl";

/** A keyboard shortcut as key caps: `Keys keys="Mod K"`. */
export function Keys({ keys }) {
    return keys.split(" ").map((key) => html`<kbd>${key === "Mod" ? MOD : key}</kbd>`);
}

/**
 * Something inside failed to render: show nothing there instead of taking the whole app down. A new `reset` value (the
 * sheet opened again) tries again.
 */
export class Boundary extends Component {
    state = { failed: false };

    componentDidCatch(error) {
        console.error(error);
        this.setState({ failed: true });
    }

    componentDidUpdate(previous) {
        if (this.state.failed && previous.reset !== this.props.reset) {
            this.setState({ failed: false });
        }
    }

    render({ children }, { failed }) {
        return failed ? null : children;
    }
}

/**
 * Whether the store changed in none of `keys` between two states. A change to nothing at all is a change:
 * `store.set({})` draws everything again (a media query that changed, say).
 */
function quietFor(keys, before, after) {
    if (before === after) {
        return false;
    }

    let changed = false;

    for (const key in after) {
        if (before[key] !== after[key]) {
            if (keys.has(key)) {
                return false;
            }

            changed = true;
        }
    }

    for (const key in before) {
        if (!(key in after)) {
            return false;
        }
    }

    return changed;
}

const sameProps = (a, b) =>
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((key) => Object.is(a[key], b[key]));

class DrawnFor extends Component {
    shouldComponentUpdate(next) {
        return !(
            next.component === this.props.component &&
            quietFor(next.keys, this.props.state, next.state) &&
            sameProps(this.props.props, next.props)
        );
    }

    render({ component, props }) {
        return h(component, props);
    }
}

/**
 * `component`, drawn again only when the store changes in one of `keys`, its props change, or `store.set({})` asks
 * everything to draw again: for big parts that read little of the store, such as the session list. `keys` must name
 * every key of the store it reads as it draws, and every key the functions it calls read (`prefs()` reads
 * `appearance`, `canSteer()` reads `me`): a key left out shows stale data. What it reads only in an event handler
 * does not count. Its own state draws it again as usual.
 */
export function drawnFor(keys, component) {
    const set = new Set(keys);
    const Wrapped = (props) => h(DrawnFor, { component, props, keys: set, state: store.state });

    Wrapped.displayName = component.name;

    return Wrapped;
}

/**
 * `component`, drawn again only when its props change (each compared with `Object.is`) or its own state does. It must
 * read nothing else as it draws, such as `store.state`: what it needs comes as props. `ignored` names props it reads
 * only as it mounts, whose change alone does not draw it again. One component around it, not two: the session list
 * makes one for each of its hundreds of rows.
 */
export function memo(component, ignored = []) {
    class Memo extends Component {
        // Without making arrays: the session list asks this of each of its rows at every draw.
        shouldComponentUpdate(next) {
            let count = 0;

            for (const key in next) {
                count++;

                if (!Object.is(this.props[key], next[key]) && !ignored.includes(key)) {
                    return true;
                }
            }

            for (const key in this.props) {
                count--;
            }

            return count !== 0;
        }

        render(props) {
            return h(component, props);
        }
    }

    Memo.displayName = component.name;

    return Memo;
}

export function focusLost() {
    const active = document.activeElement;

    return active === null || active === document.body || !active.isConnected;
}

/** An on and off switch, named for screen readers by `label`. */
export function Switch({ on, disabled, label, onChange }) {
    return html`<button
        type="button"
        role="switch"
        aria-checked=${on ? "true" : "false"}
        aria-label=${label}
        aria-disabled=${disabled ? "true" : undefined}
        class=${`switch ${on ? "on" : ""}`}
        onClick=${disabled ? undefined : onChange}
    >
        <span></span>
    </button>`;
}

/** A row in a menu: a label, an optional hint on the right, and what a tap does. */
export function item(label, run, hint) {
    return html`<button class="list-item" onClick=${run}>
        <span>${label}</span>
        ${hint && html`<span class="muted small">${hint}</span>`}
    </button>`;
}

/** A place's tile: its icon, with a count or a dot, and its label. */
export function PlaceTile({ place }) {
    return html`<button
        type="button"
        class=${`place ${place.on ? "on" : ""}`}
        data-place=${place.id}
        aria-label=${place.count > 0 ? `${place.label}, ${place.count} ${place.counted ?? ""}`.trim() : place.badge ? `${place.label}, ${place.badge}` : place.dot ? `${place.label}, ${place.dotLabel ?? "a page open"}` : place.label}
        aria-pressed=${place.on === undefined ? undefined : place.on ? "true" : "false"}
        onClick=${place.run}
    >
        <span class="place-icon badge-host">
            <${Icon} name=${place.icon} path=${place.iconPath} size=${20} />
            ${place.count > 0 && html`<span class="badge">${place.count}</span>`}
            ${place.badge && html`<span class="badge">${place.badge}</span>`}
            ${place.dot && html`<span class="browser-dot" aria-hidden="true"></span>`}
        </span>
        <span class="place-label">${place.label}</span>
    </button>`;
}
