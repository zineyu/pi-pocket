// The Running now board: everything Pi is doing, and everything it will do, in the conversation's place, as the
// subagents board does. A timeline with one lane per session, the requests that need attention, and a row per
// session with its work and schedules. Phones get one column and a bar for the selected schedule.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { folderColor } from "../core/avatar.js";
import { stepText } from "./agent-now.js";
import { useBack } from "../core/back.js";
import { Confirm } from "../composer/model-confirm.js";
import { askBoard, keepBoard, lastRunningBoard, lastRunningBoardAt } from "./running-fetch.js";
import { workCounts, workState, workWords } from "./sessions.js";
import { api, attempt, canSteer, navigate, notify, openSheet, store } from "../core/store.js";
import { motionLevel } from "../core/theme.js";
import {
    BOTTOM_SHEETS,
    formatWhen,
    html,
    Icon,
    repeatText,
    Spinner,
    useMatches,
} from "../core/ui.js";
import { capital } from "./message-gist.js";
import {
    clock,
    closeRunning,
    DAY,
    Detail,
    dollars,
    elapsed,
    heldWhy,
    HERE,
    HOUR,
    LISTED,
    MINUTE,
    Needs,
    NextUp,
    PAST,
    RANGES,
    REACH,
    relative,
    scheduleKey,
    setBy,
    shortPath,
    span,
    Timeline,
    zoneName,
} from "./running-timeline.js";
export { messageGist } from "./message-gist.js";
export { closeRunning };

/** How often the board asks again while it shows. */
const EVERY_MS = 2000;
/** How long an ask may go unanswered before the board asks again anyway. */
const STALE_MS = 15_000;

/** Task kinds a person stops from here, and the route that stops each. */
const STOPPABLE = {
    "pocket.shell": "shell",
    "pocket.background": "background",
    "pocket.extension-command": "extension-commands",
};

/** Internal plumbing tasks hidden from the board unless held or errored. */
const INTERNAL_TASKS = new Set([
    "pocket.subagent-stall-watch",
    "pocket.linked-stall-watch",
    "pocket.subagent-reporter",
    "pocket.subagent-courier",
]);

/** Whether a task shows in a session's Now list and counts in the active total. */
function visibleTask(task) {
    if (task.kind === "pocket.schedule") {
        return false;
    }

    if (!INTERNAL_TASKS.has(task.kind)) {
        return true;
    }

    return (
        task.status === "error" ||
        task.status === "failed" ||
        task.label.startsWith("holding subagents' reports:")
    );
}

/** A running task in the graph can be waiting at the guard. Only the oldest request identifies its conversation. */
function boardTask(run, task, listed) {
    if (task.kind === "pocket.background") {
        // The server supplies a command only when it found the task in this conversation.
        const command = /^running in the background: (.+)$/.exec(task.label)?.[1];

        if (command && task.status === "queued") {
            return { ...task, label: `Background: ${command}` };
        }

        return listed && task.conversationId === run.id && task.status === "running" && command
            ? { ...task, log: command }
            : task;
    }

    const answer = task.kind === "pi.generation";

    if (!answer && task.kind !== "pi.tool") {
        return task;
    }

    const approval = task.conversationId === run.approval?.approvalConversationId;
    const card = !approval && task.conversationId === run.card?.conversationId;
    const unknown = run.approvals > (run.approval ? 1 : 0);
    const tool = answer ? undefined : task.label.replace(/^running /, "");

    if (approval || card) {
        const what = card ? `Waiting on “${run.card.title}”` : "Needs approval";

        return { ...task, label: tool && !card ? `${what}: ${tool}` : what, status: "" };
    }

    if (task.status === "running" && !unknown && !task.stalled) {
        return { ...task, label: answer ? capital(task.label) : `Running ${tool}` };
    }

    return {
        ...task,
        label: answer ? "Waiting to answer" : `Running ${tool}`,
        status: task.status === "running" ? "" : task.status,
    };
}

