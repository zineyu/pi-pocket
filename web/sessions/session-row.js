// Session list row rendering, family badges/branches, inline approval ask panel, and selection press state.
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { folderColor } from "../core/avatar.js";
import { sessionChips } from "../panels/extension-ui.js";
import { wholeOnTile } from "./peeks.js";
import { DraftLabel } from "./session-draft.js";
import { nameOf } from "../sheets/paths.js";
import {
    actions,
    navigate,
    notify,
    isUnread,
    store,
    openFamily,
    viewSynced,
} from "../core/store.js";
import { openApproval } from "../transcript/approvals.js";
import { finishedUnseen, fromServer } from "../core/seen.js";
import { formatWhen, html, Icon, memo, shortPath, timeAgo } from "../core/ui.js";
import { failing, linkedAtWork, subagentsTip, withMark } from "./session-groups.js";

/**
 * How long a finger rests on a row before its actions open; how far it may stray meanwhile (as far as a scroll, or the
 * drawer's drag); and how long before the row shows the press, so a scroll's start does not light it.
 */
export const PRESS_MS = 450;
export const PRESS_SLOP = 8;
export const PRESS_SHOWS_MS = 100;

let pressedIn = null;

/**
 * Select a session in the list where its row was held, and let taps there select more (or let go), as Ctrl/⌘+click
 * does with a mouse. From the sheet a long press opens.
 */
export function selectFromList(id) {
    pressedIn?.current?.select(id);
}

export function selectedInList() {
    return pressedIn?.current?.count() ?? 0;
}

export function deselectInList() {
    pressedIn?.current?.clear();
}

/**
 * The square at the start of a session's row: its folder's color, in the shape of where the session is. The first that
 * holds wins: a call waiting for you, a request waiting for its provider's limit to clear, Pi or its subagents at work, a failed run (solid while new, drawn once seen),
 * finished since this browser last looked or marked unread (solid), and read or never run (hollow).
 */
function stateMark(session, working, marked, unseen = finishedUnseen(session), team = false) {
    const fresh = marked || unseen;

    if (session.waiting) {
        return { shape: "waiting", label: "Waiting for approval" };
    }

    if (session.limited !== undefined) {
        return { shape: "limited", label: "Waiting to retry" };
    }

    if (session.busy || working) {
        return { shape: "working", label: "Working" };
    }

    if (team) {
        return { shape: "working", label: "Its linked sessions are working" };
    }

    if (session.failed) {
        return fresh
            ? { shape: "failed", label: "Failed, not read" }
            : { shape: "failed seen", label: "Failed" };
    }

    return fresh ? { shape: "fresh", label: "Not read" } : { shape: "seen", label: "" };
}

/** A row's state for themes (`data-state`), by its square's shape: a documented name that stays when the squares change. */
const ROW_STATES = {
    waiting: "waiting",
    limited: "limited",
    working: "working",
    failed: "failed",
    fresh: "done",
    seen: "idle",
};

/**
 * Sessions whose rows this page has drawn. A row rises in only the first time: back to the list on a phone builds the
 * list anew, and every row rising in again made it flicker. A session new to the page (started since) still rises in.
 */
const shownRows = new Set();

/**
 * Rows past this place show at once. They are out of sight as the list first draws, and each row that rose in was styled
 * again at every frame of its animation: hundreds of them, in a long list.
 */
const RISING_ROWS = 30;

/** A session's square, as its row in the list draws it (the home screen's Jump back in too). */
export function sessionMark(session) {
    const counts = session.subagents ?? {};

    return stateMark(
        session,
        (counts.working ?? 0) + (counts.waiting ?? 0) > 0,
        isUnread(session.id),
        undefined,
        teamOf(store.state.sessions).has(session.id),
    );
}

/** `linkedAtWork` of the list, worked out again only when the list changes. */
let teamFor = { sessions: null, team: new Set() };

export function teamOf(sessions) {
    if (teamFor.sessions !== sessions) {
        teamFor = { sessions, team: linkedAtWork(sessions) };
    }

    return teamFor.team;
}

/** Chain-link icon for linked sessions so they stay distinct from subagents' fork icon. */
const LINK_ICON =
    "m9.7 14.3 4.6-4.6 M9.2 10.1l-2.1 2.1a3.8 3.8 0 0 0 5.4 5.4l2.1-2.1 M14.8 13.9l2.1-2.1a3.8 3.8 0 0 0-5.4-5.4L9.4 8.5";

