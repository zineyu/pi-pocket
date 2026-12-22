// Navigation rail, work/subagent summary badges, board toggles, and sidebar resize handle.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useTouchHoldToTalk } from "../pip/assistant-hold.js";
import { assistantEnabled, openAssistant } from "../pip/assistant-mode.js";
import { Avatar, initials } from "../core/avatar.js";
import { pipUnread } from "../pip/index.js";
import { PinnedRailShortcuts, resolvedRailPins } from "./rail-pins.js";
import {
    canSteer,
    closeSheet,
    navigate,
    isUnread,
    openSheet,
    scoped,
    store,
    workspaceOrder,
    openId as markedOpen,
    toggleNavigation,
} from "../core/store.js";
import { isRailPinned, motionLevel, setPrefs, SIDEBAR_WIDTH } from "../core/theme.js";
import {
    APPLE,
    dragWidth,
    drawnFor,
    html,
    Icon,
    railState,
    Slide,
    useScrollMore,
    useSide,
    useSlide,
} from "../core/ui.js";
import { failing, needsYouCount, toSessions } from "./session-groups.js";
import { sessionMark } from "./session-row.js";

/**
 * Subagents across the sessions, by state, as the rail counts them: archived sessions only while a subagent works
 * there, as the subagents board shows them.
 */
export function subagentTotals(sessions = store.state.sessions) {
    const totals = { working: 0, waiting: 0, failed: 0, stopped: 0, done: 0, dealt: 0 };

    for (const session of sessions) {
        const counts = session.subagents;

        if (!counts || (session.archived && !counts.working && !counts.waiting)) {
            continue;
        }

        for (const state of Object.keys(totals)) {
            totals[state] += counts[state] ?? 0;
        }
    }

    return totals;
}

export function workState(session) {
    const { shape } = sessionMark(session);

    if (shape === "waiting" || shape === "limited") {
        return "waiting";
    }

    if (shape === "working" || session.background > (session.backgroundQueued ?? 0)) {
        return "working";
    }

    return session.background > 0 ? "waiting" : null;
}

export function workCounts(sessions = store.state.sessions) {
    const counts = { working: 0, waiting: 0 };

    for (const session of sessions) {
        const state = session.archived ? null : workState(session);

        if (state) {
            counts[state]++;
        }
    }

    return counts;
}

export const workWords = ({ working, waiting }) =>
    [working && `${working} working`, waiting && `${waiting} waiting`].filter(Boolean).join(" · ");

/** Open a board in the conversation's place (`"subagents"` or `"running"`), or close it when it already shows. */
export const toggleBoard = (which = "subagents") =>
    store.set((state) =>
        state.board === which
            ? { board: false, boardAgents: null }
            : { board: which, boardAgents: null, drawer: false, page: null, sheet: null },
    );

// The second letter in lower case, in the sans face, so that "IO" does not read as 10.
function tileMark(title) {
    const [first = "?", second = ""] = initials(title);

    return first + second.toLowerCase();
}

/** The folded sidebar's sessions, numbered like Waybar's workspaces. */
function RailTiles() {
    const conversationId = markedOpen();
    const items = useRef(null);
    const order = workspaceOrder();
    // The tiles are as tall as each other: the open session's place in the order says where its marker goes.
    const at = order.findIndex((session) => session.id === conversationId);
    const indicator = useSlide(items, ".ws.active", "y", at);
    const more = useScrollMore();
    // One ref for both: the marker's slide reads the element, and the fades follow its scrolling.
    const [ref] = useState(() => (element) => {
        items.current = element;
        more(element);
    });
    const [hidden, setHidden] = useState({ up: 0, down: 0 });
    const [count] = useState(() => () => {
        const box = items.current?.getBoundingClientRect();
        let up = 0;
        let down = 0;

        for (const tile of items.current?.querySelectorAll(".ws") ?? []) {
            const rect = tile.getBoundingClientRect();

            if (rect.top < box.top - 1) {
                up++;
            } else if (rect.bottom > box.bottom + 1) {
                down++;
            }
        }

        setHidden((was) => (was.up === up && was.down === down ? was : { up, down }));
    });

    useEffect(() => {
        const box = items.current;
        const sizes = new ResizeObserver(count);

        sizes.observe(box);
        box.addEventListener("scroll", count, { passive: true });

        return () => {
            sizes.disconnect();
            box.removeEventListener("scroll", count);
        };
    }, []);

    useEffect(count, [order.length]);

    useEffect(
        () => items.current?.querySelector(".ws.active")?.scrollIntoView({ block: "nearest" }),
        [at],
    );

    const scroll = (dir) =>
        items.current?.scrollBy({
            top: dir * Math.max(36, items.current.clientHeight - 72),
            behavior: motionLevel() === "reduced" ? "auto" : "smooth",
        });

    const counter = (dir, n) => {
        const where = dir < 0 ? "above" : "below";
        const label = `${n} more ${n === 1 ? "session" : "sessions"} ${where}`;

        return html`<button
            type="button"
            class=${`rail-more ${where}`}
            tabindex="-1"
            title=${label}
            aria-label=${label}
            onClick=${() => scroll(dir)}
        >
            +${n}
        </button>`;
    };

    return html`<div class="rail-tiles" style=${`--tiles:${order.length}`}>
        <div class="rail-items" ref=${ref}>
            <${Slide} box=${indicator} />
            ${order.map((session, index) => {
                const title = session.title ?? "New session";
                const state = session.waiting
                    ? ", waiting"
                    : session.busy
                      ? ", working"
                      : session.failed
                        ? ", failed"
                        : session.background > 0
                          ? ", running commands in the background"
                          : "";

                return html`<button
                    key=${session.id}
                    class=${`ws ${session.id === conversationId ? "active" : ""} ${session.busy ? "busy" : ""} ${session.waiting ? "waiting" : ""} ${session.failed ? "failed" : ""} ${session.background > 0 ? "has-background" : ""}`}
                    style=${`--i:${index}`}
                    title=${`${title}${session.failed ? " (failed)" : ""}${index < 9 ? ` (Alt+${index + 1})` : ""}`}
                    aria-label=${`${title}${state}`}
                    aria-current=${session.id === conversationId ? "page" : undefined}
                    onClick=${() => navigate(session.id)}
                >
                    ${index < 9 ? index + 1 : html`<span class="ws-mark">${tileMark(title)}</span>`}
                    ${
                        session.failed &&
                        html`<${Icon} class="ws-failed" name="close" size=${9} stroke=${2.4} />`
                    }
                    ${
                        isUnread(session.id) &&
                        session.id !== conversationId &&
                        html`<span class="unread-dot"></span>`
                    }
                </button>`;
            })}
        </div>
        ${hidden.up > 0 && counter(-1, hidden.up)}
        ${hidden.down > 0 && counter(1, hidden.down)}
    </div>`;
}

