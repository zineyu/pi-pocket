// Browser extension registry, execution budgets, redraw scheduling, lifecycle teardown, and page/sheet/panel openers.
import { options } from "preact";
import { parseKeys, setBoxKeys } from "../core/box-keys.js";
import { describersChanged } from "../composer/calls.js";
import { markdownChanged, setFences, setMath } from "../transcript/markdown-ext.js";
import { setSurfaceComponents, surfaceComponentsChanged } from "./surface-registry.js";
import { closeSheet, notify, onExtensionEvent, openSheet, store } from "../core/store.js";
import { setSpeeches } from "../pip/speech.js";
import { setDictations } from "../pip/voice.js";
import { slotsChanged } from "./slots.js";
import { isId, KINDS, LEVELS, reason } from "./extension-spec.js";
import { framedFence } from "./extension-guard.js";

/**
 * Each browser module this tab loads, by module name: its address and title, whether it is `loading`, `ready`, or
 * `failed` (and why), what it added, its cleanups, the events it listens to, and its `pocket`. One that failed stays,
 * for the Extensions sheet, but adds nothing more (`dead`).
 */
export const modules = new Map();

/** The modules' names in the order the server lists them: what they add shows in that order. */
let order = [];

export const liveRecord = (record) =>
    record !== undefined && !record.gone && !record.dead && modules.get(record.module) === record;

function markdownSpecOf(kind, matches = () => true) {
    for (const module of order) {
        const record = modules.get(module);

        if (!liveRecord(record)) {
            continue;
        }

        for (const spec of record.adds[kind].values()) {
            if (matches(spec)) {
                return spec;
            }
        }
    }

    return undefined;
}

setSurfaceComponents((type) => {
    for (const module of order) {
        const record = modules.get(module);

        // A type is its own module's: another module's registration of it is never drawn.
        if (
            liveRecord(record) &&
            type.startsWith(`x.${module}.`) &&
            record.adds.surfaceComponent.has(type)
        ) {
            return record.adds.surfaceComponent.get(type);
        }
    }

    return undefined;
});

setFences((lang) => {
    const spec = markdownSpecOf("fence", (each) =>
        each.langs.some((one) => one.toLowerCase() === lang),
    );

    return spec === undefined ? undefined : { ...spec, component: framedFence(spec) };
});
setMath(() => markdownSpecOf("mathInline"));

// ─── Drawing again, within bounds ────────────────────────────────────────────

/**
 * How often a module may make the app draw again. What it adds, changes, or removes draws at the next frame, once for
 * every change since: whatever it does, its changes cost the app no more than a redraw a frame, as an animation does.
 * What could hold the page is a loop that never lets a task through; and pages and sheets, which show at once. Past
 * these bounds, the module stops, as one that failed to load does:
 *
 * - Calls to `pocket`'s methods (all but `h`, `html`, the hooks, and the components) with no task between them (a loop
 *   of microtasks, which holds the page): more than 1000, over more than a second. Its calls then throw until the next
 *   task, so that such a loop ends.
 * - Pages and sheets opened or closed: more than 300 within any second; or, with no task between them, more than 1000,
 *   or 5 or more over more than a second.
 */
const HELD_CALLS = 1000;
const HELD_MS = 1000;
const OPENS_PER_SECOND = 300;
const HELD_OPENS = 1000;
const SLOW_OPENS = 5;

/** And how many notices a module may show, across its versions: past these, the rest are dropped. */
export const NOTICES = 5;
const NOTICES_MS = 5000;
/** When a hidden tab draws no frames: its redraws wait this long at most (and longer, as such tabs' timers do). */
const FRAME_FALLBACK_MS = 100;

/**
 * The page's tasks, counted by a message that gets through only between them: a loop that holds the page lets none
 * through. A message rather than a timer: a hidden tab's timers wait up to a minute.
 */
let turn = 0;
let posted = false;
const tasks = new MessageChannel();

tasks.port1.onmessage = () => {
    posted = false;
    turn++;
};

function nextTurn() {
    if (!posted) {
        posted = true;
        tasks.port2.postMessage(null);
    }
}

/**
 * What a module spent lately: its calls in this task and since when (`tick`), and the pages and sheets it opened or
 * closed, within the last second and in this task (`chargeOpen`).
 */
