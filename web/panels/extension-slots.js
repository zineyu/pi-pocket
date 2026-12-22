// Extension contributions to session rows, search filters, status/topbar/composer/reply slots, and slot arrangements.
import { canSteer, store } from "../core/store.js";
import { fromExtensions, SLOTS } from "./slots.js";
import { html, Icon, iconPath, PlaceTile } from "../core/ui.js";
import { badgeFor, firstCharacters, OPENS, pathOf } from "./extension-spec.js";
import {
    activate,
    added,
    closeOf,
    fail,
    getChipsRev,
    getOrder,
    getWordsRev,
    liveRecord,
    modules,
    opened,
    openExtPanel,
} from "./extension-state.js";

// ─── The session list ────────────────────────────────────────────────────────

/**
 * The most chips one module puts on a row (as many as Session tags allows a session; the row wraps them), the longest a
 * chip's text shows, and the most search words per session.
 */
const CHIPS_MAX = 10;
const CHIP_TEXT = 32;
const WORDS_MAX = 32;
const WORD_TEXT = 100;
/** The most filter buttons the search field holds, and the longest an action's label shows. */
const FILTERS_MAX = 3;
const ACTION_TEXT = 24;

/** What extensions see of a session: a frozen copy, made once for each version of the session the server sent. */
const infos = new WeakMap();

function sessionInfo(session) {
    let info = infos.get(session);

    if (info === undefined) {
        info = Object.freeze({
            id: session.id,
            title: session.title ?? "New session",
            cwd: session.cwd,
            archived: Boolean(session.archived),
            updatedAt: session.updatedAt,
        });
        infos.set(session, info);
    }

    return info;
}

/**
 * Call a function a module gave the session list, as the list draws. One that throws stops its module, after this draw:
 * the list draws without it.
 */
function drawCall(record, run, session, fallback, name) {
    if (!liveRecord(record)) {
        return fallback;
    }

    try {
        const value = run(sessionInfo(session));

        if (value && typeof value.then === "function") {
            // These readers run during rendering. Consume a rejected promise too, before stopping the module.
            Promise.resolve(value).catch(() => {});

            throw new Error(`${name} must return its value directly, not a promise`);
        }

        return value;
    } catch (error) {
        queueMicrotask(() => liveRecord(record) && fail(record, error, "failed"));

        return fallback;
    }
}

/** Text cut to `max` characters as a reader sees them, with "…". */
function cutText(text, max) {
    const characters = firstCharacters(text.trim(), max + 1);

    return characters.length > max
        ? `${characters.slice(0, max - 1).join("")}…`
        : characters.join("");
}

/** Chips stay valid until the server replaces the session or a module changes its `sessionChips`. */
const cachedChips = new WeakMap();

/**
 * The chips that extensions put on a session's row: `{ key, label, title, run, more }`, `run` only for one that does
 * something, `more` only for the "+N" that counts the chips past the limit.
 */
export function sessionChips(session) {
    const revision = getChipsRev();
    const cached = cachedChips.get(session);

    if (cached?.revision === revision) {
        return cached.chips;
    }

    const chips = added("sessionChips").flatMap(({ record, spec }) => {
        const chips = drawCall(record, spec.chips, session, [], "sessionChips.chips");

        if (!Array.isArray(chips)) {
            return [];
        }

        const valid = chips.filter(
            (chip) => typeof chip?.label === "string" && chip.label.trim() !== "",
        );
        const shown = valid.slice(0, CHIPS_MAX).map((chip, index) => ({
            key: `${record.module}:${spec.id}:${index}`,
            label: cutText(chip.label, CHIP_TEXT),
            title: typeof chip.title === "string" ? chip.title : chip.label,
            run:
                typeof chip.run === "function"
                    ? () => activate(record, { id: spec.id, run: chip.run })
                    : undefined,
        }));

        // Chips past the limit are counted, so the row never looks complete when it is not.
        if (valid.length > CHIPS_MAX) {
            const hidden = valid.slice(CHIPS_MAX);

            shown.push({
                key: `${record.module}:${spec.id}:more`,
                label: `+${hidden.length}`,
                title: hidden.map((chip) => chip.label.trim()).join(", "),
                run: undefined,
                more: true,
            });
        }

        return shown;
    });

    cachedChips.set(session, { revision, chips });

    return chips;
}