// A model call and the tool call it made are one piece of work: a subagent shows once, timed from the model call.
function oneLineEach(tasks) {
    const of = (kind) =>
        new Map(
            tasks.filter((task) => task.kind === kind).map((task) => [task.conversationId, task]),
        );
    const tools = of("pi.tool");
    const asked = of("pi.generation");

    return tasks.flatMap((task) => {
        if (task.kind === "pi.generation" && tools.has(task.conversationId)) {
            return [];
        }

        const since = asked.get(task.conversationId)?.since;

        return [
            task.kind === "pi.tool" && since !== undefined
                ? { ...task, since: Math.min(since, task.since ?? since) }
                : task,
        ];
    });
}

function useBoard() {
    const [board, setBoard] = useState(lastRunningBoard);
    const [at, setAt] = useState(lastRunningBoardAt);
    const [error, setError] = useState(null);
    const asked = useRef(0);
    // When the answer on its way was asked for: one that never comes stops holding the next after `STALE_MS`.
    const busy = useRef(0);
    const waiting = () => Date.now() - busy.current < STALE_MS;

    const load = (first = false) => {
        const n = ++asked.current;
        const { ask, answer } = askBoard(first);

        busy.current = Date.now();

        return answer
            .finally(() => {
                busy.current = 0;
            })
            .then(
                (data) => {
                    if (ask !== undefined) {
                        keepBoard(ask, data);
                    }

                    // A late answer to an ask that a newer one of this board passed is not shown.
                    if (n === asked.current) {
                        setBoard(data);
                        setAt(Date.now());
                        setError(null);
                    }
                },
                (failure) => n === asked.current && setError(failure.message),
            );
    };

    useEffect(() => {
        load(true);
        // Not while the tab is hidden, and not over an answer still on its way.
        const timer = setInterval(() => {
            if (!document.hidden && !waiting()) {
                load();
            }
        }, EVERY_MS);
        const shown = () => !document.hidden && !waiting() && load();

        document.addEventListener("visibilitychange", shown);

        return () => {
            clearInterval(timer);
            document.removeEventListener("visibilitychange", shown);
        };
    }, []);

    return { board, at, error, reload: load };
}

const waiting = (row) => row.run?.approvals > 0 || Boolean(row.run?.card);

/** The filters count sessions. A session can be active and waiting, or have several schedules. */
const FILTERS = [
    { key: "all", label: "All", keep: () => true },
    { key: "running", label: "Running", keep: (row) => row.work === "working" },
    { key: "scheduled", label: "Scheduled", keep: (row) => row.schedules.length > 0 },
    { key: "approval", label: "Needs approval", keep: waiting },
    { key: "held", label: "Held", keep: (row) => row.schedules.some((each) => each.held) },
    {
        key: "paused",
        label: "Paused",
        keep: (row) => row.schedules.some((each) => each.paused !== undefined),
    },
];

/** Both Activity boards take the keys from their opener and return them on close, not on navigation. */
export function useBoardFocus(box) {
    useLayoutEffect(() => {
        const board = box.current;
        const opener = document.activeElement;
        const from = store.state.conversationId;

        if (store.state.sheet || store.state.launcher) {
            return;
        }

        board.focus({ preventScroll: true });

        return () => {
            if (
                store.state.conversationId === from &&
                board.contains(document.activeElement) &&
                opener instanceof HTMLButtonElement &&
                opener.isConnected
            ) {
                opener.focus({ preventScroll: true });
            }
        };
    }, []);
}