export const spending = () => ({
    calls: 0,
    callsTurn: -1,
    callsSince: 0,
    held: -1,
    opens: [],
    turn: -1,
    inTurn: 0,
    turnSince: 0,
});

/**
 * Count a call a module makes to `pocket`. Past the bound with no task between them (a loop of microtasks holds the
 * page), the module stops, and its calls throw until the next task, so that the loop making them ends. Any version
 * counts, even one that went: its calls do nothing, but its loop would hold the page all the same.
 */
export function tick(record) {
    const spent = record.spent;
    const now = performance.now();
    const stopped = () =>
        new Error(`${record.title} was stopped in this browser: it redraws without end`);

    if (spent.held === turn) {
        throw stopped();
    }

    if (spent.callsTurn !== turn) {
        spent.callsTurn = turn;
        spent.calls = 0;
        spent.callsSince = now;
        nextTurn();
    }

    spent.calls++;

    if (spent.calls > HELD_CALLS && now - spent.callsSince > HELD_MS) {
        spent.held = turn;

        if (liveRecord(record)) {
            fail(record, new Error("it redraws without end"), "was stopped");
        }

        throw stopped();
    }
}

/** Count a page or sheet a module opened or closed; false, once that stopped the module for going past its bounds. */
export function chargeOpen(record) {
    const now = performance.now();
    const spent = record.spent;

    spent.opens.push(now);

    while (now - spent.opens[0] >= 1000) {
        spent.opens.shift();
    }

    if (spent.turn !== turn) {
        spent.turn = turn;
        spent.inTurn = 0;
        spent.turnSince = now;
    }

    spent.inTurn++;
    nextTurn();

    if (
        spent.opens.length > OPENS_PER_SECOND ||
        spent.inTurn > HELD_OPENS ||
        (spent.inTurn >= SLOW_OPENS && now - spent.turnSince > HELD_MS)
    ) {
        fail(record, new Error("it redraws without end"), "was stopped");

        return false;
    }

    return true;
}

/** Whether a redraw is due at the next frame, for every change made until then. */
let due = false;

/**
 * Draw what extensions add again at the next frame: every change until then goes in the same redraw. The slots' orders
 * (`slots.js`) are worked out again at once, for a draw that comes before then.
 */
export function redraw() {
    slotsChanged();

    if (due) {
        return;
    }

    due = true;

    // A hidden tab draws no frames: a timer then, whichever comes first.
    const frame = requestAnimationFrame(() => {
        clearTimeout(timer);
        flush();
    });
    const timer = setTimeout(() => {
        cancelAnimationFrame(frame);
        flush();
    }, FRAME_FALLBACK_MS);
}

export function flush() {
    if (!due) {
        return;
    }

    due = false;
    store.set((state) => ({ extensionsRev: state.extensionsRev + 1 }));
}

/** Each module's recent notices, by name, so that a new version does not start afresh: `{ times, droppedAt }`. */
export const noticeBudgets = new Map();

/**
 * A notice from a module, as many as its bound lets through; the rest are dropped, with a word in the console. None from
 * a version that went or failed (an action of it that fails late): it would use up the next version's.
 */
export function noticeFrom(record, level, message, action) {
    if (!liveRecord(record)) {
        return;
    }

    const now = performance.now();
    const budget = noticeBudgets.get(record.module) ?? { times: [], droppedAt: -Infinity };

    budget.times = budget.times.filter((at) => now - at < NOTICES_MS);
    noticeBudgets.set(record.module, budget);

    if (budget.times.length >= NOTICES) {
        // Once a burst: a drop soon after another is the same one.
        if (now - budget.droppedAt >= NOTICES_MS) {
            console.warn(`${record.title}: too many notices; dropping the rest for a few seconds`);
        }

        budget.droppedAt = now;

        return;
    }

    budget.times.push(now);
    notify(level, message, action);
}

/** Run a cleanup; one that fails says so in the console, and the rest still run. */
export function cleanUp(record, dispose) {
    try {
        dispose();
    } catch (error) {
        console.error(`${record.title}: a cleanup failed`, error);
    }
}

/** Who hears which modules went: `sheets.js`, which takes their sheets out of the ones back goes through. */
export const goneListeners = new Set();

/** Hear when modules go: `listener(gone)`, where `gone(module)` says whether that module went. */
export function onExtensionsGone(listener) {
    goneListeners.add(listener);

    return () => goneListeners.delete(listener);
}