/** Words stay valid until the server replaces the session or a module changes its `sessionSearch`. */
const cachedWords = new WeakMap();

/** The words that extensions give a session for the session list's search and the launcher's, lowercased. */
export function sessionWords(session) {
    const revision = getWordsRev();
    const cached = cachedWords.get(session);

    if (cached?.revision === revision) {
        return cached.words;
    }

    const words = added("sessionSearch").flatMap(({ record, spec }) => {
        const words = drawCall(record, spec.words, session, [], "sessionSearch.words");

        return Array.isArray(words)
            ? words
                  .filter((word) => typeof word === "string" && word.trim() !== "")
                  .slice(0, WORDS_MAX)
                  .map((word) => word.trim().slice(0, WORD_TEXT).toLowerCase())
            : [];
    });

    cachedWords.set(session, { revision, words });

    return words;
}

/**
 * The actions extensions offer on sessions: `run(ids)` does the action on those sessions. `row` marks one that also
 * shows as a button on each row (`sessions.js`), with its icon, or the app's square of four when it gave none.
 */
export function sessionActions() {
    if (!canSteer()) {
        return [];
    }

    return added("sessionAction").map(({ record, spec }) => ({
        key: itemId(record, spec),
        label: cutText(spec.label, ACTION_TEXT),
        title: spec.label,
        module: record.title,
        row: spec.row === true,
        iconPath:
            spec.row === true || spec.icon !== undefined || spec.iconPath !== undefined
                ? pathOf(spec)
                : null,
        run: (ids) => {
            const sessions = Object.freeze([...ids]);

            activate(record, spec, spec.sheet === undefined ? sessions : { sessions }, true);
        },
    }));
}

/**
 * The filters extensions add beside the session search, the first few of them (the field keeps its room): a button
 * each, `on` while its `match` narrows the list.
 */
export function sessionFilters() {
    return added("sessionFilter")
        .slice(0, FILTERS_MAX)
        .map(({ record, spec }) => ({
            key: itemId(record, spec),
            title: spec.title,
            iconPath: pathOf(spec),
            badge: badgeFor(spec),
            on: typeof spec.match === "function",
            run: () => activate(record, spec, undefined, true),
        }));
}

/**
 * A person started a session with New in the session list: the filters that are on and have `started` get its id, so
 * that it meets them (Session tags gives it the chosen tags). One that fails says so in a notice.
 */
export function sessionStarted(id) {
    for (const { record, spec } of added("sessionFilter").slice(0, FILTERS_MAX)) {
        if (typeof spec.match === "function" && typeof spec.started === "function") {
            activate(record, { id: spec.id, run: spec.started }, id);
        }
    }
}

/** Whether every filter that is on keeps a session in the list; null while none is on. Only those with a button count. */
export function sessionFilterTest() {
    const on = added("sessionFilter")
        .slice(0, FILTERS_MAX)
        .filter(({ spec }) => typeof spec.match === "function");

    if (on.length === 0) {
        return null;
    }

    return (session) =>
        on.every(
            ({ record, spec }) =>
                drawCall(record, spec.match, session, true, "sessionFilter.match") === true,
        );
}

/** The longest a status item's text shows, in characters as a reader sees them: past it, cut with "…". */
const STATUS_TEXT = 40;
/** What each status item's text shows, worked out once for each version of it. */
const shownStatus = new WeakMap();

function statusText(spec) {
    let shown = shownStatus.get(spec);

    if (shown === undefined) {
        const cut = (text) => {
            const characters = firstCharacters(text.trim(), STATUS_TEXT + 1);

            return characters.length > STATUS_TEXT
                ? `${characters.slice(0, STATUS_TEXT - 1).join("")}…`
                : characters.join("");
        };

        shown = { text: cut(spec.text), short: spec.short === undefined ? "" : cut(spec.short) };
        shownStatus.set(spec, shown);
    }

    return shown;
}