/** Decorative tree connector lines (`│`, `├`, `└`) for linked rows and "+N more" rows. */
function SessionBranches({ branches }) {
    if (!branches || branches.length === 0) {
        return null;
    }

    const visible = branches.slice(-3);

    return html`<span class="session-branches" data-part="session-branches" aria-hidden="true">
        ${visible.map(
            (continues, index) => html`<span
                class=${`${continues ? "continues" : ""} ${index === visible.length - 1 ? "elbow" : ""}`}
            ></span>`,
        )}
    </span>`;
}

/** A parent's count on its row's one line: link icon, count, optional attention dot, and chevron when inline-expandable. */
function familyCount(kids, trouble, chevron = false) {
    return html`
        <${Icon} path=${LINK_ICON} size=${11} />
        <span class="fold-count">${kids.toLocaleString()}</span>
        ${trouble > 0 && html`<span class="fold-alert"></span>`}
        ${chevron && html`<${Icon} name="down" size=${10} class="fold-chevron" />`}
    `;
}

/**
 * The parent's linked-session button: expands/collapses its children inline when `onToggle` is supplied,
 * or opens the Family Explorer (Priority leads, archived-only links, or cross-folder families).
 */
function familyButton(id, kids, trouble, { expanded = false, onToggle = null } = {}) {
    if (onToggle && kids > 0) {
        const verb = expanded ? "Collapse" : "Expand";
        const noun = kids === 1 ? "linked session" : "linked sessions";
        const label = `${verb} ${kids} ${noun}${trouble ? `, ${trouble} need attention` : ""}`;

        return html`<button
            class=${`session-fold ${expanded ? "expanded" : "folded"}`}
            data-part="session-fold"
            data-family-toggle=${id}
            aria-expanded=${expanded}
            aria-label=${label}
            title=${`${kids.toLocaleString()} linked${trouble ? `, ${trouble} need attention` : ""}`}
            onClick=${(event) => onToggle(id, event.currentTarget)}
        >
            <span class="family-browse-label">${familyCount(kids, trouble, true)}</span>
        </button>`;
    }

    const label =
        kids === 0
            ? "Browse archived links"
            : `Browse ${kids} linked sessions${trouble ? `, ${trouble} need attention` : ""}`;

    return html`<button
        class="session-fold"
        data-part="session-fold"
        data-family-open=${"row-" + id}
        aria-label=${label}
        title=${kids === 0 ? "Archived links only" : `${kids.toLocaleString()} linked${trouble ? `, ${trouble} need attention` : ""}`}
        onClick=${(event) => openFamily(id, "", event.currentTarget, kids === 0 ? "archived" : "all")}
    >
        <span class="family-browse-label">${familyCount(kids, trouble, false)}</span>
    </button>`;
}

/** A row's inline style: where it rises in, its indent under a lead, and how wide its count is (for what sits beside it). */
/** No extension buttons on a row: the same array each time, so a memoized row does not draw again for it. */
export const NO_ACTIONS = Object.freeze([]);
/** The most extension buttons a row shows (`pocket.sessionAction` with `row`): the rest stay in its menu. */
export const ROW_ACTIONS_MAX = 2;

function rowStyle(arrival, depth, kids, trouble, chevron = false) {
    const style = [
        arrival === null ? "" : `--i:${arrival}`,
        depth > 0 ? `--linked-depth:${depth}` : "",
        kids === null
            ? ""
            : `--fold-w:${Math.ceil(25 + 6.6 * kids.toLocaleString().length + (trouble > 0 ? 9 : 0) + (chevron ? 13 : 0))}px`,
    ].filter(Boolean);

    return style.length > 0 ? style.join(";") : undefined;
}

/**
 * The lead of a family in Priority, where the group holds only some of its sessions: a muted row that opens it, with
 * its count. It is not a session of the group, so it has no `data-id`, no selection, and no number.
 */