export function RunningBoard() {
    const { board, at: boardAt, error, reload } = useBoard();
    const phone = useMatches(BOTTOM_SHEETS);
    const [filter, setFilter] = useState("all");
    const [query, setQuery] = useState("");
    const [range, setRange] = useState("day");
    const [selected, setSelected] = useState(null);
    const [row, setRow] = useState(null);
    const [, tick] = useState(0);
    const box = useRef(null);
    const steer = canSteer();
    const { sessions: listed } = store.state;

    useBack(true, closeRunning);
    useBoardFocus(box);

    // A job that ends while its log is open leaves no button for the sheet to return focus to.
    useEffect(() => {
        if (
            !store.state.sheet &&
            !store.state.launcher &&
            document.activeElement === document.body
        ) {
            box.current?.focus({ preventScroll: true });
        }
    }, [store.state.sheet?.job]);

    // Elapsed times and countdowns tick between the board's own updates.
    useEffect(() => {
        const timer = setInterval(() => tick((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, []);

    // Esc closes the board, unless something over it, or the search, takes it first.
    useEffect(() => {
        const keys = (event) => {
            if (event.defaultPrevented || store.state.sheet || store.state.launcher) {
                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();

                if (selected !== null) {
                    setSelected(null);
                } else {
                    closeRunning();
                }
            }
        };

        addEventListener("keydown", keys);

        return () => removeEventListener("keydown", keys);
    }, [selected]);

    // The server's clock, moved on by how long ago it answered: what the timeline and countdowns count from.
    const offset = useRef(0);
    const measured = useRef(null);

    if (board && measured.current !== board) {
        measured.current = board;
        offset.current = board.now - Date.now();
    }

    const stale = board !== null && (error !== null || Date.now() - boardAt > STALE_MS);
    const now = (stale ? boardAt : Date.now()) + offset.current;
    const staleWords =
        board === null
            ? error && `Running now did not load: ${error.replace(/\.$/, "")}.`
            : stale &&
              `Not updated since ${clock(boardAt, HERE, boardAt, { day: "never" })}` +
                  `${error ? `: ${error.replace(/\.$/, "")}` : ""}. Its times stop there.`;
    const sessions = useMemo(() => new Map(listed.map((each) => [each.id, each])), [listed]);

    const rows = useMemo(() => {
        if (!board) {
            return [];
        }

        const byId = new Map();

        const entry = (id, title) => {
            let each = byId.get(id);

            if (each === undefined) {
                each = { id, title, run: undefined, schedules: [] };
                byId.set(id, each);
            }

            return each;
        };

        for (const run of board.sessions) {
            // The board draws schedules separately. Healthy internal watchers stay out of the way.
            const listed = sessions.has(run.id);
            const tasks = oneLineEach(
                run.tasks.filter(visibleTask).map((task) => boardTask(run, task, listed)),
            );

            if (tasks.length > 0 || run.busy || run.approvals > 0 || run.card !== undefined) {
                entry(run.id, run.title).run = { ...run, tasks };
            }
        }

        for (const schedule of board.schedules) {
            entry(schedule.session, schedule.sessionTitle).schedules.push(schedule);
        }

        // An idle lead has nothing on the board, but its workers show under it: a row for it, from the session list.
        for (const each of [...byId.values()]) {
            const lead = each.run?.lead;
            const known = lead === undefined || byId.has(lead) ? undefined : sessions.get(lead);

            if (known !== undefined) {
                entry(known.id, known.title ?? "New session");
            }
        }

        for (const each of byId.values()) {
            const session = sessions.get(each.id);
            const step = session?.step;
            const call = each.run?.approval;
            const ask = session?.approval;

            each.cwd = session?.cwd;
            each.work = session
                ? workState(session)
                : each.run && (waiting(each) ? "waiting" : "working");

            // The board has only the form title. Use the question if the streamed request still matches.
            each.request = call && call.tool !== "ask" ? "Needs approval" : "Waiting";

            if (
                call?.tool === "ask" &&
                ask?.form &&
                ask.at === call.since &&
                ask.conversationId === call.approvalConversationId
            ) {
                each.request = "Question";
                each.question = ask.reason;

                // The poll has no request ID. Only hand off a single, unambiguous match.
                if (
                    each.run.approvals === 1 &&
                    ask.count === 1 &&
                    ask.tool === call.tool &&
                    ask.subject === call.subject
                ) {
                    each.ask = ask;
                }
            }

            // The list streams; the board polls. Never attach a previous or later run's step.
            if (
                step &&
                session.busy &&
                session.runAt === each.run?.runAt &&
                step.at >= session.runAt
            ) {
                each.step = stepText(step.text);
            }
        }

        return [...byId.values()].sort(
            (a, b) =>
                (b.run?.approvals ?? 0) - (a.run?.approvals ?? 0) ||
                Number(b.run?.busy ?? false) - Number(a.run?.busy ?? false) ||
                (b.run?.tasks.length ?? 0) - (a.run?.tasks.length ?? 0) ||
                (a.schedules.find((each) => each.paused === undefined)?.next ?? Infinity) -
                    (b.schedules.find((each) => each.paused === undefined)?.next ?? Infinity),
        );
    }, [board, sessions]);

    const needle = query.trim().toLowerCase();
    const matches = (each) =>
        needle === "" ||
        [
            each.title,
            each.step,
            each.question,
            each.run?.approval?.subject,
            each.run?.card?.title,
            ...each.schedules.map((s) => s.text),
            ...(each.run?.tasks ?? []).map((t) => `${t.label} ${t.subagent ?? ""}`),
        ]
            .join(" ")
            .toLowerCase()
            .includes(needle);
    const shown = team(
        rows.filter(FILTERS.find((each) => each.key === filter).keep).filter(matches),
    );
    const schedules = board?.schedules ?? [];
    const chosen = schedules.find((each) => scheduleKey(each) === selected) ?? null;

    useBack(chosen !== null, () => setSelected(null));
    const colorOf = (id) =>
        folderColor(
            board?.sessions.find((s) => s.id === id)?.cwd ??
                schedules.find((s) => s.session === id && s.sessionCwd)?.sessionCwd ??
                sessions.get(id)?.cwd,
        );

    const open = (id) => {
        closeRunning();
        navigate(id);
    };

    const pick = (schedule) => {
        const next = selected === scheduleKey(schedule) ? null : scheduleKey(schedule);

        setSelected(next);
        setRow(next === null ? null : schedule.session);

        if (next !== null && !phone) {
            // A narrow board stacks the details over the rows, even beside a wide sidebar.
            requestAnimationFrame(() =>
                box.current
                    ?.querySelector(
                        box.current.clientWidth < 1024
                            ? '[data-part="running-schedule"]'
                            : `[data-row="${schedule.session}"]`,
                    )
                    ?.scrollIntoView({
                        block: "nearest",
                        behavior: motionLevel() === "reduced" ? "instant" : "smooth",
                    }),
            );
        }
    };

    const cancel = (schedule) =>
        attempt(async () => {
            await api(
                `c/${schedule.session}/schedules/${encodeURIComponent(schedule.id)}/cancel`,
                {},
            );
            setSelected(null);
            notify("info", "Schedule deleted.");
            await reload();
        });

    const pause = (schedule) =>
        attempt(async () => {
            const paused = schedule.paused === undefined;

            await api(`c/${schedule.session}/schedules/${encodeURIComponent(schedule.id)}/pause`, {
                paused,
            });
            notify("info", paused ? "Schedule paused." : "Schedule resumed.");
            await reload();
        });

    const stopTask = (task) =>
        attempt(async () => {
            if (STOPPABLE[task.kind]) {
                await api(`c/${task.conversationId}/${STOPPABLE[task.kind]}/${task.id}/stop`, {});
            } else {
                await api(`c/${task.conversationId}/abort`, {});
            }

            notify("info", `Stopped ${task.subagent ?? `“${task.label}”`}.`);
            await reload();

            return true;
        });

    const stopRun = (id, title) =>
        attempt(async () => {
            await api(`c/${id}/abort`, {});
            notify("info", `Stopped the run in “${title}”.`);
            await reload();

            return true;
        });

    const work = workWords(workCounts(listed));
    const tasks = rows.reduce((sum, row) => sum + (row.run?.tasks.length ?? 0), 0);
    const visible = new Map(shown.map((each) => [each.id, each]));
    const upcoming = schedules.filter((each) => visible.has(each.session));
    const next = upcoming.find((each) => !each.held && each.paused === undefined);
    const needs = [
        ...(board?.sessions ?? [])
            .filter((each) => visible.has(each.id) && each.approvals > 0)
            .map((each) => {
                const call = each.approval;
                const { request, question, ask } = visible.get(each.id);

                return {
                    key: ask ? `q${each.id}:${ask.at}:${ask.id}` : `a${each.id}`,
                    ask,
                    session: each.id,
                    approvalConversationId: call?.approvalConversationId,
                    title: call?.subagent ? `${call.subagent} · ${each.title}` : each.title,
                    status: request,
                    what: !call
                        ? `${each.approvals} waiting`
                        : call.tool === "ask"
                          ? question || call.subject
                          : `${call.tool}: ${call.subject}`,
                    more: each.approvals - 1,
                };
            }),
        // A card Pi waits on needs a person too: it opens where the card is.
        ...(board?.sessions ?? [])
            .filter((each) => visible.has(each.id) && each.card !== undefined)
            .map((each) => ({
                key: `c${each.id}`,
                session: each.id,
                approvalConversationId: each.card.conversationId,
                title: each.title,
                status: "Waiting",
                what: each.card.title,
            })),
        ...upcoming
            .filter((each) => each.held)
            .map((each) => ({
                key: `h${scheduleKey(each)}`,
                schedule: each,
                session: each.session,
                title: each.sessionTitle,
                status: "Held",
                what: heldWhy(each),
            })),
    ];

    return html`<section
        class=${`board running-board ${phone ? "phone" : ""}`}
        data-part="running-board"
        ref=${box}
        tabindex="-1"
        aria-label="Running now in every session"
    >
        <header class="board-head">
            <div class="board-title">
                <h2>Running now</h2>
                <div class="board-sub">
                    ${
                        board
                            ? html`
                                  ${work || "Nothing at work"}
                                  ${
                                      tasks > 0 &&
                                      html`${" · "}<b>${tasks}</b>${tasks === 1 ? " task" : " tasks"}`
                                  }
                                  ${
                                      schedules.length > 0 &&
                                      html`${" · "}<b>${schedules.length}</b>
                                          ${schedules.length === 1 ? " schedule" : " schedules"}`
                                  }
                              `
                            : error
                              ? "Not loaded"
                              : "Looking"
                    }
                </div>
            </div>
            ${!phone && html`<${Search} query=${query} setQuery=${setQuery} />`}
            <button
                class="icon-button"
                title="Back to the conversation (Esc)"
                aria-label="Close"
                onClick=${closeRunning}
            >
                <${Icon} name="close" />
            </button>
        </header>
        ${
            staleWords &&
            html`<div class="rb-stale" role="status">
                <${Icon} name="clock" size=${15} />
                <span>${staleWords}</span>
                <button class="button" onClick=${() => reload()}>Retry</button>
            </div>`
        }
        ${
            phone &&
            html`<div class="board-search-row">
                <${Search} query=${query} setQuery=${setQuery} />
            </div>`
        }
        <div class=${`rb-scroll ${chosen && phone ? "with-bar" : ""}`}>
            ${
                board === null
                    ? !error && html`<div class="board-empty"><${Spinner} /> Looking…</div>`
                    : html`
                      ${
                          rows.length > 0 &&
                          html`<div
                              class="board-legend rb-filters"
                              role="group"
                              aria-label="Filter sessions"
                          >
                              ${FILTERS.map(
                                  (each) => html`<button
                                      class=${`board-filter ${filter === each.key ? "on" : ""}`}
                                      aria-pressed=${filter === each.key}
                                      onClick=${() =>
                                          setFilter(filter === each.key ? "all" : each.key)}
                                  >
                                      ${each.label}
                                      <span class="board-filter-count">
                                          ${rows.filter(each.keep).length}
                                      </span>
                                  </button>`,
                              )}
                          </div>`
                      }
                      <${Timeline}
                          rows=${shown}
                          range=${range}
                          setRange=${setRange}
                          now=${now}
                          selected=${selected}
                          row=${row}
                          phone=${phone}
                          next=${next}
                          colorOf=${colorOf}
                          onPick=${pick}
                          onRow=${(id) => {
                              setRow(row === id ? null : id);
                              setSelected(null);
                          }}
                      />
                      <div class="rb-body">
                          <aside class="rb-side">
                              ${
                                  !phone &&
                                  chosen &&
                                  html`<div class="rb-panel" data-part="running-schedule">
                                      <${Detail}
                                          schedule=${chosen}
                                          now=${now}
                                          steer=${steer}
                                          color=${colorOf(chosen.session)}
                                          onClose=${() => setSelected(null)}
                                          onOpen=${open}
                                          onCancel=${cancel}
                                          onPause=${pause}
                                      />
                                  </div>`
                              }
                              <${Needs}
                                  needs=${needs}
                                  colorOf=${colorOf}
                                  onOpen=${open}
                                  onPick=${pick}
                              />
                              ${
                                  !phone &&
                                  html`<${NextUp}
                                      schedules=${upcoming}
                                      now=${now}
                                      colorOf=${colorOf}
                                      onPick=${pick}
                                  />`
                              }
                          </aside>
                          <div class="rb-matrix" role="table" aria-label="Sessions">
                              <div class="rb-thead" role="row">
                                  <div role="columnheader">Session</div>
                                  <div role="columnheader">Status</div>
                                  <div role="columnheader">Now & schedule</div>
                              </div>
                              ${
                                  shown.length === 0
                                      ? html`<div class="board-empty rb-none">
                                            ${
                                                rows.length === 0
                                                    ? "Nothing runs, and nothing is scheduled."
                                                    : "Nothing matches."
                                            }
                                        </div>`
                                      : shown.map(
                                            (each) => html`<${Row}
                                                key=${each.id}
                                                row=${each}
                                                depth=${each.depth}
                                                team=${each.team}
                                                now=${now}
                                                steer=${steer}
                                                phone=${phone}
                                                color=${colorOf(each.id)}
                                                lit=${row === each.id}
                                                selected=${selected}
                                                onOpen=${open}
                                                onPick=${pick}
                                                onStopTask=${stopTask}
                                                onStopRun=${stopRun}
                                            />`,
                                        )
                              }
                          </div>
                      </div>
                  `
            }
        </div>
        ${
            phone &&
            chosen &&
            html`<div class="board-bar rb-bar" data-part="running-schedule">
                <${Detail}
                    schedule=${chosen}
                    now=${now}
                    steer=${steer}
                    color=${colorOf(chosen.session)}
                    onClose=${() => setSelected(null)}
                    onOpen=${open}
                    onCancel=${cancel}
                    onPause=${pause}
                />
            </div>`
        }
    </section>`;
}

function Search({ query, setQuery }) {
    return html`<label class=${`board-search ${query ? "filled" : ""}`}>
        <${Icon} name="search" size=${14} />
        <input
            placeholder="Find a session, task, or schedule"
            value=${query}
            onInput=${(event) => setQuery(event.currentTarget.value)}
            onKeyDown=${(event) => {
                if (event.key === "Escape" && query !== "") {
                    event.preventDefault();
                    setQuery("");
                }
            }}
        />
    </label>`;
}

const FOLDED = 5;

/**
 * A lead's workers under it, in the order the board gave, when the lead is on the board too: each a level deeper, and the
 * lead counting those it shows. A team stands where its first member would, so an idle lead comes up with its workers.
 */
function team(rows) {
    const byId = new Map(rows.map((each) => [each.id, each]));
    const shown = new Set(byId.keys());
    const kids = new Map();

    for (const each of rows) {
        const lead = each.run?.lead;

        if (lead !== undefined && lead !== each.id && shown.has(lead)) {
            kids.set(lead, [...(kids.get(lead) ?? []), each]);
        }
    }

    const placed = new Set();
    const out = [];

    const place = (each, depth) => {
        if (placed.has(each.id)) {
            return;
        }

        placed.add(each.id);
        out.push({ ...each, depth, team: kids.get(each.id)?.length ?? 0 });

        for (const kid of kids.get(each.id) ?? []) {
            place(kid, depth + 1);
        }
    };

    // The lead at the top of each row's team: it is placed with all of its own.
    const top = (each) => {
        const seen = new Set();
        let at = each;

        while (at.run?.lead !== undefined && shown.has(at.run.lead) && !seen.has(at.id)) {
            seen.add(at.id);
            at = byId.get(at.run.lead);
        }

        return at;
    };

    for (const each of rows) {
        place(top(each), 0);
    }

    // A loop of leads, which the list should never hold, still shows every row.
    for (const each of rows) {
        place(each, 0);
    }

    return out;
}

function Row({
    row,
    depth = 0,
    team = 0,
    now,
    steer,
    phone,
    color,
    lit,
    selected,
    onOpen,
    onPick,
    onStopTask,
    onStopRun,
}) {
    const run = row.run;
    const [unfolded, setUnfolded] = useState(false);
    const [confirm, setConfirm] = useState(null);
    const tasks = run?.tasks ?? [];
    const shownTasks =
        phone && !unfolded && tasks.length > FOLDED + 1 ? tasks.slice(0, FOLDED) : tasks;
    const held = row.schedules.some((each) => each.held);
    // Its folder from its run, or, idle, from its schedules or the session list.
    const cwd = run?.cwd ?? row.schedules.find((each) => each.sessionCwd)?.sessionCwd ?? row.cwd;
    const requests = (run?.approvals ?? 0) + (run?.card ? 1 : 0);
    const stalled = tasks.some((task) => task.stalled);
    const working = tasks.some((task) => task.status === "running");
    const scheduled = row.schedules.some((each) => each.paused === undefined);

    return html`<div
        class=${`rb-row ${lit ? "on" : ""} ${depth > 0 ? "rb-kid" : ""}`}
        role="row"
        data-row=${row.id}
        style=${depth > 0 ? `--rb-depth:${Math.min(depth, 3)}` : undefined}
    >
        <div class="rb-who" role="cell">
            <button class="rb-who-title" onClick=${() => onOpen(row.id)} title=${row.title}>
                <span class="folder-mark" style=${`--folder:${color}`}></span>
                <span class="rb-ellipsis">${row.title}</span>
                ${cwd && html`<span class="rb-who-path" title=${cwd}>${shortPath(cwd)}</span>`}
            </button>
            ${
                team > 0 &&
                html`<span class="rb-lead" title="Linked sessions started by this session">
                    leads ${team}
                </span>`
            }
        </div>
        <div class="rb-who-meta" role="cell">
            ${
                requests > 0 &&
                html`<span class="rb-wait">
                    ${requests > 1 ? `${requests} waiting` : row.request}
                </span>`
            }
            ${held && html`<span class="rb-wait">Held</span>`}
            ${stalled && html`<span class="rb-wait">Stalled</span>`}
            ${
                run &&
                requests === 0 &&
                !stalled &&
                html`<span>${working ? "Working" : "Pending"}</span>`
            }
            ${
                run?.busy &&
                run.runAt !== undefined &&
                html`<span class="rb-duration">Run ${elapsed(now - run.runAt)}</span>`
            }
            ${
                !run &&
                !held &&
                html`<span>
                    ${
                        row.work === "working" && team > 0
                            ? "Workers working"
                            : row.work === "waiting"
                              ? "Waiting"
                              : scheduled
                                ? "Scheduled"
                                : row.schedules.length
                                  ? "Paused"
                                  : "Idle"
                    }
                </span>`
            }
            ${
                steer &&
                run?.busy &&
                html`<button
                    class="rb-stop"
                    title="Stop the run"
                    aria-label=${`Stop the run in ${row.title}`}
                    aria-expanded=${confirm?.key === "run"}
                    onClick=${() =>
                        setConfirm(
                            confirm?.key === "run"
                                ? null
                                : {
                                      key: "run",
                                      title: `Stop “${row.title}”?`,
                                      text: "Pi will be notified and won’t retry it.",
                                      stop: () => onStopRun(row.id, row.title),
                                  },
                        )}
                >
                    <${Icon} name="stop" size=${14} />
                    <span>Stop</span>
                </button>`
            }
        </div>
        <div class="rb-cell" role="cell">
            ${row.step && html`<div class="rb-step" title=${row.step}>${row.step}</div>`}
            ${
                run && run.tasks.length > 0
                    ? html`${shownTasks.map((task) => {
                          const label = task.label;
                          const stoppable =
                              steer &&
                              (STOPPABLE[task.kind] !== undefined ||
                                  (task.subagent !== undefined &&
                                      (task.kind === "pi.generation" || task.kind === "pi.tool")));

                          return html`<div class="rb-task" key=${task.id} title=${label}>
                              ${
                                  task.status === "running"
                                      ? html`<${Spinner} hidden=${true} />`
                                      : html`<span class="rb-dot" aria-hidden="true">·</span>`
                              }
                              ${
                                  task.log
                                      ? html`<button
                                            class="rb-task-label rb-log"
                                            onClick=${() =>
                                                openSheet({ type: "background", job: task })}
                                        >
                                            View log: ${task.log}
                                        </button>`
                                      : html`<span class="rb-task-label">
                                            ${
                                                task.subagent &&
                                                html`<button
                                                    class="rb-agent"
                                                    title=${`Open ${task.subagent}`}
                                                    onClick=${() => onOpen(task.conversationId)}
                                                >
                                                    ${task.subagent}
                                                </button>${" "}`
                                            }${label}
                                        </span>`
                              }
                              ${task.heavy && html`<span class="rb-heavy">heavy</span>`}
                              <span
                                  class=${`rb-status ${task.stalled ? "warn" : ""} ${task.status === "queued" ? "in-queue" : task.status}`}
                                  title=${
                                      task.stalled
                                          ? `No progress since ${formatWhen(task.stalled)}`
                                          : undefined
                                  }
                              >
                                  ${task.stalled ? "stalled" : task.status}
                              </span>
                              <span class="rb-elapsed">
                                  ${task.since ? elapsed(now - task.since) : ""}
                              </span>
                              ${
                                  stoppable
                                      ? html`<button
                                            class="rb-x"
                                            title="Stop"
                                            aria-label=${`Stop ${task.subagent ?? task.label}`}
                                            aria-expanded=${confirm?.key === task.id}
                                            onClick=${() =>
                                                setConfirm(
                                                    confirm?.key === task.id
                                                        ? null
                                                        : {
                                                              key: task.id,
                                                              title: task.subagent
                                                                  ? `Stop ${task.subagent}?`
                                                                  : `Stop “${task.label}”?`,
                                                              text: "Pi hears that you stopped it.",
                                                              stop: () => onStopTask(task),
                                                          },
                                                )}
                                        >
                                            <${Icon} name="stop" size=${16} />
                                        </button>`
                                      : html`<span class="rb-x-space"></span>`
                              }
                          </div>
                          ${
                              task.status === "queued" &&
                              html`<div class="rb-task-note" key=${`${task.id}-note`}>
                                  ${
                                      task.waitsFor?.title
                                          ? `Waiting on “${task.waitsFor.title}”.`
                                          : "Waiting on another heavy job."
                                  }
                              </div>`
                          }`;
                      })}
                      ${
                          shownTasks.length < tasks.length &&
                          html`<button class="rb-more" onClick=${() => setUnfolded(true)}>
                              +${tasks.length - shownTasks.length} more
                          </button>`
                      }
                      ${
                          (run.model || run.spent > 0) &&
                          html`<div class="rb-foot">
                              ${run.model && html`<span>${run.model}</span>`}
                              ${run.spent > 0 && html`<span>${dollars(run.spent)} spent</span>`}
                          </div>`
                      }`
                    : null
            }
            ${
                row.schedules.length > 0
                    ? row.schedules.map(
                          (schedule) => html`<button
                              key=${schedule.id}
                              class=${`rb-sched ${schedule.held ? "held" : ""} ${schedule.paused !== undefined ? "paused" : ""} ${selected === scheduleKey(schedule) ? "on" : ""}`}
                              onClick=${() => onPick(schedule)}
                          >
                              <span class="rb-sched-text">${schedule.text}</span>
                              <span class="rb-sched-time" title=${schedule.zone}>
                                  ${
                                      schedule.paused !== undefined
                                          ? "Paused"
                                          : schedule.held
                                            ? "Held"
                                            : `${clock(schedule.next, schedule.zone, now)}${zoneName(schedule.zone, schedule.next) ? ` ${zoneName(schedule.zone, schedule.next)}` : ""}`
                                  }
                              </span>
                              <span class="rb-sched-rule rb-ellipsis">
                                  ${schedule.repeat ? `↻ ${repeatText(schedule)}` : "once"}
                              </span>
                              <span class="rb-sched-rel">
                                  ${
                                      schedule.paused === undefined
                                          ? `${relative(schedule.next, now)}${schedule.every ? ` · ${schedule.runs}×` : ""}${schedule.skipped > 0 ? ` · skipped ${schedule.skipped}×` : ""}`
                                          : ""
                                  }
                              </span>
                          </button>`,
                      )
                    : null
            }
        </div>
        ${
            confirm &&
            (confirm.key === "run" ? run?.busy : tasks.some((task) => task.id === confirm.key)) &&
            html`<div class="rb-confirm" key=${confirm.key}>
                <${Confirm}
                    title=${confirm.title}
                    text=${confirm.text}
                    yes="Stop"
                    onYes=${async () => (await confirm.stop()) && setConfirm(null)}
                    onNo=${() => setConfirm(null)}
                />
            </div>`
        }
    </div>`;
}