/** A copy of what `pocket.arrange` was given, once it holds. */
export function arrangementOf(slot, arrangement) {
    if (!Object.hasOwn(SLOTS, slot)) {
        throw new Error(
            `pocket.arrange: ${JSON.stringify(slot)} is not a slot: give one of ${Object.keys(SLOTS).join(", ")}`,
        );
    }

    if (typeof arrangement !== "object" || arrangement === null) {
        throw new Error("pocket.arrange: give it an object with hide or order");
    }

    const ids = (field) => {
        const value = arrangement[field];

        if (value === undefined) {
            return [];
        }

        if (!Array.isArray(value) || !value.every((each) => typeof each === "string")) {
            throw new Error(`pocket.arrange: ${field} is a list of item ids, such as "core:files"`);
        }

        return [...value];
    };

    return { hide: ids("hide"), order: ids("order") };
}

/** An extension's item's name in its slot. */
export const itemId = (record, spec) => `ext:${record.module}:${spec.id}`;

/** A number for each version of a spec: an update makes a new one, so what draws only on a change draws it again. */
const revisions = new WeakMap();
let lastRevision = 0;

export function revisionOf(spec) {
    if (!revisions.has(spec)) {
        revisions.set(spec, ++lastRevision);
    }

    return revisions.get(spec);
}

/**
 * The status line's items that extensions added. One that opens or runs something is a button. A narrow line shows
 * each one's `short` form, after it gives up "1 here" and before the guard's word (`SHORTER`, status-line.js).
 */
function statusItems() {
    return added("status").map(({ record, spec }) => ({
        id: itemId(record, spec),
        label: spec.label ?? record.title,
        module: record.title,
        before: spec.before,
        after: spec.after,
        render: () => statusNode(record, spec),
        detail: () => spec.title ?? statusText(spec).text,
    }));
}

function statusNode(record, spec) {
    const { text, short } = statusText(spec);
    const acts = [...OPENS, "run"].some((field) => spec[field] !== undefined);
    const words =
        short === ""
            ? text
            : html`<span class="long">${text}</span><span class="short">${short}</span>`;
    const open = opened(record, spec);
    const toggles = spec.page !== undefined || spec.panel !== undefined;
    const toggle = () => (open ? closeOf(spec) : activate(record, spec));

    // One that acts is a button; a tap on it does not explain the line (status-line.js).
    return html`<${acts ? "button" : "span"}
        type=${acts ? "button" : undefined}
        class=${`ext-status ${spec.tone ?? ""} ${open ? "on" : ""}`}
        data-part="status-item"
        data-module=${record.module}
        title=${spec.title}
        aria-pressed=${toggles ? open : undefined}
        onClick=${acts ? toggle : undefined}
    >
        ${words}
    <//>`;
}

/**
 * The top bar's items that extensions added: a button for each panel, which toggles it, and each `pocket.topbar`
 * action. On a phone, and in a narrow pane, they go, as the Files button does: the places open the panels there.
 */
function topbarItems() {
    const panels = added("panel").map(({ record, spec }) => ({
        id: itemId(record, spec),
        label: spec.title,
        module: record.title,
        render: () => topbarButton(record, spec, { panel: spec.id }),
    }));
    const actions = added("topbar").map(({ record, spec }) => ({
        id: itemId(record, spec),
        label: spec.title,
        module: record.title,
        before: spec.before,
        after: spec.after,
        render: () => topbarButton(record, spec, spec),
    }));

    return [...panels, ...actions];
}

