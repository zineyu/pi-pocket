// Session list grouping, priority ordering, search matching, archive/dismiss/read actions, and count helpers.
import { Component } from "preact";
import { useLayoutEffect, useState } from "preact/hooks";
import { isNetworkError, NETWORK_ERROR_MESSAGE } from "../core/api-client.js";
import { goHome } from "../core/back.js";
import { sessionWords } from "../panels/extension-ui.js";
import { atWork, breadcrumb, expandFamilyRows, NO_BRANCHES } from "./session-tree.js";
import {
    actions,
    canSteer,
    navigate,
    notify,
    isUnread,
    setUnread,
    stillMoving,
    store,
} from "../core/store.js";
import { dismiss as dismissSubagent } from "./subagents.js";
import { finishedUnseen, markSeen, restoreSeen, seenSnapshot } from "../core/seen.js";
import { html, shortPath } from "../core/ui.js";

/**
 * Back to the session list, where it is not beside the conversation: back past the sessions opened from it, as a
 * phone's back would go, or to it in this session's place when history does not lead there.
 */
export const toSessions = () => goHome(() => navigate(null, { replace: true }));

/** Warn about stale rows without redrawing the list on each reconnect. */
export function SessionCount({ count }) {
    const [connection, setConnection] = useState(store.state.connection);

    useLayoutEffect(() => store.subscribe((state) => setConnection(state.connection)), []);

    if (count !== undefined && connection !== "open") {
        return html`<span
            class="sessions-count offline"
            role="status"
            title="Showing the last known session states"
        >${connection === "closed" ? "Offline" : "Connecting…"}</span>`;
    }

    return html`<span class="sessions-count">${count}</span>`;
}

/** The session list on its way: rows shaped like sessions, lit in turn. */
export function LoadingSessions() {
    return html`<div role="status" aria-label="Loading sessions">
        ${[72, 54, 64, 46, 58].map(
            (width, index) =>
                html`<div
                    class="session-placeholder"
                    aria-hidden="true"
                    style=${`--width: ${width}%; --delay: ${index * 0.12}s`}
                >
                    <span></span>
                </div>`,
        )}
    </div>`;
}

export const truncate = (text, length) =>
    text.length > length ? `${text.slice(0, length - 1)}…` : text;

const offerUndo = (level, message, action) => notify(level, message, action, "Undo");
const actionWord = () => (matchMedia("(pointer: coarse)").matches ? "Tap" : "Click");

/**
 * Archive sessions, or bring them back, then say so in a notice that undoes it. Archiving the open session leaves it
 * for the home screen; undoing that opens it again.
 */
export async function setArchived(ids, archived, { undo = true } = {}) {
    if (ids.length === 0) {
        return;
    }

    const titles = new Map(
        store.state.sessions.map((session) => [session.id, session.title ?? "New session"]),
    );
    // Archiving does not stop a run or a call that waits.
    const busy = new Set(
        store.state.sessions
            .filter((session) => session.busy || session.waiting)
            .map((session) => session.id),
    );

    markMoving(ids, archived);
    const results = await Promise.allSettled(
        ids.map((id) => actions.updateSession(id, { archived })),
    );
    const done = ids.filter((_, index) => results[index].status === "fulfilled");

    // Rows that failed come back at once; the rest stay dimmed until the server's list shows them moved.
    unmarkMoving(
        ids.filter((id) => !done.includes(id)),
        archived,
    );
    const failures = results.filter((result) => result.status === "rejected");

    if (failures.length > 0) {
        const reason = failures[0].reason;
        const verb = `${archived ? "archive" : "unarchive"}${failures.length > 1 ? ` ${failures.length} sessions` : ""}`;

        notify(
            "error",
            `Could not ${verb}: ${isNetworkError(reason) ? NETWORK_ERROR_MESSAGE : (reason?.message ?? String(reason))}`,
        );
    }

    const open = store.state.conversationId;
    const left = undo && archived && done.includes(open);

    if (left) {
        navigate(null);
    }

    if (!undo || done.length === 0) {
        return;
    }

    const what =
        done.length === 1
            ? `“${truncate(titles.get(done[0]) ?? "", 48)}”`
            : `${done.length} sessions`;

    const going = archived ? done.filter((id) => busy.has(id)).length : 0;
    const still =
        going === 0
            ? ""
            : done.length === 1
              ? " It still works or waits for you."
              : ` ${going} of them still ${going === 1 ? "works or waits" : "work or wait"} for you.`;

    offerUndo(
        going > 0 ? "warning" : "info",
        `${archived ? "Archived" : "Unarchived"} ${what}.${still}`,
        async () => {
            await setArchived(done, !archived, { undo: false });

            if (left && store.state.conversationId === null) {
                navigate(open);
            }
        },
    );

    // Archiving leaves repeating schedules running, with their reports in a session nobody looks at: say so, in one
    // notice for them all, so a bulk archive does not push the undo out of the notices.
    const kept = archived
        ? done
              .map((id) => ({ id, repeating: results[ids.indexOf(id)].value?.repeating ?? 0 }))
              .filter((each) => each.repeating > 0)
        : [];
    const total = kept.reduce((sum, each) => sum + each.repeating, 0);

    if (kept.length > 0) {
        const first = `“${truncate(titles.get(kept[0].id) ?? "", 48)}”`;
        const schedules = `${total} repeating schedule${total === 1 ? "" : "s"}`;

        notify(
            "info",
            kept.length === 1
                ? `${first} keeps ${schedules} running. ${actionWord()} to see ${total === 1 ? "it" : "them"}.`
                : `${kept.length} archived sessions keep ${schedules} running. ${actionWord()} to see those of ${first}.`,
            () => navigate(kept[0].id, { sheet: { type: "schedules" } }),
        );
    }
}

