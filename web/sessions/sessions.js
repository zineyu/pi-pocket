// The session list, the navigation rail, and the phone's drawer: every session in priority, recency, folder, or
// archived order, with search, families, multi-selection, and bulk actions.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { useBack } from "../core/back.js";
import { sessionActions, sessionFilters, sessionFilterTest } from "../panels/extension-ui.js";
import { useDragToClose } from "../core/gestures.js";
import { PinnedRailShortcuts } from "./rail-pins.js";
import {
    ancestorMatches,
    atWork,
    belongsTo,
    breadcrumb,
    descendantCount,
    familyAttention,
    familyIndex,
    folderRoots,
    hasInlineChildren,
    NO_BRANCHES,
    recentRows,
    shortcutsMore,
} from "./session-tree.js";
import { nameOf } from "../sheets/paths.js";
import {
    actions,
    attempt,
    canSteer,
    notify,
    isUnread,
    scoped,
    store,
    openFamily,
    openId as markedOpen,
} from "../core/store.js";
import { finishedUnseen } from "../core/seen.js";
import { isPinned, prefs, setPrefs } from "../core/theme.js";
import {
    drawnFor,
    html,
    Icon,
    scrimPress,
    shortPath,
    useMinute,
    usePresence,
    useSide,
} from "../core/ui.js";
import {
    CLOSED_KEY,
    dismissFailures,
    firstItems,
    FOCUS_WAIT_MS,
    FOLDED_AT_FIRST,
    groupsOf,
    groupView,
    haystackOf,
    hitOf,
    Kept,
    LoadingSessions,
    markMatches,
    markRead,
    needOf,
    needOrder,
    needsYouCount,
    PAGE_SIZE,
    priorityGroups,
    readClosed,
    searchMarks,
    setArchived,
    todayStart,
    toSessions,
    truncate,
} from "./session-groups.js";
import {
    deselectInList,
    getPressedIn,
    LeadRow,
    MemoRow,
    MoreRow,
    NO_ACTIONS,
    previewFolder,
    ROW_ACTIONS_MAX,
    selectedInList,
    selectFromList,
    sessionAge,
    sessionMark,
    sessionStatus,
    setPressedIn,
    shortcutsMoreRow,
    teamOf,
} from "./session-row.js";
import {
    RailNav,
    ResizeHandle,
    subagentTotals,
    toggleBoard,
    workCounts,
    workState,
    workWords,
} from "./rail.js";
import { useSessionSelection } from "./session-selection.js";
import {
    drawerKept,
    listKept,
    moveFocus,
    SessionEmptyState,
    SessionListHeader,
    SessionPager,
    SessionSearchBar,
    SessionSelectBar,
    SessionTabsBar,
    tabOf,
} from "./session-list-chrome.js";

export {
    deselectInList,
    dismissFailures,
    markRead,
    needOf,
    RailNav,
    ResizeHandle,
    selectedInList,
    selectFromList,
    sessionAge,
    sessionMark,
    sessionStatus,
    setArchived,
    subagentTotals,
    toggleBoard,
    toSessions,
    workCounts,
    workState,
    workWords,
};

/**
 * Rows are `ROW_FLOOR` px tall at least. As the list's rows change wholly (it opens, another tab, a search starts or
 * ends), a screenful of them draws at once (`firstRows`), and the rest follow, `ROWS_PER_FRAME` at each frame: hundreds
 * of rows held the first frame up. They draw down to where the list was scrolled at once, as it opens and for a tab.
 */
const ROW_FLOOR = 28;
const ROWS_PER_FRAME = 40;
const firstRows = () => Math.ceil(innerHeight / ROW_FLOOR);

/**
 * How long the search's matches past the first screenful wait after a key: each key then changes the screenful only,
 * and the rest come once the typing pauses.
 */
const TYPING_PAUSE = 300;

/** Whether `after` holds the same values as `before`, key by key (both with the same keys). */
function sameValues(before, after) {
    for (const key in after) {
        if (!Object.is(before[key], after[key])) {
            return false;
        }
    }

    return true;
}

/** The rows a view drew last time (`drawnRows`), if they read all else as this draw does (`shared`); else none. */
function rowsBefore(before, view, shared) {
    return before[view] && shared.every((value, at) => Object.is(value, before[view].shared[at]))
        ? before[view].rows
        : new Map();
}

/** The store's keys rows depend on, through what `AllSessions` works out for them (`LIST_KEYS` but the sessions). */
const ROW_KEYS = [
    "server",
    "me",
    "pinned",
    "unread",
    "moving",
    "conversationId",
    "over",
    "peekSeen",
    "extensionsRev",
];

