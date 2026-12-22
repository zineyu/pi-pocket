// Browser extension module loader, safe-mode coordinator, navigation entries, and Page/Sheet/Panel host components.
import { useEffect, useMemo, useRef } from "preact/hooks";
import { useBack } from "../core/back.js";
import { describersChanged } from "../composer/calls.js";
import { markdownChanged } from "../transcript/markdown-ext.js";
import { leaveSafeMode, onSafeModeEnd, safeMode } from "../core/safe-mode.js";
import { closeSheet, notify, openSheet, panelsBeside, store } from "../core/store.js";
import { html, Icon, iconPath, Loader, railState, Sheet } from "../core/ui.js";
import {
    badgeFor,
    KINDS,
    OLDEST_POCKET_API,
    pathOf,
    POCKET_API,
    reason,
} from "./extension-spec.js";
import { componentId, Drawn, Guard } from "./extension-guard.js";
import {
    activate,
    added,
    bumpChipsRev,
    bumpWordsRev,
    canShowPanel,
    cleanUp,
    closeExtPanel,
    closeOf,
    closePage,
    extPanelShown,
    fail,
    getOrder,
    getTurn,
    goneListeners,
    liveRecord,
    modules,
    noticeBudgets,
    onExtensionsGone,
    opened,
    openExtensionSheet,
    openExtPanel,
    openPage,
    pageCloser,
    panelCloser,
    redraw,
    setOrder,
    sheetCloser,
    spending,
    teardown,
    unload,
} from "./extension-state.js";
import {
    itemId,
    sessionActions,
    sessionChips,
    sessionFilters,
    sessionFilterTest,
    sessionStarted,
    sessionWords,
} from "./extension-slots.js";
import { pocketFor } from "./extension-api.js";

export {
    closeExtPanel,
    closePage,
    extPanelShown,
    onExtensionsGone,
    openExtPanel,
    openPage,
    POCKET_API,
    sessionActions,
    sessionChips,
    sessionFilters,
    sessionFilterTest,
    sessionStarted,
    sessionWords,
};

// ─── Safe mode ───────────────────────────────────────────────────────────────

/** Safe mode was told once in this page: a reconnect does not tell it again. */
let safeTold = false;

export { leaveSafeMode, safeMode };

// Leaving safe mode loads the browser modules again.
onSafeModeEnd(() => follow(store.state));

// ─── Loading ─────────────────────────────────────────────────────────────────

/** The list the tab loaded last, as a key: the server sends hello again for many reasons. */
let loadedKey = null;

/** Load what the server lists now, when it changed. */
function follow(state) {
    const listed = state.me ? state.server?.ui : [];
    const list = Array.isArray(listed) ? listed : [];
    // Signed in or not counts too: safe mode says so once someone is.
    const key = [
        safeMode() ? "safe" : "",
        state.me ? "in" : "",
        ...list.map(
            (each) =>
                `${each.module}@${each.url}@${Array.isArray(each.tools) ? each.tools.join(",") : ""}`,
        ),
    ].join("\n");

    if (key === loadedKey) {
        return;
    }

    loadedKey = key;
    // Not inside the store's own round of listeners: loading changes the store too. Only a list the server sent says
    // which modules went: before it comes, a panel kept from before a reload waits for its module.
    const known = Boolean(state.me) && Array.isArray(listed);

    queueMicrotask(() => sync(list, known));
}

store.subscribe(follow);