/**
 * Mark sessions as on their way into the archive (true) or out of it (false). The store drops a mark once the list
 * shows the session where it was going; should that never happen (someone moved it straight back, or the request
 * hangs), the mark goes after a while anyway.
 */
function markMoving(ids, archived) {
    store.set((state) => ({
        moving: stillMoving(
            { ...state.moving, ...Object.fromEntries(ids.map((id) => [id, archived])) },
            state.sessions,
        ),
    }));
    setTimeout(() => unmarkMoving(ids, archived), 10_000);
}

/** Drop the marks, but not ones made since the other way (an undo, say). */
function unmarkMoving(ids, archived) {
    if (!ids.some((id) => store.state.moving[id] === archived)) {
        return;
    }

    store.set((state) => {
        const moving = { ...state.moving };

        for (const id of ids) {
            if (moving[id] === archived) {
                delete moving[id];
            }
        }

        return { moving };
    });
}

export const CLOSED_KEY = "pocket.closedGroups";

export const readClosed = () => {
    try {
        return new Set(JSON.parse(localStorage.getItem(CLOSED_KEY) ?? "[]"));
    } catch {
        return new Set();
    }
};

export const PAGE_SIZE = 12;
const DAY = 86_400_000;

/** When today began, in this device's time zone: worked out once for each grouping, not once for each session. */
export function todayStart() {
    const today = new Date();

    today.setHours(0, 0, 0, 0);

    return today.getTime();
}

/** Which day bucket a time falls in, in this device's time zone: `start` is when today began (`todayStart`). */
function dayGroup(ms, start) {
    if (ms >= start) {
        return "Today";
    }

    if (ms >= start - DAY) {
        return "Yesterday";
    }

    if (ms >= start - 6 * DAY) {
        return "This week";
    }

    if (ms >= start - 29 * DAY) {
        return "This month";
    }

    return "Earlier";
}

/** `~/Development/pi-pocket` with its last part bold, for a folder group's name. */
function FolderName({ path }) {
    const at = path.lastIndexOf("/");

    if (at <= 0) {
        return html`<b class="last">${path}</b>`;
    }

    // A long path gives way before its last part does.
    return html`<span class="first">${path.slice(0, at + 1)}</span>
        <b class="last">${path.slice(at + 1)}</b>`;
}

/**
 * What a search matched, marked by the browser (the CSS Custom Highlight API, `::highlight(session-search)`) rather than
 * drawn in the rows: a key then draws again only the rows that come and go, not each row it keeps. Null in a browser
 * without it: there the rows draw the mark themselves (`withMark`).
 */
export const searchMarks =
    typeof Highlight === "function" && globalThis.CSS?.highlights ? new Highlight() : null;

if (searchMarks) {
    CSS.highlights.set("session-search", searchMarks);
}

