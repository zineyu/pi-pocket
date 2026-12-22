// The `pocket` API object passed to browser extension modules, tool-call wrappers, and call describers.
import { Fragment, h, options } from "preact";
import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useReducer,
    useRef,
    useState,
} from "preact/hooks";
import { describersChanged, setCallDescriber } from "../composer/calls.js";
import { jumpToEntry } from "../transcript/jump.js";
import { modulePresentationMode, setPresentationMode } from "../transcript/entry-presentation.js";
import { markdownChanged } from "../transcript/markdown-ext.js";
import { surfaceComponentsChanged } from "./surface-registry.js";
import {
    api,
    closeSheet,
    insertIntoComposer,
    navigate,
    notify,
    openSheet,
    store,
} from "../core/store.js";
import { askPipFrom } from "../pip/index.js";
import { dictateInSession } from "../pip/voice.js";
import { setCallSummary } from "../transcript/turns.js";
import {
    formatAgo,
    formatDuration,
    html,
    Icon,
    iconPath,
    Loader,
    Markdown,
    Spinner,
    Switch,
    writtenText,
} from "../core/ui.js";
import {
    check,
    INSERT_MAX,
    isId,
    LEVELS,
    MARKDOWN_KINDS,
    MESSAGE_TEXT,
    MESSAGES_MAX,
    pathOf,
    POCKET_API,
    reason,
    sameSpec,
    SETTINGS_EVENT,
    specOf,
} from "./extension-spec.js";
import {
    bumpChipsRev,
    bumpWordsRev,
    chargeOpen,
    cleanUp,
    closeExtPanel,
    closePage,
    getOrder,
    getTurn,
    liveRecord,
    modules,
    noticeFrom,
    openExtensionSheet,
    openExtPanel,
    openPage,
    redraw,
    tick,
} from "./extension-state.js";
import { arrangementOf } from "./extension-slots.js";

// ─── pocket: the app's API for a browser module ──────────────────────────────

/**
 * A route's path under the module's own address (`/api/x/<module>/`): no `.` or `..` parts, no address of its own (a
 * leading `//`, or a scheme such as `https:`), so a call never reaches anything else.
 */