/** The same four destinations stay in the desktop rail and the phone's bottom bar. */
function Rail({ folded = false, mobile = false }) {
    const { sessions, board, me, sheet, page, extPanel, pip, pipOpen, unread, peekSeen, server } =
        store.state;
    const canStart = canSteer() && !scoped();
    const { work, agents } = useMemo(
        () => ({ work: workCounts(sessions), agents: subagentTotals(sessions) }),
        [sessions],
    );
    const needs = useMemo(() => needsYouCount(sessions), [sessions, unread, peekSeen, server]);
    const keys = APPLE ? "⌘B" : "Ctrl+B";
    const more = useScrollMore();
    const root = useRef(null);
    const assistantHold = useTouchHoldToTalk({ onBeforeStart: closeSheet });
    const showAssistant = mobile && assistantEnabled();

    if (
        !sheet ||
        sheet.navigationRoot ||
        (!sheet.section && ["activity", "tools", "account", "menu", "places"].includes(sheet.type))
    ) {
        root.current = sheet?.type ?? null;
    }

    const boardPinned = !mobile && Boolean(board) && isRailPinned(`core:${board}`);
    const extPinnedOpen =
        !mobile &&
        Boolean(page || extPanel) &&
        resolvedRailPins().some((item) => item.id.startsWith("ext:") && item.open);
    const active = ["activity", "tools", "account"].includes(root.current)
        ? root.current
        : board
          ? boardPinned
              ? null
              : "activity"
          : page || extPanel
            ? extPinnedOpen
                ? null
                : "tools"
            : "sessions";

    const select = (id) => {
        if (id === "sessions") {
            if (sheet) {
                closeSheet();
            }

            if (mobile) {
                toSessions();
            } else if (store.state.family && !sheet && !board && !page) {
                toSessions();
            } else if (sheet || board || page) {
                store.set({ board: false, boardAgents: null, page: null });
                setPrefs({ sidebar: "open" });
            } else {
                setPrefs({ sidebar: folded ? "open" : "rail" });
            }
        } else {
            toggleNavigation({ type: id });
        }
    };

    const place = (id, label, icon, { title = label, description, count, alert, news } = {}) => {
        const current = id === active;
        const expanded =
            id === "sessions"
                ? mobile
                    ? undefined
                    : !folded
                : Boolean(sheet && root.current === id);

        return html`<button
            class=${`rail-button rail-place rail-${id} ${current ? "on" : ""}`}
            data-nav=${id}
            data-part="rail-button"
            data-state=${railState(id === "sessions" ? (mobile ? current : !folded) : current, id !== "sessions" && Boolean(count || news))}
            aria-current=${current ? "page" : undefined}
            aria-expanded=${expanded}
            aria-label=${description ?? label}
            title=${title}
            onClick=${() => select(id)}
        >
            ${icon}
            <span class="rail-label">${label}</span>
            ${
                count > 0 &&
                (id === "sessions"
                    ? html`<span class="rail-count attn" data-part="rail-needs">${count}</span>`
                    : html`<span class="rail-count">${count}</span>`)
            }
            ${alert && html`<span class="rail-trouble" aria-hidden="true"></span>`}
            ${news && html`<span class="rail-news" aria-hidden="true"></span>`}
        </button>`;
    };

    return html`<nav
        class=${`rail places-rail ${mobile ? "mobile-rail" : "desktop-rail"}`}
        data-part="rail"
        aria-label="Main navigation"
        ref=${more}
    >
        ${
            !mobile &&
            html`<button
                class="rail-brand"
                data-part="brand-mark"
                title="Home"
                aria-label="Home"
                onClick=${toSessions}
            >
                π
            </button>`
        }
        ${place("sessions", "Sessions", html`<${Icon} name="chat" size=${19} />`, {
            title: mobile ? "Sessions" : `Sessions (${keys})`,
            description: needs
                ? `Sessions, ${needs} ${needs === 1 ? "needs" : "need"} ${canSteer() ? "you" : "attention"}`
                : "Sessions",
            count: needs,
        })}
        ${
            folded &&
            canStart &&
            html`<button
                class="rail-button rail-new"
                data-part="rail-button"
                title="New session (Alt+N)"
                aria-label="New session"
                onClick=${() => openSheet({ type: "cwd", mode: "new" })}
            >
                <${Icon} name="plus" size=${19} />
            </button>`
        }
        ${folded && html`<${RailTiles} />`}
        ${place("activity", "Activity", html`<${Icon} name="pulse" size=${19} />`, {
            count: work.working + work.waiting,
            alert: failing(agents) > 0 || agents.waiting > 0,
            description: [
                "Activity",
                work.working &&
                    `${work.working} ${work.working === 1 ? "session" : "sessions"} working`,
                work.waiting && `${work.waiting} waiting`,
                failing(agents) > 0 &&
                    `${failing(agents)} failed ${failing(agents) === 1 ? "subagent" : "subagents"}`,
            ]
                .filter(Boolean)
                .join(", "),
        })}
        ${
            showAssistant &&
            html`<button
                type="button"
                class="rail-button rail-place rail-assistant"
                data-part="rail-button"
                data-assistant-trigger="rail"
                title="Assistant"
                aria-label="Assistant: tap to open, hold to talk"
                onPointerDown=${assistantHold.onPointerDown}
                onClick=${openAssistant}
            >
                <${Icon} name="mic" size=${19} />
                <span class="rail-label">Assistant</span>
            </button>`
        }
        ${place("tools", "Tools", html`<${Icon} name="grid" size=${19} />`, {
            news: server?.pip && (pip?.busy || (!pipOpen && pipUnread())),
        })}
        ${!mobile && html`<${PinnedRailShortcuts} />`}
        ${place(
            "account",
            "Account",
            me
                ? html`<${Avatar}
                      person=${me}
                      size=${20}
                  />`
                : html`<${Icon} name="users" size=${19} />`,
            { title: `${me?.name ?? "Account"}` },
        )}
    </nav>`;
}