function AllSessions({ compact = false, explorer = null, canFind = false }) {
    const { sessions, sessionsLoaded, server, pinned } = store.state;
    const team = teamOf(sessions);
    const canStart = canSteer() && !scoped();
    const [query, setQueryState] = useState(
        () =>
            explorer?.query ??
            (compact ? (store.state.drawerReturn?.sideQuery ?? "") : listKept.query),
    );
    const [page, setPage] = useState(explorer?.page ?? 0);
    const [filter, setFilter] = useState(explorer?.filter ?? "all");
    const [sort, setSort] = useState(explorer?.sort ?? "new");
    const [tab, setTabState] = useState(
        () => (compact && store.state.drawerReturn?.sideTab) || tabOf(prefs().group),
    );

    useLayoutEffect(() => {
        if (compact && store.state.drawerReturn) {
            store.note({ drawerReturn: null });
        }
    }, []);
    const [closed, setClosed] = useState(readClosed);
    const folds = explorer ? null : compact ? drawerKept : listKept;
    const fresh = !folds || (compact && !store.state.drawerReturn);
    const [expandedFamilies, setExpandedFamilies] = useState(() =>
        fresh ? new Set() : folds.folds,
    );

    if (folds) {
        folds.folds = expandedFamilies;
    }

    const foldAnchor = useRef(null);
    const [asking, setAsking] = useState(null);
    const [answered, setAnswered] = useState(() => new Set());
    const [moved, setMoved] = useState(null);
    const [focusReview, setFocusReview] = useState(null);
    const [allNeeds, setAllNeeds] = useState(false);
    const opened = useRef({ id: null, slot: null, asked: false });
    const slotsShown = useRef(new Map());
    const askOrder = useRef([]);
    const openId = markedOpen();
    const tree = familyIndex(sessions);
    const [selected, setSelectedState] = useState(() => new Set());
    // Taps select rows instead of opening them: a selection started from a long press's sheet, on a touch screen.
    const [tapSelects, setTapSelects] = useState(false);
    // The selection as drags and clicks see it between renders; the row a Shift+click extends from; the row a Ctrl/⌘ press
    // already selected, whose click then does nothing; the rows in view, in order.
    const picked = useRef(selected);
    const anchor = useRef(null);
    const held = useRef(null);
    const visible = useRef([]);
    const list = useRef(null);
    const tabs = useRef(null);
    const needle = query.trim().toLowerCase();
    const archived = explorer ? filter === "archived" : tab === "archived";
    const searching = needle !== "";
    // How many rows draw now in each view, in its order (`firstRows`): the list's (`base`), again from the start with
    // each tab, and a search's (`matches`), with each search.
    const fills = useRef(null);
    const [, grow] = useState(0);
    // The list's sections while a search hides them (`Kept`), not drawn again until it ends.
    const wasSearching = useRef(false);
    // When a key last changed the search: its matches past the first screenful wait until the typing pauses.
    const typedAt = useRef(0);
    // What the search matched, marked by the browser (`searchMarks`).
    const marks = useRef([]);
    const drawnRows = useRef({ base: null, matches: null });
    // Each tab and the current search have separate positions. A short result must not erase the
    // position in the long list behind it. The drawer keeps its own positions until it closes.
    const scroll = useRef(compact || explorer ? {} : listKept.scroll).current;
    const scrollKey = searching ? "matches" : tab;
    const startFill = (key) => ({ rows: firstRows() + Math.ceil((scroll[key] ?? 0) / ROW_FLOOR) });

    if (fills.current?.tab !== tab) {
        fills.current = { tab, base: startFill(tab), matches: null };
    }

    fills.current.matches = searching ? (fills.current.matches ?? startFill("matches")) : null;

    const setQuery = (next) => {
        setPage(0);

        if (explorer) {
            explorer.query = next;
            explorer.page = 0;
        } else if (!compact) {
            listKept.query = next;
        }

        scroll.matches = 0;
        typedAt.current = performance.now();
        setQueryState(next);
    };

    useLayoutEffect(() => {
        if (!sessionsLoaded || !explorer?.seek || (!found && !base)) {
            return;
        }

        const at = (found ?? base).shown.findIndex((session) => session.id === explorer.focus);

        explorer.seek = false;

        if (at >= PAGE_SIZE) {
            explorer.page = Math.floor(at / PAGE_SIZE);
            setPage(explorer.page);
        }
    }, [sessionsLoaded]);

    useEffect(() => {
        list.current
            ?.querySelector('[data-id="' + CSS.escape(String(explorer?.focus)) + '"] .session')
            ?.focus();
    }, [page]);

    // Scrolled back to where it was, once its rows are there.
    useLayoutEffect(() => {
        if (sessionsLoaded && list.current && explorer) {
            list.current.scrollTop = explorer.scroll;
            const target =
                explorer.focus == null
                    ? null
                    : list.current.querySelector(
                          '[data-id="' + CSS.escape(String(explorer.focus)) + '"] .session',
                      );

            (target ?? list.current.closest(".sessions").querySelector(".family-heading")).focus({
                preventScroll: true,
            });
        }
    }, [sessionsLoaded]);

    useLayoutEffect(() => {
        if (!explorer && sessionsLoaded && list.current) {
            list.current.scrollTop = scroll[scrollKey] ?? 0;
        }
    }, [sessionsLoaded, tab, query]);

    const setSelected = (next) => {
        picked.current = next;
        setSelectedState(next);

        if (next.size === 0) {
            setTapSelects(false);
        }
    };

    // What Select in a held row's sheet does here; and what lets go of a press under way.
    const startSelect = useRef(null);
    const unpress = useRef(null);

    startSelect.current = {
        select: (id) => {
            anchor.current = id;
            setSelected(new Set([...picked.current, id]));
            setTapSelects(true);
        },
        clear: () => clearSelection(),
        count: () => picked.current.size,
    };

    useEffect(
        () => () => {
            unpress.current?.();

            if (getPressedIn() === startSelect) {
                setPressedIn(null);
            }
        },
        [],
    );

    const clearSelection = () => {
        anchor.current = null;
        setSelected(new Set());
    };

    const setTab = (next) => {
        if (next !== tab) {
            scroll.matches = 0;
        }

        setTabState(next);
        clearSelection();

        if (next !== "archived") {
            setPrefs({
                group: next === "folders" ? "folder" : next === "priority" ? "priority" : "recent",
            });
        }
    };

    // What changes the list's rows: the sessions and pins, the tab and the search, extensions' filters and words
    // (`extensionsRev`), and the day, which moves sessions between the day groups. Worked out again only when one of
    // them changes, not on every draw.
    const { extensionsRev, unread, peekSeen } = store.state;
    const minute = useMinute();
    const today = useMemo(todayStart, [minute]);
    const home = server?.home;

    const pins = useMemo(() => new Set(pinned), [pinned]);
    const askFolder = useMemo(
        () => previewFolder(asking, sessions, home),
        [asking, sessions, home],
    );
    // Use the access-filtered list, not the visible rows: a search or a fold must not change the context.
    const repeated = useMemo(() => {
        const folders = new Map();
        const titles = new Set();

        for (const session of sessions) {
            if (Boolean(session.archived) !== archived || !session.title) {
                continue;
            }

            if (folders.has(session.title) && folders.get(session.title) !== session.cwd) {
                titles.add(session.title);
            }

            folders.set(session.title, session.cwd);
        }

        return titles;
    }, [sessions, archived]);
    const attention = useMemo(
        () => familyAttention(tree, needOf),
        [tree, unread, peekSeen, server],
    );

    const listFor = (needle) => {
        const kept = sessionFilterTest();
        const ancestry = needle ? ancestorMatches(tree, needle) : null;
        const work = (s) => !s.archived && (pins.has(s.id) || atWork(s));
        const needs = (s) => !s.archived && needOf(s);
        const scope = explorer?.scope;
        const lead = scope && tree.nodes.get(Number(scope));
        const shown = sessions.filter((s) => {
            const node = tree.nodes.get(s.id);

            if (Boolean(s.archived) !== archived || (kept && !kept(s))) {
                return false;
            }

            if (
                scope &&
                !(
                    scope === "all" ||
                    (scope === "work" && work(s)) ||
                    (scope === "attention" && needs(s)) ||
                    belongsTo(node, lead)
                )
            ) {
                return false;
            }

            if (
                explorer &&
                !(
                    filter === "all" ||
                    (filter === "archived" && s.archived) ||
                    (filter === "pinned" && pins.has(s.id)) ||
                    (filter === "working" && atWork(s)) ||
                    (filter === "attention" && needs(s))
                )
            ) {
                return false;
            }

            return !needle || ancestry.has(node) || haystackOf(s, home).includes(needle);
        });

        // Linked shortcuts count and mark the ones past their limit (`overflow`) too.
        const groupRows = ({ overflow = [], ...group }) => {
            const rows = group.rows.map((session) => ({ session }));
            const hidden = [...rows, ...overflow.map((session) => ({ session }))];

            return { ...group, rows, total: hidden.length, hidden };
        };

        if (explorer || needle) {
            if (explorer && sort === "priority") {
                shown.sort(needOrder(store.state));
            } else if (explorer && sort === "old") {
                shown.sort((a, b) => a.updatedAt - b.updatedAt || a.id - b.id);
            } else {
                shown.sort((a, b) => b.updatedAt - a.updatedAt || a.id - b.id);
            }

            const last = Math.max(0, Math.ceil(shown.length / PAGE_SIZE) - 1);
            const at = explorer ? Math.min(last, page) : 0;
            const rows = shown.slice(at * PAGE_SIZE, (at + 1) * PAGE_SIZE);

            return {
                shown,
                kept,
                groups: [groupRows({ key: "flat", label: "Sessions shown", rows })],
                at,
                last,
            };
        }

        if (tab === "priority" && needle === "") {
            const openId = markedOpen();

            if (opened.current.id !== openId) {
                opened.current = {
                    id: openId,
                    slot: slotsShown.current.get(openId) ?? null,
                    asked: false,
                };
            }

            if (shown.some((session) => session.id === openId && session.waiting)) {
                opened.current.asked = true;
            }

            const { groups, slots } = priorityGroups(
                shown,
                { state: store.state, answered, team },
                opened.current,
                tree,
            );

            slotsShown.current = slots;
            askOrder.current = groups
                .filter((group) => group.slot === "needs")
                .flatMap((group) => group.rows.map((row) => row.session))
                .filter((session) => session.waiting && session.approval)
                .map((session) => session.id);

            return { shown, kept, groups };
        }

        const { shortcuts, overflow, roots } = recentRows(
            shown,
            tree,
            pinned,
            openId,
            expandedFamilies,
        );
        const recent = tab === "recent";
        const folders = tab === "folders";
        const topRows = recent ? roots : folders ? folderRoots(shown, tree, pinned) : shown;
        const groups = groupsOf(topRows, { tab, needle, home, pinned, today });

        if (recent && shortcuts.length) {
            groups.unshift({
                key: "linked-shortcuts",
                label: "Linked shortcuts",
                rows: shortcuts,
                overflow,
                more: shortcutsMoreRow(shortcutsMore(overflow, tree, pinned)),
            });
        }

        return {
            shown,
            kept,
            groups: groups.map(groupRows),
            work: shown.filter(work).length,
            needs: shown.filter(needs).length,
        };
    };

    const from = [
        sessions,
        pinned,
        tab,
        home,
        today,
        extensionsRev,
        explorer,
        page,
        filter,
        sort,
        unread,
        peekSeen,
        markedOpen(),
        store.state.server,
        answered,
        expandedFamilies,
    ];
    // The list as it is with no search (`base`), and a search's matches (`found`): a search keeps the list, hidden.
    const base = useMemo(
        () => (explorer && searching ? null : listFor("")),
        [...from, !!explorer && searching],
    );
    const found = useMemo(() => (searching ? listFor(needle) : null), [...from, needle]);
    const { shown, kept, groups, at = 0, last = 0 } = found ?? base;
    const shownIds = useMemo(() => new Set(shown.map((session) => session.id)), [shown]);
    const expandConfig = useMemo(
        () =>
            !explorer && !searching && (tab === "recent" || tab === "folders")
                ? {
                      tree,
                      expanded: expandedFamilies,
                      shownIds,
                      sameFolder: tab === "folders",
                      exclude: tab === "folders" ? pins : null,
                      canExpand: (group) => group.key !== "linked-shortcuts",
                  }
                : null,
        [explorer, searching, tab, tree, expandedFamilies, shownIds, pins],
    );

    const onlyQuiet =
        !explorer &&
        tab === "priority" &&
        base?.groups.length === 1 &&
        base.groups[0].slot === "quiet";

    // Folded groups: a group's key is in `closed`; Quiet starts folded unless it is the only Priority group, and `!key` there says it was opened.
    const isClosed = (key) =>
        key !== "flat" &&
        (closed.has(key) ||
            (FOLDED_AT_FIRST.has(key) &&
                !(key === "priority:quiet" && onlyQuiet) &&
                !closed.has(`!${key}`)));

    // Expand and sort a family once, not again for each frame that draws another batch of its rows.
    const views = useMemo(
        () =>
            new Map(
                groups.map((group) => [group, groupView(group, asking, allNeeds, expandConfig)]),
            ),
        [groups, asking, allNeeds, expandConfig],
    );
    const total = groups.reduce((sum, group) => sum + views.get(group).rows.length, 0);

    // The rest of the rows of the view that shows, a frame's worth at a time, until all are in.
    useLayoutEffect(() => {
        const fill = searching ? fills.current.matches : fills.current.base;

        if (fill.rows >= total) {
            fill.rows = Math.max(firstRows(), total);

            return undefined;
        }

        let frame = 0;

        const more = () => {
            frame = requestAnimationFrame(() => {
                fill.rows += ROWS_PER_FRAME;
                grow((count) => count + 1);
            });
        };

        const typing = searching ? typedAt.current + TYPING_PAUSE - performance.now() : 0;
        let timer = 0;

        if (typing > 0) {
            timer = setTimeout(more, typing);
        } else {
            more();
        }

        return () => {
            clearTimeout(timer);
            cancelAnimationFrame(frame);
        };
    });
    // Marked again after each draw while it searches, as rows come and go.
    useLayoutEffect(() => {
        if (searchMarks) {
            markMatches(list.current, needle, marks.current);
        }
    });
    useEffect(
        () => () => {
            if (searchMarks) {
                markMatches(null, "", marks.current);
            }
        },
        [],
    );

    visible.current = useMemo(
        () =>
            groups.flatMap((group) =>
                isClosed(group.key) ? [] : views.get(group).rows.map(({ session }) => session.id),
            ),
        [groups, closed, views, onlyQuiet],
    );
    const {
        chosen,
        tapping,
        order,
        numbers,
        span,
        pick,
        openLead,
        press,
        menu,
        select,
        restoring,
        canPinChosen,
        archiveChosen,
        allPinned,
        pinChosen,
        unreadChosen,
        markReadChosen,
        selecting,
    } = useSessionSelection({
        sessions,
        shown,
        pinned,
        tree,
        groups,
        views,
        explorer,
        selected,
        setSelected,
        tapSelects,
        picked,
        anchor,
        held,
        visible,
        list,
        scroll,
        startSelect,
        unpress,
        clearSelection,
        from,
        found,
    });

    const review = (id) => setAsking((now) => (now === id ? null : id));

    const answer = async (id, askId, allow) => {
        const ask = store.state.sessions.find((each) => each.id === id)?.approval;

        // The row answers the call it showed, never another: one answered elsewhere meanwhile is not answered for it.
        if (ask?.id !== askId) {
            notify(
                "info",
                "That call was answered elsewhere. Look at the next one before you answer it.",
            );

            return;
        }

        if (answered.has(ask.id)) {
            return;
        }

        const next = ask.count > 1 ? id : (askOrder.current.find((each) => each !== id) ?? null);
        const settle = (change) =>
            setAnswered((now) => {
                const copy = new Set(now);

                change(copy);

                return copy;
            });

        settle((copy) => copy.add(ask.id));

        if ((await attempt(() => actions.approve(ask.id, allow))) === undefined) {
            settle((copy) => copy.delete(ask.id));

            return;
        }

        notify("info", `${allow ? "Allowed" : "Denied"}: ${truncate(ask.subject, 60)}`);
        setMoved(id);
        setTimeout(() => setMoved((now) => (now === id ? null : now)), 2500);
        setAsking(next);
        setFocusReview(next ?? "list");
    };

    useEffect(() => {
        if (focusReview === null) {
            return;
        }

        const box = list.current;
        const target =
            focusReview === "list"
                ? box?.querySelector(".session-row[data-id] > button.session")
                : box?.querySelector(`[data-review="${focusReview}"]`);

        if (target) {
            target.focus();
            setFocusReview(null);

            return;
        }

        // Not drawn yet (the list has not heard of the answer): each draw looks again, and later the list takes the focus,
        // so it never stays on a button that went away.
        const timer = setTimeout(() => {
            (box?.querySelector(".session-row[data-id] > button.session") ?? box)?.focus();
            setFocusReview(null);
        }, FOCUS_WAIT_MS);

        return () => clearTimeout(timer);
    }, [focusReview, groups]);

    useEffect(() => {
        const pending = new Set(sessions.map((session) => session.approval?.id).filter(Boolean));

        setAnswered((now) =>
            [...now].every((id) => pending.has(id))
                ? now
                : new Set([...now].filter((id) => pending.has(id))),
        );

        if (
            asking !== null &&
            !sessions.some((session) => session.id === asking && session.approval)
        ) {
            setAsking(null);
        }
    }, [sessions]);

    const dismissOne = (id) => {
        const session = sessions.find((each) => each.id === id);

        if (session) {
            dismissFailures([session]);
        }
    };

    const dismissAll = (rows) => dismissFailures(rows.map((row) => row.session));

    const toggleFamily = (id, button = null) => {
        if (button) {
            foldAnchor.current = { button, id, top: button.getBoundingClientRect().top };
        }

        setExpandedFamilies((prev) => {
            const next = new Set(prev);

            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }

            return next;
        });
    };

    useLayoutEffect(() => {
        const anchor = foldAnchor.current;
        const box = list.current;

        foldAnchor.current = null;

        if (!anchor || !box) {
            return;
        }

        const button = anchor.button.isConnected
            ? anchor.button
            : [...box.querySelectorAll(`[data-family-toggle="${anchor.id}"]`)].find(
                  (each) => !each.closest('[data-key="linked-shortcuts"]'),
              );

        if (button) {
            box.scrollTop += button.getBoundingClientRect().top - anchor.top;
        }
    }, [expandedFamilies]);

    const toggleGroup = (key) => {
        const next = new Set(closed);

        if (isClosed(key)) {
            next.delete(key);
            next.add(`!${key}`);
        } else {
            next.add(key);
            next.delete(`!${key}`);
        }

        localStorage.setItem(CLOSED_KEY, JSON.stringify([...next]));
        setClosed(next);
    };

    // Priority's tab changes width with its count, so the marker is measured again when the count changes.
    const needCount = useMemo(
        () => needsYouCount(sessions),
        [sessions, unread, peekSeen, store.state.server],
    );
    const count = useMemo(() => sessions.filter((session) => !session.archived).length, [sessions]);
    const filters = sessionFilters();
    const filtersOn = filters.filter((filter) => filter.on);
    const steers = canSteer();
    // Made again only when extensions or this person's steering change.
    const extActions = useMemo(sessionActions, [extensionsRev, steers]);
    // The ones that also show as buttons on rows, the first few in the server's order of modules.
    const rowActions = useMemo(() => {
        const shown = extActions.filter((action) => action.row).slice(0, ROW_ACTIONS_MAX);

        return shown.length > 0 ? shown : NO_ACTIONS;
    }, [extActions]);
    // Rows' handlers that stay the same from draw to draw, so a row draws again only when what it shows changes. They
    // call this draw's `pick` and `select`, which see this draw's selection.
    const handlers = useRef(null);

    handlers.current = {
        pick,
        select,
        menu,
        review,
        answer,
        dismissOne,
        openLead,
        toggleFamily,
    };
    const [onPick] = useState(() => (event, id) => handlers.current.pick(event, id));
    const [onSelect] = useState(
        () => (event, id, setPressing) => handlers.current.select(event, id, setPressing),
    );
    const [onMenu] = useState(() => (event, id) => handlers.current.menu(event, id));
    const [onReview] = useState(() => (id) => handlers.current.review(id));
    const [onAnswer] = useState(
        () => (id, askId, allow) => handlers.current.answer(id, askId, allow),
    );
    const [onDismiss] = useState(() => (id) => handlers.current.dismissOne(id));
    const [onLead] = useState(() => (id) => handlers.current.openLead(id));
    const [onToggleFamily] = useState(
        () => (id, button) => handlers.current.toggleFamily(id, button),
    );
    const { me, moving } = store.state;
    const conversationId = markedOpen();

    // Rows as they were last drawn in each view, by session, with what each was drawn from. A row whose session and place
    // are as they were, in a view whose rows read all else as before (`shared`), is the same element again, which Preact
    // passes over: a search key, or the next frame's rows, then costs nothing for the hundreds of rows it keeps.
    const before = drawnRows.current;
    const shared = [
        tab,
        selected,
        minute,
        asking,
        answered,
        moved,
        steers,
        expandedFamilies,
        rowActions,
        ...ROW_KEYS.map((key) => store.state[key]),
    ];
    // The list's rows are not drawn while a search hides them, past the draw that hides them.
    const frozen = searching && wasSearching.current;

    // No closure of this draw holds the draw before's rows (`last` lives on the ref until the draw is done): each row
    // element keeps the tree it was first drawn in, whose handlers hold this draw's scope, and a scope that held the
    // rows before would keep every earlier tree, and the elements they had, for as long as the page stays.
    drawnRows.current = {
        base: frozen ? before.base : { shared, rows: new Map() },
        matches: searching ? { shared, rows: new Map() } : null,
        last: {
            base: rowsBefore(before, "base", shared),
            matches: rowsBefore(before, "matches", shared),
        },
    };
    useLayoutEffect(() => {
        drawnRows.current.last = null;
    });

    const rowOf = (
        { session },
        index,
        group,
        needle,
        view,
        depth = 0,
        crumb = "",
        branches = NO_BRANCHES,
    ) => {
        const node = tree.nodes.get(session.id);
        const kids = !explorer && !needle && node.children.length ? descendantCount(node) : null;
        const canExpand =
            expandConfig !== null &&
            expandConfig.canExpand(group) &&
            kids !== null &&
            kids > 0 &&
            hasInlineChildren(node, expandConfig);
        const familyExpanded = canExpand && expandedFamilies.has(session.id);
        const counts = attention.get(node);
        const trouble = (counts?.waiting ?? 0) + (counts?.failed ?? 0);
        const trail = (explorer || needle || group.key === "linked-shortcuts") && breadcrumb(node);
        const hit = hitOf(session, needle, home);
        const project =
            !hit &&
            !crumb &&
            !group.key.startsWith("dir:") &&
            session.cwd &&
            repeated.has(session.title);
        const details = [
            explorer && session.archived && "Archived",
            (explorer || group.key === "linked-shortcuts") && pins.has(session.id) && "Pinned",
            explorer && needOf(session) === "ask" && "Waiting",
            trail ||
                (explorer && shortPath(session.cwd, home)) ||
                (project && nameOf(shortPath(session.cwd, home))),
        ]
            .filter(Boolean)
            .join(" · ");
        const expanded = asking === session.id && group.slot === "needs";
        const place = {
            session,
            previewFolder: expanded && !details ? askFolder : "",
            kids,
            canExpand,
            familyExpanded,
            details,
            trouble,
            // Only the first nine show their number: a session moving up renumbers the rows it passes.
            number: numbers.get(session.id) < 9 ? numbers.get(session.id) : undefined,
            inTeam: team.has(session.id),
            slot: group.slot,
            depth,
            branchesKey: branches.length === 0 ? "" : branches.map((b) => (b ? "1" : "0")).join(""),
            crumb,
            hit,
            needle: searchMarks ? undefined : needle,
            folders: tab === "folders" && needle === "",
        };
        const kept = drawnRows.current.last[view].get(session.id);

        if (kept && sameValues(kept.place, place)) {
            drawnRows.current[view].rows.set(session.id, kept);

            return kept.row;
        }

        const open = session.id === conversationId;
        const unseen = finishedUnseen(session);
        const row = html`<${MemoRow}
            key=${session.id}
            session=${session}
            kids=${kids}
            details=${details}
            trouble=${trouble}
            index=${index}
            number=${place.number}
            ago=${sessionAge(session, unseen)}
            hit=${place.hit}
            needle=${place.needle}
            selected=${selected.has(session.id)}
            folders=${place.folders}
            onPick=${onPick}
            onSelect=${onSelect}
            onMenu=${onMenu}
            open=${open}
            pinned=${isPinned(session.id)}
            marked=${isUnread(session.id)}
            unread=${false}
            unseen=${unseen}
            moving=${moving[session.id] !== undefined}
            home=${home}
            meId=${me?.id}
            steers=${steers}
            depth=${depth}
            branches=${branches}
            crumb=${crumb}
            minute=${expanded || session.limited !== undefined ? minute : undefined}
            extensionsRev=${extensionsRev}
            slot=${group.slot}
            team=${place.inTeam}
            need=${group.slot === "needs" ? needOf(session) : null}
            expanded=${expanded}
            previewFolder=${place.previewFolder}
            familyExpanded=${familyExpanded}
            onToggleFamily=${canExpand ? onToggleFamily : null}
            answering=${session.approval !== undefined && answered.has(session.approval.id)}
            glow=${moved === session.id && group.slot !== "needs"}
            ownCall=${false}
            onReview=${onReview}
            onAnswer=${onAnswer}
            onDismiss=${onDismiss}
            rowActions=${rowActions}
        />`;

        drawnRows.current[view].rows.set(session.id, { place, row });

        return row;
    };

    /** A family's lead row, where Priority's group holds only some of its sessions. */
    const leadOf = (session) => {
        const node = tree.nodes.get(session.id);
        const counts = attention.get(node);

        return html`<${LeadRow}
            key=${"lead:" + session.id}
            session=${session}
            kids=${descendantCount(node)}
            trouble=${(counts?.waiting ?? 0) + (counts?.failed ?? 0)}
            onLead=${onLead}
        />`;
    };

    /**
     * The sections of one view (`base` or `matches`, for `needle`), with the rows its fill has drawn so far. The list's
     * own, while a search hides it, keeps its last ones (`Kept`).
     */
    const sectionsOf = (groups, needle, fill, view) => {
        let index = 0;

        return groups.map((group) => {
            const folded = isClosed(group.key);
            // Needs you does not fold: what waits there must show.
            const still = group.slot === "needs";
            const foldable = group.key !== "flat" && !still;
            const toggle = foldable ? () => toggleGroup(group.key) : undefined;
            const {
                rows,
                hidden,
                items: all,
            } = views.get(group) ?? groupView(group, asking, allNeeds);
            const first = index;
            const items = firstItems(all, Math.max(0, fill.rows - first));

            index += rows.length;
            const failedRows =
                group.slot === "needs"
                    ? group.rows.filter((row) => {
                          const need = needOf(row.session);

                          return (
                              need === "failed" ||
                              (need === "agents" &&
                                  steers &&
                                  (row.session.failedAgents ?? []).length > 0)
                          );
                      })
                    : [];
            const action =
                group.slot === "needs" && failedRows.length > 1
                    ? {
                          label: `Dismiss ${failedRows.length} failed`,
                          run: () => dismissAll(failedRows),
                      }
                    : group.slot === "ready"
                      ? {
                            label: "Mark all read",
                            run: () => markRead(group.rows.map((row) => row.session)),
                        }
                      : undefined;
            // A folded group hides its rows' marks: say when one waits for you or its run failed.
            const trouble = folded
                ? group.hidden
                      .map((row) => sessionMark(row.session).shape)
                      .find((shape) => shape === "waiting" || shape === "failed")
                : undefined;

            const head =
                group.key !== "flat" || (!explorer && (needle || tab === "archived"))
                    ? html`<${foldable ? "button" : "div"}
                          class=${`group-head ${group.slot === "needs" ? "attn" : ""}`}
                          data-part="session-group-head"
                          onClick=${toggle}
                          aria-expanded=${foldable ? !folded : undefined}
                      >
                          <span class="group-name" data-part="session-group-name">
                              ${
                                  typeof group.label === "string"
                                      ? html`<b>${still && !steers ? "Needs attention" : group.label}</b>`
                                      : group.label
                              }
                          </span>
                          ${
                              trouble &&
                              html`<span
                                  class=${`group-trouble ${trouble}`}
                                  role="img"
                                  aria-label=${trouble === "waiting" ? "A session is waiting" : "A session failed"}
                                  title=${trouble === "waiting" ? "A session here is waiting" : "A session here failed"}
                              ></span>`
                          }
                          <span class="group-count" data-part="session-group-count">
                              ${group.total}
                          </span>
                          ${
                              group.detail &&
                              !action &&
                              html`<span class="priority-detail">${group.detail}</span>`
                          }
                          ${foldable && html`<${Icon} name="down" size=${11} />`}
                      <//>`
                    : null;

            return html`<section
                class=${`session-group ${folded ? "closed" : ""} ${view === "base" && searching ? "kept" : ""}`}
                data-part="session-group"
                data-group=${group.slot}
                data-key=${group.key}
                key=${`${view}:${tab}:${group.key}`}
            >
                ${
                    action
                        ? html`<div class="group-bar" data-part="session-group-bar">
                            ${head}
                            <button
                                class="group-action"
                                data-part="session-group-action"
                                onClick=${action.run}
                            >
                                ${action.label}
                            </button>
                        </div>`
                        : head
                }
                <div class="group-body" inert=${folded}>
                    <div>
                        ${items.map((item, at) =>
                            item.kind === "lead"
                                ? leadOf(item.session)
                                : item.kind === "more"
                                  ? html`<${MoreRow}
                                        key=${"more:" + (item.opener ?? item.lead.id)}
                                        lead=${item.lead}
                                        count=${item.count}
                                        filter=${item.filter}
                                        depth=${item.depth ?? 1}
                                        branches=${item.branches ?? null}
                                        scope=${item.scope}
                                        opener=${item.opener}
                                        label=${item.label}
                                        first=${item.first ?? null}
                                    />`
                                  : rowOf(
                                        item.row,
                                        first + at,
                                        group,
                                        needle,
                                        view,
                                        item.depth,
                                        item.crumb,
                                        item.branches ?? NO_BRANCHES,
                                    ),
                        )}
                        ${
                            (hidden > 0 ||
                                (group.slot === "needs" &&
                                    allNeeds &&
                                    groupView(group, asking, false).hidden > 0)) &&
                            html`<button
                                class="more-needs"
                                data-part="session-more"
                                onClick=${() => setAllNeeds(hidden > 0)}
                            >
                                ${hidden > 0 ? `Show ${hidden} more` : "Show fewer"}
                            </button>`
                        }
                    </div>
                </div>
            </section>`;
        });
    };

    const baseSections =
        frozen || !base ? null : sectionsOf(base.groups, "", fills.current.base, "base");

    wasSearching.current = searching;

    const scopeTitle =
        explorer?.scope === "all"
            ? "Find any session"
            : explorer?.scope === "work"
              ? "Pinned & working"
              : explorer?.scope === "attention"
                ? "Needs attention"
                : (tree.nodes.get(Number(explorer?.scope))?.session.title ?? "Linked sessions");

    const turnPage = (next) => {
        if (next < 0 || next > last) {
            return;
        }

        explorer.page = next;
        explorer.focus = null;
        explorer.scroll = 0;
        list.current.scrollTop = 0;
        setPage(next);
    };

    const indexLabel = searching
        ? html`Filter sessions by these words <small class="muted">
              Titles, folders and more · Not messages
          </small>`
        : "Find any session";
    const routeButton = (scope, label, icon, query = "") => html`<button
        class="family-index-link"
        data-family-open=${scope}
        onClick=${(event) => openFamily(scope, query, event.currentTarget)}
    >
        <${Icon} name=${icon} size=${15} />
        <span>${label}</span>
        <${Icon} name="chevron" size=${14} />
    </button>`;

    return html`<div
        class=${`sessions ${explorer ? "family-explorer" : ""} ${compact ? "compact" : ""} ${tapping ? "tap-selecting" : ""}`}
        data-part="session-list"
    >
        <${SessionListHeader}
            explorer=${explorer}
            scopeTitle=${scopeTitle}
            sessionsLoaded=${sessionsLoaded}
            count=${count}
            canStart=${canStart}
        />
        <${SessionSearchBar}
            explorer=${explorer}
            query=${query}
            setQuery=${setQuery}
            list=${list}
            searching=${searching}
            filters=${filters}
        />
        <${SessionTabsBar}
            explorer=${explorer}
            filter=${filter}
            setFilter=${setFilter}
            sort=${sort}
            setSort=${setSort}
            turnPage=${turnPage}
            shown=${shown}
            at=${at}
            moveFocus=${moveFocus}
            tabs=${tabs}
            tab=${tab}
            setTab=${setTab}
            needCount=${needCount}
            steers=${steers}
        />
        ${
            filtersOn.length > 0 &&
            html`<div class="filter-note" data-part="session-filter-note" role="status">
                <span>Filtered by</span>
                ${filtersOn.map(
                    (filter) => html`<button
                        key=${filter.key}
                        class="filter-note-item"
                        title=${`Change or clear: ${filter.title}`}
                        aria-label=${`Filtered by ${filter.title}. Change or clear it`}
                        onClick=${() => filter.run()}
                    >
                        <b>${filter.title}</b>
                        <span class="filter-note-change">Change</span>
                    </button>`,
                )}
            </div>`
        }
        <div
            class="session-items"
            ref=${list}
            tabindex="-1"
            onKeyDown=${moveFocus}
            onScroll=${(event) => {
                if (explorer) {
                    explorer.scroll = event.currentTarget.scrollTop;
                } else {
                    scroll[scrollKey] = event.currentTarget.scrollTop;
                }
            }}
            onFocusIn=${(event) => {
                if (explorer && event.target.closest(".session-row")) {
                    explorer.focus = Number(event.target.closest(".session-row").dataset.id);
                }
            }}
        >
            ${!sessionsLoaded && html`<${LoadingSessions} />`}
            ${
                sessionsLoaded &&
                !explorer &&
                (searching || (tab === "recent" && tree.roots.length < sessions.length)) &&
                html`<div class="family-routes">
                ${routeButton("all", indexLabel, "search", query)}
                ${!searching && base.needs > 0 && routeButton("attention", "Needs attention · " + base.needs, "shield")}
                ${!searching && base.work > 0 && routeButton("work", "Pinned & working · View all " + base.work, "pin")}
            </div>`
            }
            <${SessionEmptyState}
                sessionsLoaded=${sessionsLoaded}
                shown=${shown}
                explorer=${explorer}
                searching=${searching}
                kept=${kept}
                archived=${archived}
                canFind=${canFind}
                query=${query}
                needle=${needle}
                canStart=${canStart}
            />
            ${
                sessionsLoaded &&
                !explorer &&
                tab === "priority" &&
                needle === "" &&
                shown.length > 0 &&
                !groups.some((group) => group.slot === "needs") &&
                html`<div class="priority-clear" data-part="session-clear">
                    <${Icon} name="check" size=${13} />
                    <span>${steers ? "Nothing needs you" : "Nothing needs attention"}</span>
                </div>`
            }
            ${searching && shown.length > 0 && sectionsOf(groups, needle, fills.current.matches, "matches")}
            <${Kept} hidden=${searching}>${baseSections}<//>
        </div>
        <${SessionPager} explorer=${explorer} last=${last} at=${at} turnPage=${turnPage} />
        <${SessionSelectBar}
            chosen=${chosen}
            archiveChosen=${archiveChosen}
            restoring=${restoring}
            canPinChosen=${canPinChosen}
            pinChosen=${pinChosen}
            allPinned=${allPinned}
            unreadChosen=${unreadChosen}
            markReadChosen=${markReadChosen}
            extActions=${extActions}
            clearSelection=${clearSelection}
        />
    </div>`;
}