export const LeadRow = memo(function LeadRow({ session, kids, trouble, onLead }) {
    const title = session.title ?? "New session";

    return html`<div
        class="session-row lead-row with-fold"
        data-part="session-lead"
        data-lead=${session.id}
        style=${rowStyle(null, 0, kids, trouble)}
    >
        <button
            class="session lead"
            data-part="session-lead-button"
            title=${title}
            onClick=${() => onLead(session.id)}
        >
            <span class="session-mark">
                <span
                    class=${`state-mark ${sessionMark(session).shape}`}
                    style=${`--folder:${folderColor(session.cwd)}`}
                    aria-hidden="true"
                ></span>
            </span>
            <span class="session-title">${title}</span>
            <span class="session-side">
                <span class="fold-gap" aria-hidden="true">${familyCount(kids, trouble)}</span>
            </span>
        </button>
        ${familyButton(session.id, kids, trouble)}
    </div>`;
});

/**
 * What a lead has past the few shown in a Priority group: its family's index, filtered where it can. Recent's
 * linked shortcuts give their own index (`scope`), Back's target (`opener`), and `label`.
 */
export const MoreRow = memo(function MoreRow({
    lead,
    count,
    filter,
    depth = 1,
    branches = null,
    scope = lead.id,
    opener = "more-" + lead.id,
    label = `${count} more linked sessions of ${lead.title ?? "New session"}`,
    first = null,
}) {
    return html`<div
        class="session-row family-more-row"
        data-part="session-more-family"
        style=${`--linked-depth:${depth}`}
    >
        <${SessionBranches} branches=${branches} />
        <button
            class="family-more"
            data-family-open=${opener}
            data-family-first=${first ?? undefined}
            aria-label=${label}
            onClick=${(event) => openFamily(scope, "", event.currentTarget, filter)}
        >
            +${count.toLocaleString()} more
        </button>
    </div>`;
});

/** Recent's linked shortcuts past their limit (`shortcutsMore`) as the props of a `MoreRow`, or `null`. */
export function shortcutsMoreRow(more) {
    if (!more) {
        return null;
    }

    const what = { working: "working", pinned: "pinned" }[more.filter] ?? "pinned or working";
    const noun = more.count === 1 ? "linked session" : "linked sessions";
    const of = more.lead ? ` of ${more.lead.title ?? "New session"}` : "";

    return { ...more, opener: "more-shortcuts", label: `${more.count} more ${what} ${noun}${of}` };
}

/** A run can end long after its session moved up the list. Date the wait or run when known. */
function sessionTime(session, unseen) {
    if (session.waiting) {
        return session.approval?.at ?? session.card?.at ?? session.updatedAt;
    }

    if (session.busy) {
        return session.runAt ?? session.updatedAt;
    }

    return (session.failed || unseen ? session.endedAt : undefined) ?? session.updatedAt;
}

export function sessionAge(session, unseen) {
    return timeAgo(fromServer(sessionTime(session, unseen)));
}

/** The list and Home use the same terms. A run end does not say the task succeeded. */
export function sessionStatus(
    session,
    { failed = failing(session.subagents ?? {}), marked, unseen, unread, mark, slot },
) {
    if (session.waiting) {
        if (session.approval) {
            return session.approval.form
                ? { text: "Question", label: "Waiting for an answer" }
                : { text: "Approval", label: "Waiting for approval" };
        }

        return session.card ? { text: "Input", label: "Waiting for input" } : { text: "Waiting" };
    }

    if (session.failed && (unseen || marked)) {
        return { text: "Failed", label: "Failed, not read", alert: true };
    }

    if (failed > 0) {
        return { text: failed === 1 ? "Agent failed" : "Agents failed", alert: true };
    }

    if (session.limited !== undefined) {
        return { text: "At limit", label: mark.label };
    }

    if (mark.shape === "working" || session.background > 0) {
        if (mark.shape !== "working" && session.backgroundQueued === session.background) {
            return { text: "Queued" };
        }

        return slot === "working"
            ? null
            : {
                  text: "Working",
                  label:
                      mark.shape === "working" ? mark.label : "Running commands in the background",
              };
    }

    if (session.failed) {
        return { text: "Failed" };
    }

    if (unseen) {
        return { text: session.stopped ? "Stopped" : "Run ended", showsUnread: true };
    }

    return unread || marked ? { text: unread ? "New chat" : "Unread", showsUnread: true } : null;
}

/**
 * One session: its folder's color in the shape of its state, its title, then work counts, who else is there,
 * and a state and time where they fit. Its folder and model are in its tooltip.
 * Memoized (`memo`): it reads nothing of the store as it draws, only its props, which `AllSessions` works
 * out for it. `ago` draws it again as its time ago changes, `minute` as the minute turns (only for a row that shows a
 * call's age or a limit's time), and `extensionsRev` as extensions' chips and words change.
 */