/** Its children as they were while `hidden` stays true: what a search hides of the list is not drawn again meanwhile. */
export class Kept extends Component {
    shouldComponentUpdate(next) {
        return !(this.props.hidden && next.hidden);
    }

    render({ children }) {
        return children;
    }
}

/** Mark `needle` in the titles and hits of the rows that show in `box`, in place of `ranges`, the list's marks before. */
export function markMatches(box, needle, ranges) {
    for (const range of ranges.splice(0)) {
        searchMarks.delete(range);
    }

    if (!needle || !box) {
        return;
    }

    for (const words of box.querySelectorAll(
        "section:not(.kept) :is(.session-title:not(.with-hit), .session-name, .session-hit)",
    )) {
        const first = words.firstChild;
        const text = first?.classList?.contains("session-draft") ? first.nextSibling : first;
        const at = text?.nodeType === Node.TEXT_NODE ? text.data.toLowerCase().indexOf(needle) : -1;

        // Static: a live range is kept up to date by every change to the page, hundreds of rows going included.
        if (at !== -1) {
            const range = new StaticRange({
                startContainer: text,
                startOffset: at,
                endContainer: text,
                endOffset: Math.min(text.length, at + needle.length),
            });

            searchMarks.add(range);
            ranges.push(range);
        }
    }
}

/** The text with what matched the search marked, where the browser cannot mark it (`searchMarks`). */
export function withMark(text, needle) {
    const at = needle ? text.toLowerCase().indexOf(needle) : -1;

    if (at === -1) {
        return text;
    }

    const end = at + needle.length;

    return html`${text.slice(0, at)}<mark>${text.slice(at, end)}</mark>${text.slice(end)}`;
}

/** What a search looks through in each session, lowercased: made once for each version of it and of its words. */
const haystacks = new WeakMap();

export function haystackOf(session, home) {
    const words = sessionWords(session);
    let kept = haystacks.get(session);

    if (kept?.words !== words || kept.home !== home) {
        kept = {
            words,
            home,
            text: `${session.id} ${session.title ?? "New session"} ${session.cwd} ${shortPath(session.cwd, home)} ${session.model ?? ""} ${words.join(" ")}`.toLowerCase(),
        };
        haystacks.set(session, kept);
    }

    return kept.text;
}

/**
 * What a search matched in a session other than its title, for its row to show: its folder (from the part that
 * matched), its model, or a word an extension gave it, such as a tag. Undefined when the title matched.
 */
export function hitOf(session, needle, home) {
    if (!needle || (session.title ?? "New session").toLowerCase().includes(needle)) {
        return undefined;
    }

    const path = shortPath(session.cwd, home);
    const hit = [path, session.cwd, session.model].find((text) =>
        text?.toLowerCase().includes(needle),
    );

    // A path from the folder: its start is the same in every row, and would push the match out of sight.
    if (hit && hit !== session.model) {
        const parts = hit.split("/");
        const at = parts.findLastIndex((part) => part.toLowerCase().includes(needle));

        return at > 0 ? `…/${parts.slice(at).join("/")}` : hit;
    }

    return hit ?? sessionWords(session).find((word) => word.includes(needle));
}

/** Failed subagents nobody has dealt with (seen or dismissed), of a session's counts or the rail's totals. */
export const failing = (counts) => (counts.failed ?? 0) - (counts.dealt ?? 0);

const failedRun = (session, state = store.state) =>
    session.failed === true && (isUnread(session.id) || finishedUnseen(session, state));

export function needOf(session, state = store.state) {
    if (session.waiting) {
        return "ask";
    }

    if (failedRun(session, state)) {
        return "failed";
    }

    return failing(session.subagents ?? {}) > 0 ? "agents" : null;
}

export function needsYouCount(sessions = store.state.sessions, state = store.state) {
    return sessions.reduce(
        (sum, session) => sum + (!session.archived && needOf(session, state) ? 1 : 0),
        0,
    );
}

/**
 * The sessions whose linked sessions, at any depth, are at work: one that started them waits for their reports, so it
 * is at work too, though nothing runs in it until they answer.
 */
export function linkedAtWork(sessions) {
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const team = new Set();

    for (const session of sessions) {
        if (session.archived || !atWork(session)) {
            continue;
        }

        let parent = session.linkedFrom?.id;

        while (parent !== undefined && !team.has(parent)) {
            team.add(parent);
            parent = byId.get(parent)?.linkedFrom?.id;
        }
    }

    return team;
}