function topbarButton(record, spec, action) {
    const on = opened(record, action);
    const toggles = action.page !== undefined || action.panel !== undefined;
    const badge = badgeFor(spec);

    return html`<button
        class=${`icon-button badge-host top-toggle quiet-phone ext-top-button ${on ? "on" : ""}`}
        data-module=${record.module}
        aria-label=${badge === "" ? spec.title : `${spec.title}, ${badge}`}
        aria-pressed=${toggles ? on : undefined}
        title=${spec.title}
        onClick=${() => (on ? closeOf(action) : activate(record, action))}
    >
        <${Icon} path=${pathOf(spec)} size=${18} />
        ${badge !== "" && html`<span class="badge">${badge}</span>`}
    </button>`;
}

/** The places that extensions added: a tile for each panel. */
function placeItems() {
    return added("panel").map(({ record, spec }) => ({
        id: itemId(record, spec),
        label: spec.title,
        module: record.title,
        render: () =>
            html`<${PlaceTile}
                place=${{
                    id: itemId(record, spec),
                    label: spec.title,
                    iconPath: pathOf(spec),
                    badge: badgeFor(spec),
                    on: opened(record, { panel: spec.id }),
                    run: () => openExtPanel(record.module, spec.id),
                }}
            />`,
    }));
}

/** The buttons that extensions added to the message box's row, after the app's own on its left. In a box up to 480px wide
they fold into its ⋯ button (`fold`, `more`: `composer-more.js`). */
function composerItems() {
    return added("composerButton").map(({ record, spec }) => ({
        id: itemId(record, spec),
        label: spec.title,
        module: record.title,
        before: spec.before,
        after: spec.after,
        // In a box up to 480px wide, in the row's ⋯ menu (`composer-more.js`).
        fold: 1,
        more: () => ({
            name: spec.title,
            iconPath: pathOf(spec),
            on: opened(record, spec),
            badge: badgeFor(spec),
            run: () => (opened(record, spec) ? closeOf(spec) : activate(record, spec)),
        }),
        render: () => {
            const on = opened(record, spec);
            const badge = badgeFor(spec);

            return html`<button
                class=${`icon-button badge-host ext-composer-button ${on ? "on" : ""}`}
                data-part="composer-button"
                data-module=${record.module}
                aria-label=${badge === "" ? spec.title : `${spec.title}, ${badge}`}
                title=${spec.title}
                onMouseDown=${(event) => event.preventDefault()}
                onClick=${() => (on ? closeOf(spec) : activate(record, spec))}
            >
                <${Icon} path=${pathOf(spec)} size=${17} />
                ${badge !== "" && html`<span class="badge">${badge}</span>`}
            </button>`;
        },
    }));
}

/**
 * The actions that extensions added under Pi's answers, before More. Each gets the answer as `{ id, text,
 * conversationId }`: its run as an argument, its sheet as the prop `reply`.
 */
function replyItems() {
    return added("replyAction").map(({ record, spec }) => ({
        id: itemId(record, spec),
        revision: `@${revisionOf(spec)}`,
        label: spec.label,
        module: record.title,
        before: spec.before,
        after: spec.after,
        render: ({ entry, text }) => {
            const reply = Object.freeze({
                id: String(entry.id),
                text,
                conversationId: store.state.conversationId,
            });

            return html`<button
                class="answer-tool ext-reply-action"
                data-module=${record.module}
                onClick=${() =>
                    spec.sheet === undefined
                        ? activate(record, spec, reply)
                        : activate(record, spec, { reply })}
            >
                ${
                    (spec.icon !== undefined || spec.iconPath !== undefined) &&
                    html`<${Icon} path=${pathOf(spec)} size=${12} />`
                }
                ${spec.label}
            </button>`;
        },
    }));
}

const sources = {
    status: statusItems,
    topbar: topbarItems,
    places: placeItems,
    composer: composerItems,
    reply: replyItems,
};

fromExtensions(
    (slot) => sources[slot]?.() ?? [],
    (slot) =>
        getOrder()
            .map((module) => modules.get(module))
            .filter((record) => liveRecord(record) && record.arrangements.has(slot))
            .map((record) => ({ title: record.title, ...record.arrangements.get(slot) })),
);