function routeOf(module, path) {
    const given = String(path);
    const refuse = (why) => new Error(`pocket.api: ${JSON.stringify(given)} ${why}`);

    if (/^[\\/]{2}/.test(given) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(given)) {
        throw refuse('is not one of its routes: give a path such as "status"');
    }

    const relative = given.replace(/^[\\/]/, "");
    const parts = relative.split(/[?#]/, 1)[0].split(/[\\/]/);

    if (parts.some((part) => /^(\.|%2e){1,2}$/i.test(part))) {
        throw refuse("has a . or .. part: give the route's own path");
    }

    const prefix = `/api/x/${module}/`;
    const url = new URL(`${prefix}${relative}`, location.origin);

    if (url.origin !== location.origin || !url.pathname.startsWith(prefix)) {
        throw refuse("leads out of the module's routes");
    }

    return `x/${module}/${relative}`;
}

export function pocketFor(record) {
    const live = () => liveRecord(record);

    // A page or sheet opened or closed shows at once: it counts toward bounds of its own.
    const change = () => live() && chargeOpen(record);

    /** Add something, or replace what has its id; what comes back changes or removes it. */
    const add = (kind, spec) => {
        tick(record);

        let current = specOf(kind, spec, record.module);
        // A panel's top bar button has the panel's id: a top bar button of the same id would be a second item of it.
        const sharing = { panel: "topbar", topbar: "panel" }[kind];

        if (sharing !== undefined && record.adds[sharing].has(current.id)) {
            throw new Error(
                `pocket.${kind} ${current.id}: a panel and a top bar button share their ids in the top bar: give another`,
            );
        }

        const notifyKind = () => {
            if (MARKDOWN_KINDS.has(kind)) {
                markdownChanged();
            }

            if (kind === "surfaceComponent") {
                surfaceComponentsChanged();
            }

            if (kind === "sessionChips") {
                bumpChipsRev();
            }

            if (kind === "sessionSearch") {
                bumpWordsRev();
            }

            redraw();
        };

        if (live()) {
            const before = record.adds[kind].get(current.id);

            // The same again (a component that adds as it draws) keeps what is there and draws nothing again: a new
            // object would get a new revision (`revisionOf`), and the actions under answers would draw again.
            // The 2 handles then share 1 item: either one's update or remove changes it.
            if (sameSpec(before, current)) {
                current = before;
            } else {
                record.adds[kind].set(current.id, current);
                notifyKind();
            }
        }

        return Object.freeze({
            update(patch) {
                tick(record);

                if (typeof patch !== "object" || patch === null) {
                    throw new Error(`pocket.${kind} ${current.id}: update takes an object`);
                }

                if (!live() || record.adds[kind].get(current.id) !== current) {
                    return;
                }

                const next = { ...current, ...patch, id: current.id };

                // Nothing changed (an update on every draw): nothing draws again.
                if (sameSpec(current, next)) {
                    return;
                }

                check(kind, next, record.module);
                current = next;
                record.adds[kind].set(current.id, current);
                notifyKind();
            },
            remove() {
                tick(record);

                if (live() && record.adds[kind].get(current.id) === current) {
                    record.adds[kind].delete(current.id);
                    notifyKind();
                }
            },
        });
    };

    /** Its own folder's address, `/x/<module>/<version>/`, where its stylesheets are. */
    const folder = () => new URL(".", new URL(record.url, location.href));

    return Object.freeze({
        version: POCKET_API,
        get pocketVersion() {
            return store.state.server?.pocketVersion;
        },
        module: record.module,
        title: record.title,
        // Drawing: the app's own Preact and htm, so components and hooks work with its renderer.
        h,
        html,
        Fragment,
        useState,
        useEffect,
        useLayoutEffect,
        useRef,
        useMemo,
        useCallback,
        useReducer,
        // The app's pieces, so an extension looks like the rest of the app.
        Icon,
        Spinner,
        Loader,
        Markdown,
        Switch,
        // Times in the app's words, so a module says them as the rest of the app does.
        formatAgo,
        formatDuration,
        /** Who uses this tab. */
        me: () => {
            tick(record);

            const me = store.state.me;

            return me ? { id: me.id, name: me.name, role: "owner" } : null;
        },
        /** The session open in this tab, or null. */
        conversationId: () => {
            tick(record);

            return store.state.conversationId;
        },
        /**
         * Hear which session the tab shows: `listener` gets its id (or null) now, and again each time it changes. Returns
         * how to stop; it stops with this version of the module too.
         */
        onConversation(listener) {
            tick(record);

            if (typeof listener !== "function") {
                throw new Error("pocket.onConversation: give it a function");
            }

            if (!live()) {
                return () => {};
            }

            let shown = store.state.conversationId;

            const hear = (id) => {
                try {
                    listener(id);
                } catch (error) {
                    console.error(`${record.title}: an onConversation listener failed`, error);
                }
            };

            const stop = store.subscribe((state) => {
                if (state.conversationId !== shown && liveRecord(record)) {
                    shown = state.conversationId;
                    hear(shown);
                }
            });

            record.disposers.push(stop);
            hear(shown);

            return stop;
        },
        /**
         * A page of the people's messages in the session the tab shows, oldest first: the newest `limit` (50 by default,
         * up to 200), or those before the cursor `before` that a page gave. Its `before` is null at the start. Rejects
         * with `status` 409 when the cursor is stale (the context changed), and with an AbortError when `signal` aborts.
         */
        async messages(options = {}) {
            tick(record);

            const { before = null, limit = 50, signal } = options ?? {};

            if (before !== null && !(typeof before === "string" && /^[1-9]\d*$/.test(before))) {
                throw new Error("pocket.messages: before is a cursor that a page gave, or null");
            }

            if (!Number.isInteger(limit) || limit < 1 || limit > MESSAGES_MAX) {
                throw new Error(
                    `pocket.messages: limit is a whole number from 1 to ${MESSAGES_MAX}`,
                );
            }

            const conversationId = store.state.conversationId;

            if (!live() || conversationId === null) {
                return Object.freeze({ conversationId, messages: [], before: null });
            }

            const query = new URLSearchParams({ limit: String(limit) });

            if (before !== null) {
                query.set("before", before);
            }

            const page = await api(`c/${conversationId}/messages?${query}`, undefined, { signal });
            const { view, me } = store.state;
            // Who wrote each: known only while the tab still shows that session.
            const authors = view.conversation?.id === conversationId ? view.authors : undefined;

            return Object.freeze({
                conversationId,
                before: page.before === null ? null : String(page.before),
                messages: page.messages.map((entry) => {
                    const text = writtenText(entry);
                    const userId = authors?.[entry.id];

                    return Object.freeze({
                        id: String(entry.id),
                        text: text.slice(0, MESSAGE_TEXT),
                        clipped: text.length > MESSAGE_TEXT,
                        by: Object.freeze({
                            id: userId ?? null,
                            name: entry.from ?? (userId === me?.id ? me?.name : null) ?? null,
                        }),
                        at: entry.at ?? null,
                    });
                }),
            });
        },
        /**
         * Scroll the transcript of the session the tab shows to a message, loading earlier entries first when needed,
         * and highlight it. Resolves true once it shows; false when it is not in this session's transcript, the session
         * changed, or a newer reveal came first. A sheet that shows closes.
         */
        reveal(id) {
            tick(record);

            const entryId = typeof id === "string" && /^[1-9]\d*$/.test(id) ? Number(id) : id;

            if (typeof entryId !== "number" || !Number.isSafeInteger(entryId) || entryId <= 0) {
                throw new Error("pocket.reveal: give it the id of a message");
            }

            if (!live() || store.state.conversationId === null) {
                return Promise.resolve(false);
            }

            return jumpToEntry(entryId, { quiet: true });
        },
        /**
         * How this browser shows one of this module's inputs (`web.presentEntry` on the server). `kind` is
         * `x.<module>.<name>`. With a mode, it sets it: `open` is the message, `folded` is one line, and `hidden` keeps
         * the turn and shows nothing until Find. The same mode again changes nothing. Without one, it returns this
         * browser's choice, or undefined when there is none yet (the row is folded then).
         */
        entryPresentation(kind, ...mode) {
            tick(record);

            if (mode.length === 0) {
                return modulePresentationMode(kind, { module: record.module });
            }

            setPresentationMode(kind, mode[0], { module: record.module });

            return undefined;
        },
        /** Open through the app's normal navigation; the server checks access on connection. */
        openConversation: (id, options) => {
            tick(record);

            const value = typeof id === "string" && /^[1-9]\d*$/.test(id) ? Number(id) : id;

            if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
                throw new Error("pocket.openConversation: give a positive conversation id");
            }

            // The artifact option names one of that session's artifacts; anything else in it is ignored.
            const artifact = typeof options?.artifact === "string" ? options.artifact : "";
            const version = options?.version;
            const dictate = options?.dictate === true;

            navigate(
                value,
                artifact === ""
                    ? undefined
                    : {
                          sheet: {
                              type: "viewer",
                              id: artifact,
                              ...(Number.isSafeInteger(version) && version > 0 ? { version } : {}),
                          },
                      },
            );

            // The session's message box starts dictation when it shows (`voice.js`), unless the person goes elsewhere
            // first: then the mic must not start when they come back.
            if (dictate) {
                const request = dictateInSession(value);
                let arrived = store.state.conversationId === value;
                const stop = store.subscribe((state) => {
                    if (!request.waits()) {
                        stop();
                    } else if (state.conversationId === value) {
                        arrived = true;
                    } else if (arrived) {
                        stop();
                        request.cancel();
                    }
                });
            }
        },
        /**
         * Call one of the module's routes: `api("status")` gets, `api("items", { name })` posts, and
         * `api("items/3", undefined, { method: "DELETE" })` deletes. Rejects with an error with the server's words, or
         * for a path that would lead out of the module's routes.
         */
        api: (path, body, options) => {
            // Counted at once, so that a loop of calls that holds the page is stopped; once it is, the call throws, as
            // the others do, so that a loop that only calls this ends too.
            tick(record);

            return (async () => api(routeOf(record.module, path), body, options))();
        },
        /**
         * The module's settings (`web.settings` on the server) as the person in this tab may read them: `{ fields,
         * values, set }`, with a secret's value left out (only whether it is `set`).
         */
        settings: () => {
            tick(record);

            return (async () => api(`extension-settings/${encodeURIComponent(record.module)}`))();
        },
        /** Hear when the owner changes the module's settings; returns how to stop. */
        onSettings(run) {
            tick(record);

            if (typeof run !== "function") {
                throw new Error("pocket.onSettings: give it a function");
            }

            const listener = { event: SETTINGS_EVENT, run: () => run() };

            if (live()) {
                record.listeners.add(listener);
            }

            return () => record.listeners.delete(listener);
        },
        /** Hear an event the module sends (`web.send` on the server); returns how to stop. */
        on(event, run) {
            tick(record);

            if (typeof event !== "string" || typeof run !== "function") {
                throw new Error("pocket.on: give it an event name and a function");
            }

            const listener = { event, run };

            if (live()) {
                record.listeners.add(listener);
            }

            return () => record.listeners.delete(listener);
        },
        /** A short notice, as the app's own: `info`, `warning`, or `error`. A few at a time (`NOTICES`). */
        notify(level, message) {
            tick(record);

            if (live()) {
                noticeFrom(record, LEVELS.has(level) ? level : "info", String(message));
            }
        },
        rail: (spec) => add("rail", spec),
        menu: (spec) => add("menu", spec),
        launcher: (spec) => add("launcher", spec),
        page: (spec) => add("page", spec),
        sheet: (spec) => add("sheet", spec),
        panel: (spec) => add("panel", spec),
        status: (spec) => add("status", spec),
        topbar: (spec) => add("topbar", spec),
        composerButton: (spec) => add("composerButton", spec),
        replyAction: (spec) => add("replyAction", spec),
        sessionChips: (spec) => add("sessionChips", spec),
        sessionAction: (spec) => add("sessionAction", spec),
        sessionFilter: (spec) => add("sessionFilter", spec),
        sessionSearch: (spec) => add("sessionSearch", spec),
        composerKey: (spec) => add("composerKey", spec),
        dictation: (spec) => add("dictation", spec),
        speech: (spec) => add("speech", spec),
        fence: (spec) => add("fence", spec),
        mathInline: (spec) => add("mathInline", spec),
        /** How this browser draws a surface component the module registered on the server (`web.surfaceComponent`). */
        surfaceComponent: (spec) =>
            add("surfaceComponent", { ...(spec ?? {}), id: String(spec?.type ?? "") }),
        /** Put text into the message box, after what is there, for the person to send: never sent by itself. */
        insertText(text, options) {
            tick(record);

            if (typeof text !== "string" || text.length > INSERT_MAX) {
                throw new Error(`pocket.insertText: give it text, up to ${INSERT_MAX} characters`);
            }

            if (live() && store.state.conversationId !== null) {
                insertIntoComposer(text, [], { inline: options?.inline === true });
            }
        },
        pip: Object.freeze({
            /** Give PiP text as the person's message: in its box to review, or sent after a tap (`askPipFrom`). */
            ask(text, options) {
                tick(record);

                if (typeof text !== "string" || text.trim() === "" || text.length > INSERT_MAX) {
                    throw new Error(`pocket.pip.ask: give it text, up to ${INSERT_MAX} characters`);
                }

                if (!live()) {
                    return Promise.resolve({
                        ok: false,
                        reason: "This version of the module is not loaded",
                    });
                }

                return askPipFrom(`the extension “${record.title}”`, text, options?.send === true);
            },
        }),
        /**
         * Hide or reorder a slot's items, the app's own too, for the people who load this module: what a person chooses
         * in Appearance → Layout wins. Again for the same slot replaces it; `remove` takes it back.
         */
        arrange(slot, arrangement) {
            tick(record);

            const current = arrangementOf(slot, arrangement);

            if (live()) {
                record.arrangements.set(slot, current);
                redraw();
            }

            return Object.freeze({
                remove() {
                    tick(record);

                    if (live() && record.arrangements.get(slot) === current) {
                        record.arrangements.delete(slot);
                        redraw();
                    }
                },
            });
        },
        /** How calls of one of its tools show: in a line in transcripts and peek tiles, and in a group's summary. */
        toolCall(spec) {
            tick(record);

            const current = toolCallOf(record, spec);

            if (current === null) {
                return Object.freeze({ remove() {} });
            }

            if (live()) {
                record.calls.set(current.tool, current);
                describersChanged();
                redraw();
            }

            return Object.freeze({
                remove() {
                    tick(record);

                    if (live() && record.calls.get(current.tool) === current) {
                        record.calls.delete(current.tool);
                        describersChanged();
                        redraw();
                    }
                },
            });
        },
        // Its own page and sheet only, and only while this version is loaded: a timer that outlived it opens or closes
        // nothing, not even the page of the version after it.
        openPage(id) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openPage: give it the id of one of its pages");
            }

            if (change()) {
                openPage(record.module, id);
            }
        },
        closePage() {
            tick(record);

            if (live() && store.state.page?.module === record.module && change()) {
                closePage();
            }
        },
        openPanel(id) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openPanel: give it the id of one of its panels");
            }

            if (change()) {
                openExtPanel(record.module, id);
            }
        },
        closePanel() {
            tick(record);

            if (live() && store.state.extPanel?.module === record.module && change()) {
                closeExtPanel();
            }
        },
        openSheet(id, props) {
            tick(record);

            if (!isId(id)) {
                throw new Error("pocket.openSheet: give it the id of one of its sheets");
            }

            if (props !== undefined && (typeof props !== "object" || props === null)) {
                throw new Error("pocket.openSheet: its props are an object");
            }

            if (change()) {
                openExtensionSheet(record.module, id, props);
            }
        },
        closeSheet() {
            tick(record);

            const sheet = store.state.sheet;

            if (live() && sheet?.type === "ext" && sheet.module === record.module && change()) {
                closeSheet();
            }
        },
        /**
         * Load a stylesheet from the browser module's folder (`look.css`); it goes with this version. One that does
         * not load says so in a notice.
         */
        style(path) {
            tick(record);

            if (!live()) {
                return;
            }

            const base = folder();
            let href;

            try {
                href = new URL(String(path), base);
            } catch {
                href = null;
            }

            if (
                href === null ||
                href.origin !== base.origin ||
                !href.pathname.startsWith(base.pathname)
            ) {
                throw new Error(
                    `pocket.style: ${JSON.stringify(String(path))} is not in the module's own folder`,
                );
            }

            // In the app's own layer (index.html), after its rules: it wins and loses against them by specificity and
            // order, as a stylesheet of its own would, and the theme's layer stays above both. The address is the URL
            // parser's, so it holds no quote or backslash to end the string early.
            const sheet = document.createElement("style");

            sheet.textContent = `@import url("${href.href.replace(/["\\\n]/g, encodeURIComponent)}") layer(pocket);`;
            sheet.dataset.extension = record.module;
            sheet.addEventListener("error", () => {
                if (live() && sheet.isConnected) {
                    console.warn(`${record.title}: ${href.href} did not load`);
                    noticeFrom(
                        record,
                        "warning",
                        `${record.title}: its stylesheet ${String(path)} did not load`,
                    );
                }
            });
            document.head.append(sheet);
            record.disposers.push(() => sheet.remove());
        },
        /** Run `dispose` when this version goes: an edit, or the module turned off. Gone or failed already: now. */
        onDispose(dispose) {
            tick(record);

            if (typeof dispose !== "function") {
                throw new Error("pocket.onDispose: give it a function");
            }

            if (!live()) {
                cleanUp(record, dispose);

                return;
            }

            record.disposers.push(dispose);
        },
    });
}