/** Load what the server lists, and unload what it no longer does or lists at a new address (a new version). */
function sync(list, known = true) {
    const nextOrder = list.map((each) => each.module);
    const currentOrder = getOrder();
    const orderChanged =
        currentOrder.length !== nextOrder.length ||
        currentOrder.some((module, index) => module !== nextOrder[index]);

    setOrder(nextOrder);

    if (orderChanged) {
        markdownChanged();
        bumpChipsRev();
        bumpWordsRev();
    }

    const wanted = new Map(safeMode() ? [] : list.map((each) => [each.module, each]));

    for (const record of [...modules.values()]) {
        const entry = wanted.get(record.module);
        const tools = Array.isArray(entry?.tools) ? entry.tools : null;
        // A module reloaded on the server may install other tools, with the same browser module.
        const retooled = tools !== null && String(tools) !== String(record.tools);

        // One that failed (describing a tool its server module did not have yet, say) gets another go.
        if (entry?.url !== record.url || (retooled && record.dead)) {
            unload(record);
        } else if (retooled) {
            record.tools = tools;
            describersChanged();
        }
    }

    for (const entry of wanted.values()) {
        if (!modules.has(entry.module)) {
            void load(entry);
        }
    }

    // A page or sheet of a module that went closes, and back does not bring back the sheets it had under the one open.
    // One of a module coming back in a new version waits for it.
    const { page, sheet } = store.state;
    const gone = (module) => !wanted.has(module);

    if (page && gone(page.module)) {
        closePage();
    }

    if (sheet?.type === "ext" && gone(sheet.module)) {
        closeSheet();
    }

    if (known && store.state.extPanel && gone(store.state.extPanel.module)) {
        closeExtPanel();
    }

    for (const listener of goneListeners) {
        listener(gone);
    }

    // A module the server no longer lists has no notices to count.
    for (const module of noticeBudgets.keys()) {
        if (!getOrder().includes(module)) {
            noticeBudgets.delete(module);
        }
    }

    if (safeMode() && !safeTold && store.state.me) {
        safeTold = true;
        notify(
            "warning",
            "Extensions' browser parts are off in this tab, and so is the theme. Open Extensions to turn them back on.",
            () => openSheet({ type: "extensions", tab: "installed" }),
        );
    }

    redraw();
}

async function load(entry) {
    const record = {
        module: entry.module,
        title: entry.title,
        url: entry.url,
        status: "loading",
        error: null,
        adds: Object.fromEntries(KINDS.map((kind) => [kind, new Map()])),
        // What it arranged in each slot (`pocket.arrange`), by slot.
        arrangements: new Map(),
        // How its own tools' calls show (`pocket.toolCall`), by tool.
        calls: new Map(),
        // The tools its module installs, whose calls it may describe; none known from a server before that list.
        tools: Array.isArray(entry.tools) ? entry.tools : null,
        disposers: [],
        listeners: new Set(),
        // Replaced or turned off.
        gone: false,
        // Failed, or stopped: what it set up went, and what it tries later (a timer) does nothing.
        dead: false,
        // How it failed, for its page and sheets: "failed to load", or "was stopped".
        how: null,
        // Its calls in this task, and the pages and sheets it opened and closed lately (`tick`, `chargeOpen`).
        spent: spending(),
    };

    record.pocket = pocketFor(record);
    modules.set(entry.module, record);
    redraw();

    try {
        const loaded = await import(entry.url);

        if (record.gone) {
            return;
        }

        const needs = loaded.pocketApi;

        if (
            needs !== undefined &&
            !(
                typeof needs === "number" &&
                Number.isInteger(needs) &&
                needs >= OLDEST_POCKET_API &&
                needs <= POCKET_API
            )
        ) {
            throw new Error(
                typeof needs === "number" && needs < OLDEST_POCKET_API
                    ? `it was written for version ${needs} of the app's extension API, and this app loads ${OLDEST_POCKET_API} to ${POCKET_API}`
                    : `it needs version ${needs} of the app's extension API, and this app has ${POCKET_API}`,
            );
        }

        if (typeof loaded.default !== "function") {
            throw new Error("it has no default export function");
        }

        const dispose = await loaded.default(record.pocket);

        if (typeof dispose === "function") {
            record.disposers.push(dispose);
        }

        // Replaced or turned off while it started, or stopped already: what it set up goes.
        if (record.gone || record.dead) {
            teardown(record);

            return;
        }

        record.status = "ready";
    } catch (error) {
        if (!record.gone && !record.dead) {
            fail(record, error, "failed to load");
        }

        return;
    }

    redraw();
}

/**
 * How this tab's copy of a module's browser module stands, for the Extensions sheet: `loading`, `ready`, `failed` (with
 * its `error`), or `off` in safe mode; undefined when this tab loads none.
 */
export function browserModuleState(module) {
    const record = modules.get(module);

    if (record === undefined) {
        return safeMode() && getOrder().includes(module)
            ? { status: "off", error: null }
            : undefined;
    }

    return { status: record.status, error: record.error };
}

/**
 * Whether a browser module that runs here has the sheet `sheetId`: the app opens a built-in module's own view from its
 * cards that way (Antigravity's run viewer, `agy-links.js`). False while it loads, when it is off, or not for this person.
 */
export function moduleSheetReady(module, sheetId) {
    const record = modules.get(module);

    return liveRecord(record) && record.adds.sheet.has(sheetId);
}