/**
 * A module failed, while it loaded or later (`how`): what it added goes, its cleanups run, what it tries next does
 * nothing, and a notice, its page or sheet, and the Extensions sheet say why.
 */
export function fail(record, error, how) {
    record.dead = true;
    teardown(record);
    record.status = "failed";
    record.error = reason(error);
    record.how = how;
    console.error(`${record.title}'s browser module ${how}`, error);
    notify("error", `${record.title} ${how} in this browser: ${record.error}`);
    redraw();
}

export function unload(record) {
    record.gone = true;
    modules.delete(record.module);
    teardown(record);
}

/** Take away what a browser module added, and run its cleanups, last first. */
export function teardown(record) {
    const hadMarkdown = record.adds.fence.size > 0 || record.adds.mathInline.size > 0;
    const hadSurfaces = record.adds.surfaceComponent.size > 0;
    const hadChips = record.adds.sessionChips.size > 0;
    const hadWords = record.adds.sessionSearch.size > 0;

    for (const kind of KINDS) {
        record.adds[kind].clear();
    }

    if (hadMarkdown) {
        markdownChanged();
    }

    if (hadSurfaces) {
        surfaceComponentsChanged();
    }

    if (hadChips) {
        bumpChipsRev();
    }

    if (hadWords) {
        bumpWordsRev();
    }

    record.arrangements.clear();
    slotsChanged();

    if (record.calls.size > 0) {
        record.calls.clear();
        describersChanged();
    }

    record.listeners.clear();

    for (const dispose of record.disposers.splice(0).reverse()) {
        cleanUp(record, dispose);
    }
}

// Events from the server: to the listeners of the module that sent them.
onExtensionEvent(({ module, event, data }) => {
    const record = modules.get(module);

    for (const listener of [...(record?.listeners ?? [])]) {
        if (listener.event !== event) {
            continue;
        }

        try {
            listener.run(data);
        } catch (error) {
            console.error(`${record.title}: a listener for ${event} failed`, error);
        }
    }
});

/** Revision counters for session chips and search words added by extensions. */
let chipsRev = 0;
let wordsRev = 0;

export const getChipsRev = () => chipsRev;
export const bumpChipsRev = () => ++chipsRev;
export const getWordsRev = () => wordsRev;
export const bumpWordsRev = () => ++wordsRev;

export const getOrder = () => order;
export const setOrder = (next) => (order = next);

export const getTurn = () => turn;

// ─── Opening what extensions added ───────────────────────────────────────────

/**
 * Show a module's page in the conversation's place, where the subagents board shows. What is over that place (a sheet,
 * the launcher) closes, so that back closes first what shows on top.
 */
export function openPage(module, id) {
    if (!isId(id)) {
        return;
    }

    store.set({
        page: { module, id },
        sheet: null,
        launcher: false,
        board: false,
        boardAgents: null,
        drawer: false,
    });
}

export const closePage = () => store.set({ page: null });

/**
 * The `close` a page's component gets: it closes that page, of that version of its module, while it shows, and nothing
 * else (another page, the next version's) when called later.
 */
export function pageCloser(record, id) {
    return () => {
        const { page } = store.state;

        if (liveRecord(record) && page?.module === record.module && page.id === id) {
            closePage();
        }
    };
}

/** The `close` a sheet's component gets: it closes that sheet of that version while it shows, and no other sheet. */
export function sheetCloser(record, id) {
    return () => {
        const { sheet } = store.state;

        if (
            liveRecord(record) &&
            sheet?.type === "ext" &&
            sheet.module === record.module &&
            sheet.sheetId === id
        ) {
            closeSheet();
        }
    };
}

/**
 * Show a module's panel beside the conversation, in the place the Browser, Files, and People panels take (one of them at
 * a time); where the screen is narrow, it covers the conversation. A page or the board in the conversation's place, and
 * what is over it, close, so the panel shows.
 */
export function openExtPanel(module, id) {
    if (!isId(id)) {
        return;
    }

    store.set({
        extPanel: { module, id },
        browserOpen: false,
        filesOpen: false,
        page: null,
        board: false,
        boardAgents: null,
        sheet: null,
        launcher: false,
        drawer: false,
    });
}

