// Browser extension API constants, spec validation, error formatting, and icon/badge helpers.
import { parseKeys } from "../core/box-keys.js";
import { iconPath } from "../core/ui.js";

/**
 * The version of `pocket`. It goes up only when something extensions use changes in a way that breaks them; additions
 * keep it. The server's `web.api` is the same number: 2 since 0.19.0 (`extension-web.ts`).
 */
export const POCKET_API = 2;
/** The oldest version that browser modules can still be written for: they load. */
export const OLDEST_POCKET_API = 1;

/** What a browser module can add, each kept by its id. */
export const KINDS = [
    "rail",
    "menu",
    "launcher",
    "page",
    "sheet",
    "panel",
    "status",
    "topbar",
    "composerButton",
    "replyAction",
    "sessionChips",
    "sessionAction",
    "sessionFilter",
    "sessionSearch",
    "composerKey",
    "dictation",
    "speech",
    "fence",
    "mathInline",
    "surfaceComponent",
];
export const MARKDOWN_KINDS = new Set(["fence", "mathInline"]);
/** A surface component's type: `x.<module>.<Name>`. */
export const SURFACE_TYPE = /^x\.[a-z0-9-]{1,40}\.[A-Za-z][A-Za-z0-9]{0,39}$/;
export const FENCE_LANG = /^[\w+#.-]{1,24}$/;
/** What a rail button, menu row, launcher action, or status item can open: one of the module's own. */
export const OPENS = ["page", "sheet", "panel"];
/** The event core sends a module's tabs when the owner changes its settings (`app.setExtensionSettings`). */
export const SETTINGS_EVENT = "pocket:settings";
/** The most text `pocket.insertText` puts into the message box at once, and `pocket.pip.ask` gives PiP. */
export const INSERT_MAX = 100_000;
/** The most of a message's text `pocket.messages` gives, and the most messages in a page. */
export const MESSAGE_TEXT = 1000;
export const MESSAGES_MAX = 200;
/** A status item's tones, as the line's own items show them. */
export const TONES = new Set(["warn", "error", "muted"]);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

export const isId = (value) => typeof value === "string" && ID.test(value);
export const LEVELS = new Set(["info", "warning", "error"]);

/** What was thrown, as text for a notice or an error box: an Error's message, a string, or a word that it gave none. */
export function reason(error) {
    let text = "";

    try {
        if (error instanceof Error) {
            text = error.message || error.name;
        } else if (typeof error?.message === "string") {
            text = error.message;
        } else if (error !== undefined && error !== null) {
            text = String(error);
        }
    } catch {
        text = "";
    }

    return text.trim() === "" ? "it gave no reason" : text;
}

/** A copy of what a module gives to add, once it holds: read once, so what is checked is what is kept. */
export function specOf(kind, spec, module) {
    if (typeof spec !== "object" || spec === null) {
        throw new Error(`pocket.${kind}: give it an object`);
    }

    const copy = { ...spec };

    check(kind, copy, module);

    return copy;
}

/** What each kind needs besides its `id`, and the one thing it does when used, if it is used. */
export function check(kind, spec, module) {
    const name = `pocket.${kind}`;

    if (!isId(spec.id)) {
        throw new Error(`${name}: an id is up to 64 letters, digits, and . _ : -`);
    }

    if (kind === "fence") {
        if (
            !Array.isArray(spec.langs) ||
            spec.langs.length === 0 ||
            !spec.langs.every((lang) => typeof lang === "string" && FENCE_LANG.test(lang))
        ) {
            throw new Error(
                `${name} ${spec.id}: langs is a non-empty list of code fence languages`,
            );
        }

        if (typeof spec.component !== "function") {
            throw new Error(`${name} ${spec.id}: give it a component to show`);
        }

        return;
    }

    if (kind === "surfaceComponent") {
        if (typeof spec.type !== "string" || !SURFACE_TYPE.test(spec.type)) {
            throw new Error(`${name}: type is x.<module>.<Name>, as the server registered it`);
        }

        if (!spec.type.startsWith(`x.${module}.`)) {
            throw new Error(`${name}: type is x.${module}.<Name>: this module's name, then a name`);
        }

        if (typeof spec.render !== "function") {
            throw new Error(`${name} ${spec.id}: give it a render function`);
        }

        return;
    }

    if (kind === "mathInline") {
        if (typeof spec.mount !== "function") {
            throw new Error(`${name} ${spec.id}: give it a mount function`);
        }

        return;
    }

    // Chips on session rows and words for the session search are only a function the session list calls.
    const reads = { sessionChips: "chips", sessionSearch: "words" }[kind];

    if (reads !== undefined) {
        if (typeof spec[reads] !== "function") {
            throw new Error(`${name} ${spec.id}: give it a ${reads} function`);
        }

        return;
    }

    const text = (field) => {
        if (typeof spec[field] !== "string" || spec[field].trim() === "") {
            throw new Error(`${name} ${spec.id}: give it a ${field}`);
        }
    };

    // A recognizer for the mic: a label for its tooltip, and a function that makes one recognizer per dictation.
    if (kind === "dictation") {
        text("label");

        if (typeof spec.recognition !== "function") {
            throw new Error(
                `${name} ${spec.id}: give it a recognition function, which makes a recognizer`,
            );
        }

        return;
    }

    // Speech output for Assistant mode: a label, `speak(text, { signal, onlevel })`, and an optional `prepare(text)` hint.
    if (kind === "speech") {
        text("label");

        if (typeof spec.speak !== "function") {
            throw new Error(`${name} ${spec.id}: give it a speak function`);
        }

        if (spec.prepare !== undefined && typeof spec.prepare !== "function") {
            throw new Error(`${name} ${spec.id}: prepare must be a function`);
        }

        if (spec.unlock !== undefined && typeof spec.unlock !== "function") {
            throw new Error(`${name} ${spec.id}: unlock must be a function`);
        }

        return;
    }

    // A key in the message boxes: only a run, which gets the box.
    if (kind === "composerKey") {
        text("label");

        if (parseKeys(spec.keys) === null) {
            throw new Error(
                `${name} ${spec.id}: keys is a key such as "Ctrl+W" or "Alt+Backspace", or a list of up to 8`,
            );
        }

        if (typeof spec.run !== "function") {
            throw new Error(`${name} ${spec.id}: give it a run function, which gets the box`);
        }

        return;
    }

    if (
        ["rail", "page", "sheet", "panel", "topbar", "composerButton", "sessionFilter"].includes(
            kind,
        )
    ) {
        text("title");
    } else if (kind === "status") {
        text("text");
    } else {
        text("label");
    }

    // What the app's own screens draw must be what they expect: a wrong type would fail where no boundary catches it.
    for (const field of [
        "hint",
        "detail",
        "icon",
        "iconPath",
        "short",
        "before",
        "after",
        ...(kind === "status" ? ["title", "label"] : []),
    ]) {
        if (spec[field] !== undefined && typeof spec[field] !== "string") {
            throw new Error(`${name} ${spec.id}: ${field} is text`);
        }
    }

    if (
        spec.badge !== undefined &&
        spec.badge !== null &&
        spec.badge !== false &&
        typeof spec.badge !== "string" &&
        typeof spec.badge !== "number"
    ) {
        throw new Error(`${name} ${spec.id}: a badge is a number or short text`);
    }

    if (
        spec.keywords !== undefined &&
        !(Array.isArray(spec.keywords) && spec.keywords.every((each) => typeof each === "string"))
    ) {
        throw new Error(`${name} ${spec.id}: keywords are a list of words`);
    }

    if (kind === "menu" && spec.group !== undefined && !["app", "session"].includes(spec.group)) {
        throw new Error(`${name} ${spec.id}: group is "app" or "session"`);
    }

    if (spec.before !== undefined && spec.after !== undefined) {
        throw new Error(`${name} ${spec.id}: give before or after, not both`);
    }

    if (spec.tone !== undefined && !TONES.has(spec.tone)) {
        throw new Error(`${name} ${spec.id}: tone is "warn", "error", or "muted"`);
    }

    // A page can keep Esc and sideways swipes for itself; a sheet can be wide or act as the module's settings view; a panel can be wide.
    const flags =
        { page: ["escape", "swipe"], sheet: ["wide", "settings"], panel: ["wide"] }[kind] ?? [];

    for (const field of flags) {
        if (spec[field] !== undefined && typeof spec[field] !== "boolean") {
            throw new Error(`${name} ${spec.id}: ${field} is true or false`);
        }
    }

    if (kind === "page" || kind === "sheet" || kind === "panel") {
        if (typeof spec.component !== "function") {
            throw new Error(`${name} ${spec.id}: give it a component to show`);
        }

        return;
    }

    const does = [...OPENS, "run"].filter((field) => spec[field] !== undefined);

    // A status item may only show; the others do one thing.
    if (
        does.length > 1 ||
        (does.length === 0 && kind !== "status") ||
        (spec.run !== undefined && typeof spec.run !== "function")
    ) {
        throw new Error(
            `${name} ${spec.id}: say what it does: page, sheet, panel, or a run function`,
        );
    }

    // An action under an answer gets the answer: its run as an argument, its sheet as `reply`.
    if (kind === "replyAction" && spec.run === undefined && spec.sheet === undefined) {
        throw new Error(`${name} ${spec.id}: it does run or sheet, which get the answer`);
    }

    // An action on sessions gets their ids: its run as an argument, its sheet as `sessions`.
    if (kind === "sessionAction" && spec.run === undefined && spec.sheet === undefined) {
        throw new Error(`${name} ${spec.id}: it does run or sheet, which get the sessions`);
    }

    if (kind === "sessionAction" && spec.row !== undefined && typeof spec.row !== "boolean") {
        throw new Error(`${name} ${spec.id}: row is true or false`);
    }

    if (
        kind === "sessionFilter" &&
        spec.started !== undefined &&
        typeof spec.started !== "function"
    ) {
        throw new Error(`${name} ${spec.id}: started is a function`);
    }

    if (
        kind === "sessionFilter" &&
        spec.match !== undefined &&
        spec.match !== null &&
        typeof spec.match !== "function"
    ) {
        throw new Error(`${name} ${spec.id}: match is a function, or null while the filter is off`);
    }

    for (const field of OPENS) {
        if (spec[field] !== undefined && !isId(spec[field])) {
            throw new Error(`${name} ${spec.id}: ${field} is the id of one of its ${field}s`);
        }
    }
}

/** Two specs that would show the same: the same fields, each the very same value (missing and undefined match). */
export function sameSpec(a, b) {
    if (a === undefined || b === undefined) {
        return false;
    }

    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);

    return [...keys].every((key) => Object.is(a[key], b[key]));
}