/** Open a module's sheet for the app, as its own `pocket.openSheet` would; false when `moduleSheetReady` is not. */
export function openModuleSheet(module, sheetId, props = {}) {
    if (!moduleSheetReady(module, sheetId)) {
        return false;
    }

    openExtensionSheet(module, sheetId, props);

    return true;
}

/**
 * A loaded browser module's custom settings sheet (`pocket.sheet({ ..., settings: true })`), if it registered one:
 * `{ id, title, open }`, or `null` when the module uses the generic Extensions settings form or is not ready.
 */
export function moduleSettingsSheet(moduleName) {
    const record = modules.get(moduleName);

    if (!liveRecord(record) || record.status !== "ready") {
        return null;
    }

    for (const spec of record.adds.sheet.values()) {
        if (spec.settings === true) {
            return {
                id: spec.id,
                title: spec.title,
                open: () => openExtensionSheet(record.module, spec.id, {}),
            };
        }
    }

    return null;
}

/**
 * Primary UI entry points registered by a loaded browser module, for the Extensions inspector:
 * `{ kind, label, where, open }`, where `open` opens it when possible now (null when only descriptive
 * or when a panel needs an open session first).
 */
export function moduleEntryPoints(moduleName) {
    const record = modules.get(moduleName);

    if (!liveRecord(record)) {
        return [];
    }

    const settingsSheet = moduleSettingsSheet(moduleName);
    const points = [];
    const seen = new Set();
    const targetKey = (spec, fallback) =>
        spec.sheet !== undefined
            ? `sheet:${spec.sheet}`
            : spec.page !== undefined
              ? `page:${spec.page}`
              : spec.panel !== undefined
                ? `panel:${spec.panel}`
                : fallback;

    const openerFor = (spec) => {
        if (spec.sheet !== undefined && spec.sheet === settingsSheet?.id) {
            return null;
        }

        if (spec.panel !== undefined && !canShowPanel(store.state)) {
            return null;
        }

        return () => {
            if (spec.sheet === undefined) {
                closeSheet();
            }

            activate(record, spec);
        };
    };

    for (const spec of record.adds.menu.values()) {
        const key = targetKey(spec, `menu:${spec.id}`);

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        points.push({
            kind: "menu",
            label: spec.label,
            where: `${spec.group === "session" ? "Session menu" : "Menu"} → ${spec.label}`,
            open: openerFor(spec),
        });
    }

    for (const spec of record.adds.rail.values()) {
        const key = targetKey(spec, `rail:${spec.id}`);

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        points.push({
            kind: "rail",
            label: spec.title,
            where: `Tools → ${spec.title}`,
            open: openerFor(spec),
        });
    }

    for (const spec of record.adds.panel.values()) {
        const key = `panel:${spec.id}`;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        points.push({
            kind: "panel",
            label: spec.title,
            where: `Session panels → ${spec.title}`,
            open: canShowPanel(store.state) ? () => openExtPanel(record.module, spec.id) : null,
        });
    }

    for (const spec of record.adds.page.values()) {
        const key = `page:${spec.id}`;

        if (seen.has(key)) {
            continue;
        }

        seen.add(key);
        points.push({
            kind: "page",
            label: spec.title,
            where: `${spec.title} page`,
            open: () => openPage(record.module, spec.id),
        });
    }

    if (points.length === 0) {
        for (const spec of record.adds.launcher.values()) {
            const key = targetKey(spec, `launcher:${spec.id}`);

            if (seen.has(key)) {
                continue;
            }

            seen.add(key);
            points.push({
                kind: "launcher",
                label: spec.label,
                where: `Launcher → ${spec.label}`,
                open: openerFor(spec),
            });
        }
    }

    if (points.length === 0) {
        for (const spec of record.adds.sheet.values()) {
            points.push({
                kind: "sheet",
                label: spec.title,
                where: spec.title,
                open: () => openExtensionSheet(record.module, spec.id),
            });
            break;
        }
    }

    if (points.length === 0) {
        const places = [
            ["topbar", "Top bar"],
            ["composerButton", "Message box"],
            ["replyAction", "Reply actions"],
            ["sessionFilter", "Session list"],
            ["sessionAction", "Session menu"],
            ["sessionChips", "Session list"],
            ["status", "Status bar"],
            ["composerKey", "Keyboard shortcuts"],
            ["dictation", "Dictation"],
            ["speech", "Speech"],
        ];

        for (const [kind, where] of places) {
            if (record.adds[kind].size > 0 && !seen.has(where)) {
                seen.add(where);
                points.push({ kind, label: where, where, open: null });
            }
        }
    }

    return points;
}