function slotOf(session, { state, answered, team }) {
    const need = needOf(session, state);
    const ask = session.approval;
    // A call answered from here is no longer yours while the list has not heard yet, unless more wait behind it.
    const answeredNow =
        need === "ask" && ask !== undefined && answered.has(ask.id) && ask.count <= 1;

    if (need !== null && !answeredNow) {
        return "needs";
    }

    if (isUnread(session.id) || finishedUnseen(session, state)) {
        return "ready";
    }

    return atWork(session) || team?.has(session.id) ? "working" : "quiet";
}

const NEED_RANK = { ask: 0, failed: 1, agents: 2 };

export function needOrder(state) {
    const rank = (session) => NEED_RANK[needOf(session, state)] ?? 3;

    return (a, b) =>
        rank(a) - rank(b) ||
        (rank(a) === 0
            ? (a.approval?.at ?? 0) - (b.approval?.at ?? 0)
            : (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt));
}

/** Count sessions, not calls: a single row can hold several waits or failed subagents. */
function priorityDetail(sessions, state) {
    let waiting = 0;
    let single = true;

    for (const session of sessions) {
        const need = needOf(session, state);

        if (!need || failing(session.subagents ?? {})) {
            return null;
        }

        if (need === "ask") {
            waiting++;
            single &&= session.approval?.count === 1 && !session.card;
        }
    }

    const failed = sessions.length - waiting;

    if (!waiting || !failed) {
        return null;
    }

    const requests = single
        ? `${waiting} request${waiting === 1 ? "" : "s"}`
        : `${waiting} waiting`;

    return `${requests} · ${failed} failure${failed === 1 ? "" : "s"}`;
}

export function priorityGroups(shown, ctx, held, tree) {
    const slots = { needs: [], ready: [], working: [], quiet: [] };

    for (const session of shown) {
        let slot = slotOf(session, ctx);

        // Reading the open session moves it nowhere until another opens; a new need still comes first.
        if (
            session.id === held.id &&
            held.slot !== null &&
            slot !== held.slot &&
            slot !== "needs" &&
            !(held.slot === "needs" && held.asked)
        ) {
            slot = held.slot;
        }

        slots[slot].push(session);
    }

    slots.needs.sort(needOrder(ctx.state));
    const shownIds = new Set(shown.map((session) => session.id));
    // A session of a family whose lead shows in the list (a lead nobody here can see stays out of it): its lead, and its
    // path when it is deeper than the lead's own children.
    const rowsOf = (list) =>
        list.map((session) => {
            const node = tree.nodes.get(session.id);
            let root = node;

            while (root?.parent) {
                root = root.parent;
            }

            return root && root !== node && shownIds.has(root.session.id)
                ? {
                      session,
                      lead: root.session,
                      crumb: node.parent === root ? "" : breadcrumb(node),
                  }
                : { session };
        });
    const groups = [];

    for (const [slot, label] of [
        ["needs", "Needs you"],
        ["ready", "Ready to read"],
        ["working", "Working"],
        ["quiet", "Quiet"],
    ]) {
        if (slots[slot].length > 0) {
            const rows = rowsOf(slots[slot]);

            groups.push({
                key: `priority:${slot}`,
                slot,
                label,
                detail: slot === "needs" ? priorityDetail(slots.needs, ctx.state) : null,
                total: rows.length,
                rows,
                hidden: rows,
            });
        }
    }

    return {
        groups,
        slots: new Map(
            groups.flatMap((group) => group.rows.map((row) => [row.session.id, group.slot])),
        ),
    };
}

/** Children of one family shown in one Priority group; the rest are "+N more", in the family's index. */
const FAMILY_SHOWN = 5;

/** What the index filters to for a Priority group, where it has such a filter. */
const FAMILY_FILTER = { needs: "attention", working: "working" };

/**
 * A Priority group's rows under their families' leads, in the order of the group, a family where its first session
 * is: the lead (the group's own row when it is a member, else a muted one), then at most `FAMILY_SHOWN` of its sessions
 * in the group, then "+N more". A session with no family that shows stays a plain row.
 */
