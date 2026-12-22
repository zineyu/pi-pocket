// Pure helpers, constants, draft scroll-position tracking, and small composer buttons.
import { planAvailable } from "./commands.js";
import { mentionAt } from "../panels/files.js";
import { actions, attempt, canSteer, openSheet, store } from "../core/store.js";
import { fingerprint } from "../core/text-hash.js";
import { FROM } from "./bars.js";
import { onTheWay, PASTED } from "./drafts.js";
import { APPLE, html, Icon, modelLabel, shortModelName } from "../core/ui.js";

export const coarse = matchMedia("(pointer: coarse)").matches;
/** A session opened by Alt+Up/Down on an Apple keyboard does not automatically focus its message box. */
let openedByAlt = null;

export const openingByAlt = (id) => (openedByAlt = APPLE ? id : null);

export function wordHits(line, query) {
    const lower = line.toLowerCase();
    const hits = [];

    for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
        for (let at = lower.indexOf(word); at !== -1; at = lower.indexOf(word, at + word.length)) {
            for (let index = at; index < at + word.length; index++) {
                hits.push(index);
            }
        }
    }

    return hits;
}

/** Sent messages longer than this are not kept for ↑: a long paste would crowd out the rest. */
export const REMEMBER_CHARS = 20_000;
/** An @mention of a file (with a dot or a slash, unlike a person's name), for the Send files chip. */
export const MENTIONS_FILE = /(?:^|[\s([{])@(?:"[^"\n]+"|[^\s"]*[./][^\s"]*)/;
export const INLINE_KEY = "pocket.inlineFiles";

/**
 * The subagents a waiting message carries reports from (`extensions/subagents.ts`), as the server reads them from its
 * whole text: the queue gets only the start. Null for any other message, such as a person's, which has who sent it.
 */
export const queuedReports = (item) => item.reports ?? null;

/** What Interrupt does to a message waiting in the queue: the others there stay queued. */
export const QUEUED_INTERRUPT_HINT =
    "Stop the run now and send this; other queued messages stay queued.";

/**
 * Whether a queued message's Interrupt asks first: the first tap reads "Interrupt now?", a second within 4 s sends it.
 * Set to false to send it on the first tap.
 */
export const CONFIRM_INTERRUPT = true;

/** What kind of message waits for Pi: a steer, one queued for after its answer, a note, or subagents' reports. */
export function queuedMode(item) {
    const names = queuedReports(item);

    if (names) {
        return names.length === 1 ? "Report" : "Reports";
    }

    return item.mode === "steer" ? "Steer" : item.mode === "followUp" ? "Queue" : "Note";
}

/** What a waiting message says (its row names who sent it); subagents' reports say whose, as their text is long. */
export function queuedText(item) {
    // An input an extension presents: its label and summary, as the transcript shows it, never its body.
    if (typeof item.label === "string" && item.label !== "") {
        return html`<span class="presented-label">${item.label}</span>${
            typeof item.summary === "string" &&
            item.summary !== "" &&
            html`<span class="presented-summary"> · ${item.summary}</span>`
        }`;
    }

    const names = queuedReports(item);

    if (!names) {
        return (item.text ?? "").replace(FROM, "");
    }

    return `from ${names.join(", ")}, on ${names.length === 1 ? "its" : "their"} way to Pi`;
}

// A session switch replaces the textarea. Keep the last 32 positions in this tab, not copies of the drafts.
export let draftPositions = new Map();

addEventListener("pocket:signedOut", () => {
    draftPositions = null;
});

// Even if another tab sends and then types the same words, that is a new draft.
addEventListener("storage", ({ key }) => {
    const draft = key?.match(/:draft\.(\d+)$/);

    if (key === null) {
        draftPositions?.clear();
    } else if (draft) {
        draftPositions?.delete(Number(draft[1]));
    }
});

export function savePosition(id, element, top) {
    const { me } = store.state;

    if (!draftPositions || !me || !canSteer() || onTheWay.has(id)) {
        return;
    }

    const { value, selectionStart, selectionEnd, selectionDirection } = element;

    if (!value || (selectionStart === value.length && !top)) {
        return;
    }

    const range = [selectionStart, selectionEnd, selectionDirection];

    draftPositions.set(id, { me, what: fingerprint(value), range, top });

    if (draftPositions.size > 32) {
        draftPositions.delete(draftPositions.keys().next().value);
    }
}

export function restorePosition(id, element) {
    const saved = draftPositions?.get(id);

    draftPositions?.delete(id);

    // A change of account or role replaces `me`. An edit in another tab can replace the draft.
    if (
        saved &&
        saved.me === store.state.me &&
        !onTheWay.has(id) &&
        saved.what === fingerprint(element.value)
    ) {
        element.setSelectionRange(...saved.range);

        if (saved.top) {
            element.scrollTop = saved.top;
        }
    }
}

// File mentions on a quoted line do not count, even when the person typed the quote (`outsideQuotes`).
export const onQuoteLine = (text, at) =>
    /^ {0,3}>/.test(text.slice(text.slice(0, at).lastIndexOf("\n") + 1));

/** The file viewer's Mention adds a path after a selection, never in place of it. At an unsafe boundary, append. */
export function placeMention(draft, at, mention, blocks) {
    if (at === draft.length || /^[!/]/.test(draft)) {
        return null;
    }

    const left = draft.slice(0, at);
    const right = draft.slice(at);

    if (
        (/\S$/.test(left) && /^\S/.test(right)) ||
        onQuoteLine(draft, at) ||
        blocks.some((block) => at >= block.start && at <= block.end) ||
        mentionAt(draft, at)?.end > at ||
        [...draft.matchAll(PASTED)].some((m) => at > m.index && at < m.index + m[0].length)
    ) {
        return null;
    }

    // Mention already ends in a space. Reuse the one after the caret if there is one.
    const inserted = `${left}${/\S$/.test(left) ? " " : ""}${mention}`;

    return { text: inserted + right.replace(/^ /, ""), at: inserted.length };
}

export const getOpenedByAlt = () => openedByAlt;
export const clearOpenedByAlt = () => (openedByAlt = null);

/** Whether Plan shows in a session's message box: not in a subagent's. */
export const planShown = (view) => planAvailable() && view.conversation?.kind !== "subagent";

/** The browser sizes the message box to its text itself (`field-sizing` in style.css): nothing to measure. */
export const SIZES_ITSELF = globalThis.CSS?.supports?.("field-sizing", "content") ?? false;

/**
 * Browsers without `field-sizing` measure the text here. CSS limits the height to the room above the keyboard.
 */
export function fitBox(element) {
    if (!element || SIZES_ITSELF || !element.isConnected) {
        return;
    }

    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
}

/** A model's short name for the message box: "opus 4.5" for "Claude Opus 4.5". */
export const shortModel = (agent) => shortModelName(modelLabel(agent));

/** Stop the run: a square in the failure color. */
export function StopButton() {
    return html`<button
        class="stop-button"
        data-part="composer-button stop-button"
        aria-label="Stop"
        title="Stop (Esc twice). Queued messages are held until someone sends them"
        onClick=${() => attempt(actions.abort)}
    >
        <span class="stop-square" aria-hidden="true"></span>
    </button>`;
}

/**
 * Phones: the session's places (Files, Changes, the browser…) from beside the message box, where a thumb reaches; the
 * top bar's buttons are a stretch with one hand. A dot when the chat has news or a page is open.
 */
export function PlacesButton() {
    const { browser } = store.state;
    const news = browser?.open && browser.url !== "" && browser.url !== "about:blank";

    return html`<button
        class="icon-button places-button badge-host"
        data-part="composer-button"
        aria-label="Places: Files, Changes, Browser, and more"
        title="Places (or swipe up here)"
        onClick=${() => openSheet({ type: "places" })}
    >
        <${Icon} name="grid" />
        ${news && html`<span class="browser-dot" aria-hidden="true"></span>`}
    </button>`;
}