// ─── Where they show ─────────────────────────────────────────────────────────

/**
 * Rail buttons appear in Tools. A panel target names its place so Tools can show the button there only once.
 */
export function extensionRailItems() {
    const available = added("rail").filter(
        ({ spec }) => spec.panel === undefined || canShowPanel(store.state),
    );

    return available.map(({ record, spec }) => {
        const id = `ext:${record.module}:${spec.id}`;
        const open = opened(record, spec);
        const toggles = spec.page !== undefined || spec.panel !== undefined;
        const badge = badgeFor(spec);
        const iconPath = pathOf(spec);

        const onClick = () => {
            if (spec.sheet === undefined) {
                closeSheet();
            }

            if (open) {
                closeOf(spec);
            } else {
                activate(record, spec);
            }
        };

        return {
            id,
            title: spec.title,
            iconPath,
            badge,
            open,
            toggles,
            onClick,
            panelPlace: spec.panel === undefined ? null : itemId(record, { id: spec.panel }),
            node: html`<button
                key=${`${record.module}:${spec.id}`}
                class=${`list-item menu-row tool-row rail-button rail-ext ${open ? "open" : ""}`}
                data-part="rail-button"
                data-state=${railState(open)}
                title=${spec.title}
                aria-label=${badge === "" ? spec.title : `${spec.title}, ${badge}`}
                aria-pressed=${toggles ? open : undefined}
                onClick=${onClick}
            >
                <${Icon} path=${iconPath} size=${18} />
                <span class="tool-label">${spec.title}</span>
                ${badge !== "" && html`<span class="rail-count">${badge}</span>`}
            </button>`,
        };
    });
}

/** The menu's rows that extensions added: `{ key, label, hint, run }`, run closing the menu first. */
export function extensionMenuItems(group = "app") {
    return added("menu")
        .filter(({ spec }) => (spec.group ?? "app") === group)
        .map(({ record, spec }) => ({
            key: `${record.module}:${spec.id}`,
            label: spec.label,
            hint: spec.hint ?? "",
            iconPath: pathOf(spec),
            run: () => {
                // A page or panel shows under the menu, which closes; a sheet takes the menu's place.
                if (spec.sheet === undefined) {
                    closeSheet();
                }

                activate(record, spec);
            },
        }));
}

/** The launcher's actions that extensions added, as launcher items. */
export function extensionLauncherItems() {
    return added("launcher").map(({ record, spec }) => ({
        key: `action:ext:${record.module}:${spec.id}`,
        label: spec.label,
        detail: spec.detail ?? record.title,
        iconPath: pathOf(spec),
        keywords: Array.isArray(spec.keywords) ? spec.keywords.join(" ") : "",
        run: () => activate(record, spec),
    }));
}

/** What a page or sheet shows: its component once its module is ready, else why not. */
function Body({ record, spec, title, props, close }) {
    if (record === undefined) {
        return html`<p class="muted">This extension is off.</p>`;
    }

    if (record.status === "failed") {
        return html`<div class="error-box">
            ${record.title} ${record.how ?? "failed to load"} in this browser: ${record.error}
        </div>`;
    }

    if (spec === undefined) {
        return record.status === "ready"
            ? html`<p class="muted">${record.title} no longer has this.</p>`
            : html`<${Loader} label=${`Loading ${title}`} />`;
    }

    // A Guard that caught a failure stays with it until its component changes (the page added again, or updated).
    return html`<${Guard} key=${`${record.url}#${componentId(spec.component)}`} name=${title}>
        <${Drawn}
            component=${spec.component}
            props=${{ ...props, pocket: record.pocket, close }}
        />
    <//>`;
}