export function closeExtPanel() {
    // Its active border goes to the conversation, not nowhere.
    if (document.documentElement.dataset.focus === "extension-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({ extPanel: null });
}

export const canShowPanel = (state) => state.conversationId !== null && !state.missing;

/** The extension panel shows now: one asked for, in a conversation that is there. `App` draws it by this. */
export function extPanelShown(state = store.state) {
    return state.extPanel !== null && canShowPanel(state);
}

/** The `close` a panel's component gets: it closes that panel of that version while it shows, and no other panel. */
export function panelCloser(record, id) {
    return () => {
        const { extPanel } = store.state;

        if (liveRecord(record) && extPanel?.module === record.module && extPanel.id === id) {
            closeExtPanel();
        }
    };
}

/** Whether what a button opens shows now: its page or its panel. A second tap then closes it. */
export function opened(record, spec) {
    const { page, extPanel } = store.state;

    if (spec.page !== undefined) {
        return page?.module === record.module && page.id === spec.page;
    }

    return (
        spec.panel !== undefined && extPanel?.module === record.module && extPanel.id === spec.panel
    );
}

/** Open a module's sheet. From the session list (`over`), over the drawer, which stays, as a held row's sheet does. */
export function openExtensionSheet(module, id, props = {}, over = false) {
    const sheet = { type: "ext", module, sheetId: id, id: `${module}:${id}`, props };

    if (over) {
        store.set({ sheet });
    } else {
        openSheet(sheet);
    }
}

/**
 * Do what a rail button, menu row, or launcher action says: open its page or sheet, or run its function. A function that
 * fails, at once or later (an async one), says so in a notice.
 */
export function activate(record, spec, input, over = false) {
    const failed = (error) => {
        console.error(`${record.title}: ${spec.id} failed`, error);
        noticeFrom(record, "error", `${record.title}: ${reason(error)}`);
    };

    try {
        if (spec.page !== undefined) {
            openPage(record.module, spec.page);
        } else if (spec.sheet !== undefined) {
            openExtensionSheet(record.module, spec.sheet, input, over);
        } else if (spec.panel !== undefined) {
            openExtPanel(record.module, spec.panel);
        } else if (spec.run !== undefined) {
            Promise.resolve(input === undefined ? spec.run() : spec.run(input)).catch(failed);
        }
    } catch (error) {
        failed(error);
    }
}

/** What every loaded module added of a kind: modules in the order the server lists them, each's in the order added. */
export function added(kind) {
    const at = (record) => {
        const index = order.indexOf(record.module);

        return index === -1 ? order.length : index;
    };

    return [...modules.values()]
        .sort((a, b) => at(a) - at(b))
        .flatMap((record) => [...record.adds[kind].values()].map((spec) => ({ record, spec })));
}

// The recognizers modules give the mic (`voice.js`): the first live one, in the server's order, is used.
setDictations(() =>
    added("dictation")
        .filter(({ record }) => liveRecord(record))
        .map(({ spec }) => ({ label: spec.label, recognition: () => spec.recognition() })),
);

// Speech providers modules give Assistant mode (`speech.js`): the first live one, in the server's order, is used.
setSpeeches(() =>
    added("speech")
        .filter(({ record }) => liveRecord(record))
        .map(({ spec }) => ({
            label: spec.label,
            speak: (text, options) => spec.speak(text, options),
            ...(typeof spec.prepare === "function"
                ? { prepare: (text, options) => spec.prepare(text, options) }
                : {}),
            ...(typeof spec.unlock === "function" ? { unlock: () => spec.unlock() } : {}),
        })),
);

// The keys modules give the message boxes (`box-keys.js`), each run as its module: a failure says so in a notice.
setBoxKeys(() =>
    added("composerKey")
        .filter(({ record }) => liveRecord(record))
        .map(({ record, spec }) => ({
            keys: parseKeys(spec.keys),
            keysText: spec.keys,
            label: spec.label,
            module: record.title,
            run: (box) => spec.run(box),
            failed: (error) => {
                console.error(`${record.title}: ${spec.id} failed`, error);
                noticeFrom(record, "error", `${record.title}: ${reason(error)}`);
            },
        })),
);

/** Close what a button opened: its page or its panel. */
export const closeOf = (spec) => (spec.page !== undefined ? closePage() : closeExtPanel());