const LIST_KEYS = [
    "sessions",
    "sessionsLoaded",
    "server",
    "me",
    "pinned",
    "unread",
    "moving",
    "conversationId",
    "over",
    "peekSeen",
    "appearance",
    "extensionsRev",
    "family",
];

/**
 * Drawn again only when what it reads changes (`LIST_KEYS`): not as an answer streams, nor for the chat, people, or
 * the connection. Back to the list and each reconnect change little of it.
 */
export const SessionList = drawnFor(LIST_KEYS, AllSessions);

/** The rail and the session list, sliding in from the left on narrow screens. */
export function Drawer() {
    const [open, leaving] = usePresence(store.state.drawer || null, 200);
    const ref = useRef(null);
    const close = () => store.set({ drawer: false });
    // A theme may slide it in from the right: it is dragged back that way.
    const side = useSide(ref);

    useBack(store.state.drawer === true, close);
    // Not under a row's actions, which a long press opens over it: the finger that opened them may still move.
    useDragToClose(ref, {
        dir: side,
        onClose: close,
        enabled: Boolean(open) && !leaving && !store.state.sheet,
    });
    // Esc closes it, as it does a sheet; one over it closes first.
    useEffect(() => {
        if (!open || leaving) {
            return undefined;
        }

        const onKey = (event) => {
            if (
                event.key === "Escape" &&
                !event.defaultPrevented &&
                !store.state.sheet &&
                !store.state.launcher
            ) {
                event.preventDefault();
                close();
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [open, leaving]);

    if (!open) {
        return null;
    }

    return html`<div class=${leaving ? "leaving" : ""} inert=${leaving}>
        <div
            class="overlay drawer-overlay"
            data-part="scrim"
            data-for="drawer"
            onMouseDown=${scrimPress(close)}
        >
            <aside
                class="drawer"
                data-part="drawer"
                data-state=${leaving ? "closing" : undefined}
                ref=${ref}
            >
                <${PinnedRailShortcuts} compact=${true} onPick=${close} />
                <${SessionList} compact=${true} />
            </aside>
        </div>
    </div>`;
}