function familyItems(rows, slot) {
    const leads = new Set(rows.flatMap((row) => (row.lead ? [row.lead.id] : [])));
    const families = new Map();
    const order = [];

    for (const row of rows) {
        const id = row.lead?.id ?? (leads.has(row.session.id) ? row.session.id : undefined);

        if (id === undefined) {
            order.push({ row });

            continue;
        }

        let family = families.get(id);

        if (!family) {
            family = { lead: row.lead ?? row.session, head: null, kids: [] };
            families.set(id, family);
            order.push({ family });
        }

        if (row.lead) {
            family.kids.push(row);
        } else {
            family.head = row;
        }
    }

    return order.flatMap(({ row, family }) => {
        if (row) {
            return [{ kind: "row", row, depth: 0, branches: NO_BRANCHES, crumb: "" }];
        }

        const shown = family.kids.slice(0, FAMILY_SHOWN);
        const overflow = family.kids.length - shown.length;

        return [
            family.head
                ? { kind: "row", row: family.head, depth: 0, branches: NO_BRANCHES, crumb: "" }
                : { kind: "lead", session: family.lead },
            ...shown.map((kid, index) => ({
                kind: "row",
                row: kid,
                depth: 1,
                branches: [index < shown.length - 1 || overflow > 0],
                crumb: kid.crumb,
            })),
            ...(overflow > 0
                ? [
                      {
                          kind: "more",
                          lead: family.lead,
                          count: overflow,
                          filter: FAMILY_FILTER[slot] ?? "all",
                          depth: 1,
                          branches: [false],
                      },
                  ]
                : []),
        ];
    });
}

/** `items` of `familyItems` up to the `count`th row: a lead shows only with a row after it. */
export function firstItems(items, count) {
    let rows = 0;
    let end = 0;

    for (const [at, item] of items.entries()) {
        if (item.kind === "row") {
            if (rows === count) {
                break;
            }

            rows++;
            end = at + 1;
        } else if (item.kind === "more" && end === at) {
            end = at + 1;
        }
    }

    return rows === 0 ? [] : items.slice(0, end);
}

/** Groups that start folded: the person's first unfolding is kept as `!key` in the same stored set as the folds. */
export const FOLDED_AT_FIRST = new Set(["priority:quiet"]);

/** How long the focus waits for the next call's Review to draw after an answer, before the list takes it. */
export const FOCUS_WAIT_MS = 1000;

/** A flood of calls would push everything else away. */
const NEEDS_SHOWN = 6;

/**
 * What a group draws: its `items` (rows, with the leads, expanded linked subtrees, and "+N more"), the `rows` among
 * them, and how many rows more a cap holds back (Needs you's six, but the one open in its row and all of them once
 * asked for).
 */
export function groupView(group, asking, all, expand = null) {
    let items;

    if (group.slot) {
        items = familyItems(group.rows, group.slot);
    } else if (expand && expand.canExpand(group)) {
        items = expandFamilyRows(group.rows, expand.tree, expand.expanded, expand);
    } else {
        items = group.rows.map((row) => ({
            kind: "row",
            row,
            depth: 0,
            branches: NO_BRANCHES,
            crumb: "",
        }));
    }

    if (group.more) {
        items = [...items, { kind: "more", ...group.more, depth: 0, branches: null }];
    }

    const total = items.filter((item) => item.kind === "row").length;
    const whole = () => ({
        items,
        rows: items.flatMap((item) => (item.kind === "row" ? [item.row] : [])),
        hidden: 0,
    });

    if (group.slot !== "needs" || all || total <= NEEDS_SHOWN) {
        return whole();
    }

    const kept = [];
    let shown = 0;
    let lead = null;
    let last = false;

    for (const item of items) {
        if (item.kind === "lead") {
            lead = item;
        } else if (item.kind === "more") {
            if (last) {
                kept.push(item);
            }
        } else {
            if (item.depth === 0) {
                lead = null;
            }

            last = shown < NEEDS_SHOWN || item.row.session.id === asking;

            if (last) {
                if (lead) {
                    kept.push(lead);
                    lead = null;
                }

                kept.push(item);
                shown++;
            }
        }
    }

    // Close the final vertical connector on any family whose remaining children were capped out of Needs you.
    for (let i = 0; i < kept.length; i++) {
        const item = kept[i];
        const next = kept[i + 1];

        if (item.depth === 1 && item.branches?.[0] === true && next?.depth !== 1) {
            kept[i] = { ...item, branches: [false] };
        }
    }

    return {
        items: kept,
        rows: kept.flatMap((item) => (item.kind === "row" ? [item.row] : [])),
        hidden: total - shown,
    };
}