// ─── Tool calls: how a module's own tools show ───────────────────────────────

/**
 * A copy of what `pocket.toolCall` was given, once it holds; null from a server that does not say which tools are the
 * module's, where calls keep the default display. A module describes only the tools its own module installs, by the
 * very names Pi runs them by, so it never changes how another's calls show (a command shown as something else).
 */
function toolCallOf(record, spec) {
    if (typeof spec !== "object" || spec === null) {
        throw new Error("pocket.toolCall: give it an object");
    }

    const copy = { ...spec };
    const name = `pocket.toolCall ${String(copy.tool)}`;

    if (typeof copy.tool !== "string") {
        throw new Error("pocket.toolCall: give it the name of one of its tools");
    }

    if (record.tools === null) {
        return null;
    }

    if (!record.tools.includes(copy.tool)) {
        throw new Error(`${name}: it is not one of this module's tools`);
    }

    if (typeof copy.label !== "function") {
        throw new Error(`${name}: give it a label function`);
    }

    for (const field of ["subject", "summary"]) {
        if (copy[field] !== undefined && typeof copy[field] !== "function") {
            throw new Error(`${name}: ${field} is a function`);
        }
    }

    for (const field of ["icon", "iconPath"]) {
        if (copy[field] !== undefined && typeof copy[field] !== "string") {
            throw new Error(`${name}: ${field} is text`);
        }
    }

    return copy;
}