function SessionRow({
    session,
    kids,
    details,
    trouble,
    index,
    number,
    ago,
    hit,
    needle,
    selected,
    folders,
    onPick,
    onSelect,
    onMenu,
    open,
    pinned,
    marked,
    unread,
    unseen,
    moving,
    home,
    meId,
    steers,
    depth,
    branches,
    crumb,
    slot,
    team,
    need,
    expanded,
    previewFolder,
    familyExpanded,
    onToggleFamily,
    answering,
    glow,
    ownCall,
    onReview,
    onAnswer,
    onDismiss,
    rowActions = NO_ACTIONS,
}) {
    // Where it rises in, in turn, when it is new to this page; null when it shows as it was.
    const [arrival] = useState(() => {
        const fresh = !shownRows.has(session.id) && index < RISING_ROWS;

        shownRows.add(session.id);

        return fresh ? index : null;
    });
    // A finger held on it, before its actions open: the list's press sets it, and only this row draws again.
    const [pressing, setPressing] = useState(false);
    const title = session.title ?? "New session";
    const draftId = useId();
    const name = html`<${DraftLabel} session=${session} labelId=${draftId} />${withMark(title, needle)}`;
    const path = shortPath(session.cwd, home);
    const where = [
        session.worktree ? `${path} ⎇ ${session.worktree.branch}` : path,
        session.model,
    ].filter(Boolean);
    // What extensions show on the row, under its title.
    const chips = sessionChips(session);

    const counts = session.subagents ?? {};
    const live = (counts.working ?? 0) + (counts.waiting ?? 0);
    const failed = failing(counts);
    // Failed subagents alone are not said again where the row's status says "Agent failed" (`sessionStatus`).
    const agentsSaid =
        failed > 0 &&
        !(session.failed && (unseen || marked)) &&
        !(slot === "working" && session.limited !== undefined);
    const fork = !session.waiting && (live > 0 || (failed > 0 && !agentsSaid));
    const mark = stateMark(session, live > 0, marked, unseen, team);
    const ask = need === "ask" ? session.approval : undefined;
    const canReview = meId != null && steers;
    const previewLabel = canReview ? "Review" : "View";
    // A card Pi waits on, when no call waits for approval there: it opens where the card is.
    const card = need === "ask" && ask === undefined ? session.card : undefined;
    const names = (session.failedAgents ?? []).map((agent) => agent.name);
    const why =
        need === "ask"
            ? ask
                ? piQuestion(ask)
                    ? ask.subject
                    : `${ask.tool} · ${ask.subject}`
                : card && `Card · ${card.title}`
            : need === "failed"
              ? `Run failed${session.failure ? `: ${session.failure}` : ""}`
              : need === "agents"
                ? failed === 1 && names.length > 0
                    ? `Subagent ${names[0]} failed`
                    : `${failed} subagents failed`
                : undefined;
    // A failed subagent is dealt with by someone who steers; a failed run is only seen, which anyone can do.
    const dismisses =
        need === "failed" ||
        (need === "agents" && steers && (session.failedAgents ?? []).length > 0);
    const limit =
        slot === "working" && session.limited !== undefined
            ? formatWhen(fromServer(session.limited))
            : undefined;
    const status = limit
        ? null
        : sessionStatus(session, { failed, marked, unseen, unread, mark, slot });
    const label = status?.label ?? status?.text ?? mark.label;
    const timestamp = new Date(sessionTime(session, unseen)).toLocaleString();
    const showAge =
        !limit && (!status || (kids === null && !fork && !session.background && ago.length <= 3));
    const tip = [title, why || status?.text, ...(folders ? where.reverse() : where)]
        .filter(Boolean)
        .join(" · ");

    const inlineFold = Boolean(onToggleFamily && kids > 0);
    // Extensions' buttons on the row (`pocket.sessionAction` with `row`), not where Review or Dismiss is.
    const acts = slot === "needs" ? NO_ACTIONS : rowActions;
    const style = rowStyle(arrival, depth, kids, trouble, inlineFold);

    return html`<div
        class=${`session-row ${acts.length > 0 ? "with-acts" : ""} ${kids !== null ? "with-fold" : ""} ${arrival === null ? "" : "arriving"} ${slot === "needs" ? "needs-you" : ""} ${expanded ? "asking" : ""} ${glow ? "glow" : ""} ${open ? "active" : ""} ${selected ? "selected" : ""} ${pressing ? "pressing" : ""} ${moving ? "moving" : ""} ${marked ? "marked-unread" : ""} ${unseen ? "unseen" : ""} ${chips.length > 0 ? "with-chips" : ""}`}
        data-part="session-row"
        data-state=${ROW_STATES[mark.shape.split(" ")[0]]}
        data-id=${session.id}
        data-linked-depth=${depth > 0 ? depth : undefined}
        style=${acts.length > 0 ? [style, `--acts:${acts.length}`].filter(Boolean).join(";") : style}
        onKeyDown=${expanded ? closeReview : undefined}
    >
        <${SessionBranches} branches=${branches} />
        <button
            class=${`session ${unread ? "unread" : ""}`}
            data-part="session-button"
            aria-current=${open ? "page" : undefined}
            aria-describedby=${draftId}
            onPointerDown=${(event) => onSelect(event, session.id, setPressing)}
            onClick=${(event) => onPick(event, session.id)}
            onContextMenu=${(event) => onMenu(event, session.id)}
            title=${tip}
        >
            <span class="session-mark">
                ${
                    selected
                        ? html`<span
                            class="state-check"
                            role="img"
                            aria-label=${label ? `Selected, ${label}` : "Selected"}
                        >
                            <${Icon} name="check" size=${9} />
                        </span>`
                        : html`<span
                            class=${`state-mark ${mark.shape}`}
                            data-part="session-mark"
                            style=${`--folder:${folderColor(session.cwd)}`}
                            role=${label ? "img" : undefined}
                            aria-label=${label || undefined}
                            aria-hidden=${label ? undefined : "true"}
                        ></span>`
                }
            </span>
            <span
                class=${`session-title ${hit || details ? "with-hit" : ""} ${details ? "with-context" : ""} ${crumb ? "with-crumb" : ""}`}
            >
                ${
                    hit || details
                        ? html`<span class="session-name">${name}</span>
                            <span class="session-hit">
                                ${withMark([details, hit].filter(Boolean).join(" · "), needle)}
                            </span>`
                        : crumb
                          ? html`<span class="session-name">${name}</span>
                              <span class="session-hit session-crumb" data-part="session-crumb">
                                  ${crumb}
                              </span>`
                          : name
                }
            </span>
            <span class="session-side">
                ${
                    fork &&
                    html`<span
                        class=${`session-fork ${live > 0 ? "" : "failed"}`}
                        title=${subagentsTip(counts)}
                    >
                        <${Icon} name="fork" size=${10} />${live > 0 ? live : failed}
                    </span>`
                }
                ${
                    session.background > 0 &&
                    html`<span
                        class="session-background"
                        title=${`${session.background} ${session.background === 1 ? "command runs" : "commands run"} in the background`}
                    >
                        <${Icon} name="terminal" size=${10} />${session.background}
                    </span>`
                }
                ${
                    slot !== "needs" &&
                    (unread || marked) &&
                    !status?.showsUnread &&
                    html`<span
                        class="unread-dot"
                        title=${marked ? "Marked unread" : "New chat messages"}
                    ></span>`
                }
                ${
                    limit &&
                    html`<span
                        class="session-limit"
                        data-part="session-limit"
                        title=${`Next try at ${limit}`}
                    >
                        <${Icon} name="clock" size=${10} />${limit}
                    </span>`
                }
                ${
                    status &&
                    html`<span
                        class=${`session-status ${status.alert ? "failed" : ""}`}
                        title=${timestamp}
                        aria-hidden="true"
                    >${status.text}</span>`
                }
                ${showAge && html`<span class="session-time" title=${timestamp}>${ago}</span>`}
                ${
                    number !== undefined &&
                    number < 9 &&
                    html`<kbd class="session-num">${number + 1}</kbd>`
                }
                ${
                    kids !== null &&
                    html`<span class="fold-gap" aria-hidden="true">
                        ${familyCount(kids, trouble, inlineFold)}
                    </span>`
                }
            </span>
        </button>
        ${
            kids !== null &&
            familyButton(session.id, kids, trouble, {
                expanded: familyExpanded,
                onToggle: onToggleFamily,
            })
        }
        ${
            chips.length > 0 &&
            html`<span class="session-chips" data-part="session-chips">
                ${chips.map((chip) =>
                    chip.run
                        ? html`<button
                            key=${chip.key}
                            type="button"
                            class="session-chip"
                            data-part="session-chip"
                            title=${chip.title}
                            onClick=${chip.run}
                        >
                            <span class="session-chip-text">${chip.label}</span>
                        </button>`
                        : chip.more
                          ? html`<button
                                key=${chip.key}
                                type="button"
                                class="session-chip more"
                                data-part="session-chip"
                                title=${chip.title}
                                aria-label=${`${chip.label} more: ${chip.title}`}
                                onClick=${(event) => {
                                    event.stopPropagation();
                                    notify("info", chip.title);
                                }}
                            >
                                <span class="session-chip-text">${chip.label}</span>
                            </button>`
                          : html`<span
                                key=${chip.key}
                                class="session-chip"
                                data-part="session-chip"
                                title=${chip.title}
                                onPointerDown=${(event) => onSelect(event, session.id, setPressing)}
                                onClick=${(event) => onPick(event, session.id)}
                                onContextMenu=${(event) => onMenu(event, session.id)}
                            >
                                <span class="session-chip-text">${chip.label}</span>
                            </span>`,
                )}
            </span>`
        }
        ${
            acts.length > 0 &&
            html`<span class="session-actions" data-part="session-actions">
                ${acts.map(
                    (action) =>
                        html`<button
                            key=${action.key}
                            type="button"
                            class="session-act"
                            data-part="session-action"
                            title=${action.title}
                            aria-label=${action.title}
                            onClick=${() => action.run([session.id])}
                        >
                            <${Icon} path=${action.iconPath} size=${14} />
                        </button>`,
                )}
            </span>`
        }
        ${
            need === "ask" &&
            ask &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill attn"
                    data-part="session-review"
                    data-review=${session.id}
                    aria-label=${`${previewLabel}: ${title}`}
                    aria-expanded=${expanded}
                    onClick=${() => onReview(session.id)}
                >
                    ${previewLabel}
                </button>
            </span>`
        }
        ${
            card &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill attn"
                    data-part="session-card"
                    title="Open the card Pi waits on"
                    onClick=${() => navigate(card.conversationId)}
                >
                    Open
                </button>
            </span>`
        }
        ${
            need !== null &&
            need !== "ask" &&
            dismisses &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill dismiss"
                    data-part="session-dismiss"
                    title=${`Dismiss: ${why}`}
                    aria-label=${`Dismiss: ${why}`}
                    onClick=${() => onDismiss(session.id)}
                >
                    <${Icon} name="close" size=${12} /><span>Dismiss</span>
                </button>
            </span>`
        }
        ${
            expanded &&
            ask &&
            html`<${NeedAsk}
                session=${session}
                ask=${ask}
                folder=${previewFolder}
                showAge=${showAge}
                meId=${meId}
                steers=${canReview}
                ownCall=${ownCall}
                answering=${answering}
                onReview=${onReview}
                onAnswer=${onAnswer}
            />`
        }
    </div>`;
}

// Only the standard question has a generic title. Keep custom form titles and all tool evidence.
const piQuestion = (ask) =>
    ask.form && ask.tool === "ask" && ask.subject === "Pi asks" && ask.reason?.trim();

// Never expand a folder to a private path to resolve a collision.
export function previewFolder(asking, sessions, home) {
    const session = asking == null ? null : sessions.find((each) => each.id === asking);

    if (!session?.cwd) {
        return "";
    }

    const folder = nameOf(shortPath(session.cwd, home));
    const ambiguous = sessions.some(
        (other) =>
            !other.archived &&
            other.cwd &&
            other.cwd !== session.cwd &&
            nameOf(shortPath(other.cwd, home)) === folder,
    );

    return ambiguous ? "" : folder;
}

/** A command that does not show whole is not allowed from here. Forms open where they wait. */
function NeedAsk({
    session,
    ask,
    folder,
    showAge,
    meId,
    steers,
    ownCall,
    answering,
    onReview,
    onAnswer,
}) {
    const panel = useRef(null);
    const inTranscript = () =>
        !store.state.board &&
        !store.state.page &&
        viewSynced(ask.conversationId) &&
        store.state.view.approvals?.some((each) => each.id === ask.id);

    const fold = () => {
        if (panel.current?.contains(document.activeElement)) {
            panel.current.parentElement
                .querySelector("[data-review]")
                ?.focus({ preventScroll: true });
        }

        onReview(session.id);
    };

    // Open or the session title can lead to the card. Keep Review until that same call arrives,
    // and let the person open Review again while the card is already there.
    useLayoutEffect(() => {
        let shown = inTranscript();

        return store.subscribe(() => {
            const previous = shown;

            shown = inTranscript();

            if (!previous && shown) {
                fold();
            }
        });
    }, [ask.id, ask.conversationId]);

    const open = (event) => {
        const alreadyHere = inTranscript();

        openApproval(ask, event);

        if (alreadyHere) {
            fold();
        }
    };

    const whole = wholeOnTile(ask);
    const ago = timeAgo(fromServer(ask.at));
    const question = piQuestion(ask);
    const restriction =
        ask.form && ask.requestedBy && ask.requestedBy !== meId
            ? "You can decline, but not answer."
            : !ask.form && ownCall
              ? "You can deny, but not allow."
              : "";
    const tooLong =
        ask.form || whole ? "" : `${ask.reason ? " · " : ""}too long to allow from here`;

    return html`<div class="need-ask" data-part="session-ask" ref=${panel}>
        ${
            !question &&
            html`<div
                class=${`need-command ${whole ? "" : "long"}`}
                data-part="session-ask-command"
                title=${ask.subject}
            >
                <code>
                    <span class="need-tool"><${Icon} name="shield" size=${11} />${ask.tool}</span>
                    ${ask.subject}
                </code>
            </div>`
        }
        <div
            class=${question ? "need-question" : "need-why"}
            data-part="session-ask-reason"
            title=${question ? ask.subject : undefined}
        >${ask.reason}${tooLong}</div>
        ${steers && restriction && html`<div class="need-why">${restriction}</div>`}
        <div class="need-foot">
            <span class="need-context">
                ${
                    folder &&
                    html`<span class="need-project" title=${`Session folder: ${folder}`}>
                        <${Icon} name="folder" size=${12} />${folder}
                    </span>`
                }
                <span class=${showAge ? "need-age in-row" : "need-age"}>
                    ${ago === "now" ? "just now" : `${ago} ago`}
                </span>
                ${ask.count > 1 && html`<span>+${ask.count - 1} more</span>`}
                ${
                    !steers &&
                    html`<span>${meId == null ? "Checking access…" : "Read-only for you"}</span>`
                }
            </span>
            ${
                steers &&
                !ask.form &&
                html`<button
                    class="need-button"
                    data-part="session-deny"
                    disabled=${answering}
                    onClick=${() => onAnswer(session.id, ask.id, false)}
                >
                    Deny
                </button>`
            }
            ${
                steers &&
                ask.form &&
                html`<button
                    class="need-button"
                    data-part="session-decline"
                    title="Decline it from here; answer it where it waits"
                    disabled=${answering}
                    onClick=${() => onAnswer(session.id, ask.id, false)}
                >
                    Decline
                </button>`
            }
            ${
                steers && !ask.form && whole && !ownCall
                    ? html`<button
                          class="need-button primary"
                          data-part="session-allow"
                          disabled=${answering}
                          onClick=${() => onAnswer(session.id, ask.id, true)}
                      >
                          Allow
                      </button>`
                    : html`<button
                          class="need-button primary"
                          data-part="session-ask-open"
                          title=${ask.form ? "See the question" : "See the whole call where it waits"}
                          onClick=${open}
                      >
                          Open
                      </button>`
            }
        </div>
    </div>`;
}

function closeReview(event) {
    if (event.key !== "Escape" || event.defaultPrevented) {
        return;
    }

    const review = event.currentTarget.querySelector("[data-review]");

    event.preventDefault();
    event.stopPropagation();
    review?.focus({ preventScroll: true });
    review?.click();
}

/** A row draws again when what it shows changes. Its place (`index`) counts only as it mounts, for its rise-in. */
export const MemoRow = memo(SessionRow, ["index"]);

export const getPressedIn = () => pressedIn;
export const setPressedIn = (value) => (pressedIn = value);