/** The numbered sessions, badges, avatar, and selected destination, but not each streaming answer. */
const RAIL_KEYS = [
    "sessions",
    "users",
    "server",
    "me",
    "pinned",
    "unread",
    "peekSeen",
    "conversationId",
    "over",
    "appearance",
    "board",
    "pip",
    "pipOpen",
    "pipSeen",
    "page",
    "extPanel",
    "family",
    "sheet",
    "extensionsRev",
    "missing",
];

/** Drawn again only when what it reads changes (`RAIL_KEYS`): not as an answer streams. */
export const RailNav = drawnFor(RAIL_KEYS, Rail);

/** The sidebar's list is this wide at least and at most; the rail beside it stays 64px. */
const LIST_MIN = 204;
const LIST_MAX = 464;

/** Drag the sidebar's right edge to resize its list; a double click puts it back to its usual width. */
export function ResizeHandle() {
    const ref = useRef(null);
    // A theme may put the sidebar on the right: the handle goes to its other edge, and drags the other way.
    const side = useSide(ref, (handle) => handle.parentElement);

    const start = (event) => {
        if (event.button !== 0) {
            return;
        }

        event.preventDefault();
        const sidebar = event.currentTarget.parentElement;
        const box = sidebar.getBoundingClientRect();
        // The rail and the borders, which keep their width.
        const rest = sidebar.offsetWidth - (sidebar.querySelector(".sessions")?.offsetWidth ?? 0);
        // No wider than the stylesheet lets it be: 40% of the screen.
        const max = Math.min(LIST_MAX + rest, Math.max(SIDEBAR_WIDTH, innerWidth * 0.4));

        // The sidebar's own width as it moves; then `--sidebar-w` on the page's root (theme.js), once.
        dragWidth(event, {
            element: sidebar,
            property: "width",
            widthAt: (each) => {
                const across =
                    side === "right" ? box.right - each.clientX : each.clientX - box.left;

                return Math.round(Math.min(max, Math.max(LIST_MIN + rest, across)));
            },
            done: (width) => setPrefs({ sidebarWidth: width }),
        });
    };

    return html`<div
        class=${`resize-handle ${side === "right" ? "at-left" : ""}`}
        ref=${ref}
        role="separator"
        aria-orientation="vertical"
        title="Drag to resize"
        onPointerDown=${start}
        onDblClick=${() => setPrefs({ sidebarWidth: SIDEBAR_WIDTH })}
    ></div>`;
}