/** An extension's page in the conversation's place: its title, a close button, and what it draws. */
export function ExtensionPage() {
    const target = store.state.page;
    const record = modules.get(target?.module);
    const spec = record?.adds.page.get(target?.id);
    const title = spec?.title ?? record?.title ?? "Extension";
    // A page that keeps Esc for itself (`escape: false`): read as the key comes, as it may change.
    const keepsEscape = useRef(false);
    const close = useMemo(() => pageCloser(record, target?.id), [record, target?.id]);

    keepsEscape.current = spec?.escape === false;
    useBack(true, closePage);

    // Esc closes it, as it does the subagents board, unless something over it takes Esc first, or the page keeps Esc.
    // Heard before the others (capturing): a sheet over it closes on the same key, and would be gone by the time this
    // heard it. Not while a character is being composed (an input method's Esc cancels that).
    useEffect(() => {
        const onKey = (event) => {
            const { sheet, launcher, pipOpen } = store.state;

            if (
                event.key === "Escape" &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                !event.defaultPrevented &&
                !sheet &&
                !launcher &&
                !pipOpen &&
                !keepsEscape.current
            ) {
                event.preventDefault();
                closePage();
            }
        };

        addEventListener("keydown", onKey, true);

        return () => removeEventListener("keydown", onKey, true);
    }, []);

    // A page that keeps sideways swipes (`swipe: false`) starts no swipe back anywhere on it (`gestures.js`).
    return html`<section
        class="ext-page"
        data-part="extension-page"
        aria-label=${title}
        data-module=${target?.module}
        data-no-swipe=${spec?.swipe === false ? "" : undefined}
    >
        <header class="board-head">
            <div class="board-title">
                <h2>${title}</h2>
                ${
                    record &&
                    record.title !== title &&
                    html`<div class="board-sub">${record.title}</div>`
                }
            </div>
            <button
                class="icon-button"
                title="Back to the conversation (Esc)"
                aria-label="Close"
                onClick=${closePage}
            >
                <${Icon} name="close" />
            </button>
        </header>
        <div class="ext-page-body">
            <${Body} record=${record} spec=${spec} title=${title} props=${{}} close=${close} />
        </div>
    </section>`;
}

/** An extension's sheet (`{ type: "ext", module, sheetId, props }`). */
export function ExtensionSheet({ sheet }) {
    const record = modules.get(sheet.module);
    const spec = record?.adds.sheet.get(sheet.sheetId);
    const title = spec?.title ?? record?.title ?? "Extension";
    const close = useMemo(() => sheetCloser(record, sheet.sheetId), [record, sheet.sheetId]);

    return html`<${Sheet}
        title=${title}
        onClose=${closeSheet}
        wide=${spec?.wide === true}
        size=${spec?.size}
    >
        <${Body}
            record=${record}
            spec=${spec}
            title=${title}
            props=${sheet.props ?? {}}
            close=${close}
        />
    <//>`;
}

/**
 * An extension's panel (`store.state.extPanel`): beside the conversation on wide screens, where the Browser and Files
 * panels dock, with its title and a close button; elsewhere a screen pushed over the conversation, with a way back,
 * which back closes too. `leaving`: it slides away (`PanelHost`, app.js).
 */
export function ExtensionPanel({ leaving = false }) {
    // While it slides away, what it showed: the store no longer names it.
    const last = useRef(store.state.extPanel);

    if (store.state.extPanel !== null) {
        last.current = store.state.extPanel;
    }

    const target = last.current;
    const record = modules.get(target?.module);
    const spec = record?.adds.panel.get(target?.id);
    const title = spec?.title ?? record?.title ?? "Extension";
    const close = useMemo(() => panelCloser(record, target?.id), [record, target?.id]);
    const beside = panelsBeside();

    useBack(!beside && !leaving, closeExtPanel);

    return html`<section
        class=${`ext-panel window ${spec?.wide === true ? "wide" : ""} ${leaving ? "leaving" : ""}`}
        data-part="extension-panel"
        data-module=${target?.module}
        data-state=${leaving ? "closing" : undefined}
        role=${beside ? undefined : "dialog"}
        aria-modal=${beside ? undefined : "true"}
        aria-label=${title}
        tabindex="-1"
        inert=${leaving}
    >
        <header class="ext-panel-bar">
            ${
                !beside &&
                html`<button
                    class="icon-button ext-panel-back"
                    type="button"
                    aria-label="Back to the conversation"
                    title="Back"
                    onClick=${closeExtPanel}
                >
                    <${Icon} name="back" size=${22} />
                </button>`
            }
            <div class="ext-panel-title">
                <h2>${title}</h2>
                ${
                    record &&
                    record.title !== title &&
                    html`<div class="ext-panel-sub">${record.title}</div>`
                }
            </div>
            ${
                beside &&
                html`<button
                    class="icon-button"
                    type="button"
                    aria-label=${`Close ${title}`}
                    title="Close"
                    onClick=${closeExtPanel}
                >
                    <${Icon} name="close" size=${17} />
                </button>`
            }
        </header>
        <div class="ext-panel-body">
            <${Body} record=${record} spec=${spec} title=${title} props=${{}} close=${close} />
        </div>
    </section>`;
}