export async function dismissFailures(list) {
    const runs = list.filter((session) => failedRun(session));
    const ids = runs.map((session) => session.id);
    const seen = seenSnapshot(ids);
    const marked = ids.filter((id) => isUnread(id));
    const agents = canSteer() ? list.flatMap((session) => session.failedAgents ?? []) : [];

    markSeen(...ids);

    const set = seenSnapshot(ids);

    for (const id of marked) {
        setUnread(id, false);
    }

    const results = await Promise.allSettled(
        agents.map((agent) =>
            dismissSubagent({ conversationId: agent.conversationId, answeredAt: agent.at }),
        ),
    );
    const refused = results.find((result) => result.status === "rejected");

    if (refused) {
        notify("error", refused.reason?.message ?? String(refused.reason));
    }

    const what =
        list.length === 1
            ? `“${truncate(list[0].title ?? "New session", 48)}”`
            : `${list.length} failed`;

    // A subagent's failure that was dealt with stays dealt with: there is no way back, so no undo.
    if (agents.length > 0 || ids.length === 0) {
        notify("info", `Dismissed ${what}.`);

        return;
    }

    offerUndo("info", `Dismissed ${what}.`, () => {
        const back = restoreSeen(seen, set);

        for (const id of marked.filter((each) => back.has(each))) {
            setUnread(id, true);
        }
    });
}

/** Mark sessions read: a mark and a finished run not seen yet. Undo puts back what it changed. */
export function markRead(list, { say = true } = {}) {
    const ids = list.map((session) => session.id);
    const seen = seenSnapshot(ids);
    const marked = ids.filter((id) => isUnread(id));

    markSeen(...ids);

    const set = seenSnapshot(ids);

    for (const id of marked) {
        setUnread(id, false);
    }

    if (!say) {
        return;
    }

    // Undo puts back only what is still as this made it: a session read since, here or in another tab, stays read.
    offerUndo("info", `Marked ${list.length} read.`, () => {
        const back = restoreSeen(seen, set);

        for (const id of marked.filter((each) => back.has(each) && !isUnread(each))) {
            setUnread(id, true);
        }
    });
}

/** "2 working · 1 failed subagents": a session's subagents, for the ⑂ mark's tooltip. */
export function subagentsTip(counts) {
    const shown = { ...counts, failed: failing(counts) };
    const kinds = ["working", "waiting", "failed"].filter((kind) => shown[kind] > 0);
    const total = kinds.reduce((sum, kind) => sum + shown[kind], 0);

    return `${kinds.map((kind) => `${shown[kind]} ${kind}`).join(" · ")} subagent${total === 1 ? "" : "s"}`;
}

/**
 * Sessions in groups: pinned, then by day or by folder. While searching, one flat list of matches. `today` is when
 * today began, and changes the day groups as days pass.
 */
export function groupsOf(shown, { tab, needle, home, pinned, today }) {
    if (needle !== "" || tab === "archived") {
        return [{ key: "flat", label: needle ? "Matches" : "Archived", rows: shown }];
    }

    const groups = [];
    const pins = new Set(pinned);
    const byId = new Map(shown.map((session) => [session.id, session]));
    const first = pinned.map((id) => byId.get(id)).filter(Boolean);

    if (first.length > 0) {
        groups.push({ key: "pinned", label: "Pinned", rows: first });
    }

    const rest = shown.filter((session) => !pins.has(session.id));
    const byKey = new Map();

    for (const session of rest) {
        const day = tab === "folders" ? "" : dayGroup(session.updatedAt, today);
        const key = tab === "folders" ? `dir:${session.cwd}` : `day:${day}`;

        if (!byKey.has(key)) {
            byKey.set(key, {
                key,
                label:
                    tab === "folders"
                        ? html`<${FolderName} path=${shortPath(session.cwd, home)} />`
                        : day,
                rows: [],
            });
        }

        byKey.get(key).rows.push(session);
    }

    return [...groups, ...byKey.values()];
}