/**
 * A route's path under the module's own address (`/api/x/<module>/`): no `.` or `..` parts, no address of its own (a

/** An extension's icon: its own path, one of the app's by name, or a square of four when it gave none it knows. */
export const pathOf = (spec) => spec.iconPath ?? (iconPath(spec.icon ?? "") || iconPath("grid"));

/** The most of a badge's text kept (its button shows less, cut with an ellipsis), for its button's label. */
const BADGE_TEXT = 24;

/** What tells the characters a reader sees as one (an emoji with its joiners, a letter with its accent), made once. */
const segmenter =
    typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : null;
/** How much of a badge's text is looked at: all that can show, and far more. */
const BADGE_HEAD = 1000;

/** The first `count` characters of `text` as a reader sees them, looking at its start only. */
export function firstCharacters(text, count) {
    const head = text.slice(0, BADGE_HEAD);
    const characters = [];

    for (const piece of segmenter === null ? head : segmenter.segment(head)) {
        characters.push(typeof piece === "string" ? piece : piece.segment);

        if (characters.length >= count) {
            break;
        }
    }

    return characters;
}

/** What each button's badge shows, worked out once for each version of the button: a draw that changes none reads it. */
const shownBadges = new WeakMap();

export function badgeFor(spec) {
    let shown = shownBadges.get(spec);

    if (shown === undefined) {
        shown = badgeOf(spec.badge);
        shownBadges.set(spec, shown);
    }

    return shown;
}

/**
 * A rail button's badge as it shows: as the app's own counts, none at 0 and "99+" above 99 (Infinity too); NaN and
 * -Infinity show nothing, other numbers as they are; text, trimmed, with "" and "0" as nothing, and long text cut whole
 * characters at a time.
 */
export function badgeOf(badge) {
    if (typeof badge === "number") {
        if (Number.isNaN(badge) || badge === 0 || badge === -Infinity) {
            return "";
        }

        return badge > 99 ? "99+" : String(badge);
    }

    // Trimmed first, so spaces before it never hide or cut it; only then is its start looked at, which bounds the cost
    // of a huge one without changing what shows of one that fits.
    const text = typeof badge === "string" ? badge.trim() : "";

    if (text === "" || text === "0") {
        return "";
    }

    const characters = firstCharacters(text, BADGE_TEXT + 1);

    return characters.length > BADGE_TEXT || text.length > BADGE_HEAD
        ? `${characters.slice(0, BADGE_TEXT - 1).join("")}…`
        : text;
}