/** The module that describes a tool's calls, first in the server's order, and what it gave. */
function describerOf(tool) {
    for (const module of getOrder()) {
        const record = modules.get(module);

        // Only a tool its module still installs: one a newer version took away is no longer its own.
        if (
            liveRecord(record) &&
            record.calls.has(tool) &&
            (record.tools === null || record.tools.includes(tool))
        ) {
            return { record, spec: record.calls.get(tool) };
        }
    }

    return undefined;
}

/** Describers that failed, said once each in the console: they are asked again at every draw. */
const toldFailures = new Set();

/**
 * What a describer gives for a call's arguments (a copy, so it cannot change them), as one line of text up to `max`
 * long; undefined when it throws or gives anything else.
 */
function described(record, tool, field, run, args, max) {
    let value;

    try {
        value = run(structuredClone(args));
    } catch (error) {
        const key = `${record.module}:${tool}:${field}`;

        if (!toldFailures.has(key)) {
            toldFailures.add(key);
            console.error(`${record.title}: describing a ${tool} call (${field}) failed`, error);
        }

        return undefined;
    }

    if (typeof value !== "string") {
        return undefined;
    }

    const line = value.replace(/\s+/g, " ").trim();

    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

setCallDescriber((tool, args) => {
    const found = describerOf(tool);

    if (found === undefined) {
        return undefined;
    }

    const { record, spec } = found;
    const label = described(record, tool, "label", spec.label, args, 80);
    const subject =
        spec.subject === undefined
            ? ""
            : described(record, tool, "subject", spec.subject, args, 160);

    if (!label || subject === undefined) {
        return undefined;
    }

    return {
        label,
        subject,
        ...(spec.icon === undefined && spec.iconPath === undefined
            ? {}
            : { iconPath: pathOf(spec) }),
    };
});

setCallSummary((tool, args) => {
    const found = describerOf(tool);

    if (found?.spec.summary === undefined) {
        return undefined;
    }

    const { record, spec } = found;
    let kind;

    try {
        kind = spec.summary(structuredClone(args));
    } catch (error) {
        const key = `${record.module}:${tool}:summary`;

        if (!toldFailures.has(key)) {
            toldFailures.add(key);
            console.error(`${record.title}: summing up a ${tool} call failed`, error);
        }

        return undefined;
    }

    const word = (value) => typeof value === "string" && value.trim() !== "" && value.length <= 60;

    if (
        typeof kind !== "object" ||
        kind === null ||
        !word(kind.verb) ||
        (kind.noun !== undefined && !word(kind.noun)) ||
        (kind.by !== undefined && !word(kind.by))
    ) {
        return undefined;
    }

    return {
        verb: kind.verb.trim(),
        ...(kind.noun === undefined ? {} : { noun: kind.noun.trim() }),
        ...(kind.by === undefined ? {} : { by: kind.by }),
    };
});
