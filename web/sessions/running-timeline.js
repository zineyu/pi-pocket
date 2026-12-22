// Running now board timeline view, schedule detail panel, needs/next-up lists, and shared time/label formatters.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Confirm } from "../composer/model-confirm.js";
import { canSteer, store } from "../core/store.js";
import { openApproval } from "../transcript/approvals.js";
import { formatClock, html, Icon, repeatText } from "../core/ui.js";

/** How many times of a repeat the server lists at most (`UPCOMING` in `src/server/running.ts`). */
export const LISTED = 24;

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The timeline's ranges: how much it shows, the step between its ticks, and how wide an hour is at the least. */
export const RANGES = {
    day: { label: "24h", span: DAY, step: 3 * HOUR, hourPx: 22 },
    three: { label: "3d", span: 3 * DAY, step: 6 * HOUR, hourPx: 8 },
    week: { label: "7d", span: 7 * DAY, step: DAY, hourPx: 4.2 },
};

/** How far into the past a run's bar takes the pointer: a run that just began has a bar a pin's width wide. */
export const REACH = 24;

/** How much of the timeline is the past: where work started, and what just went out. */
export const PAST = 0.14;

/** A schedule's id is unique only in its own session: the board, which lists every session's, names one by both. */
export const scheduleKey = (schedule) => `${schedule.session}:${schedule.id}`;

/** Close the board: back to the conversation, or the home screen, it took the place of. */
export const closeRunning = () => store.set({ board: false, boardAgents: null });

const pad = (n) => String(n).padStart(2, "0");

/**
 * A date formatter, made once for each locale and set of options: making one costs far more than using it, and the
 * board's timeline formats a time for each of its marks.
 */
const formatters = new Map();

/** This browser's time zone. */
export const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function formatter(locale, options) {
    const key = `${locale ?? ""} ${JSON.stringify(options)}`;
    let format = formatters.get(key);

    if (format === undefined) {
        format = new Intl.DateTimeFormat(locale, options);
        formatters.set(key, format);
    }

    return format;
}

/** "41s", "2m 14s", "1h 05m", "3d 4h". */
export function elapsed(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));

    if (s < 60) {
        return `${s}s`;
    }

    const m = Math.floor(s / 60);

    if (m < 60) {
        return `${m}m ${pad(s % 60)}s`;
    }

    const h = Math.floor(m / 60);

    return h < 24 ? `${h}h ${pad(m % 60)}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "45m", "1h 25m", "2d 16h". */
export function span(ms) {
    const m = Math.round(Math.abs(ms) / MINUTE);

    if (m < 60) {
        return `${m}m`;
    }

    const h = Math.floor(m / 60);

    if (h < 24) {
        return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
    }

    return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ""}`;
}

export const relative = (at, now) => (at >= now ? `in ${span(at - now)}` : `${span(now - at)} ago`);

export function clock(at, zone, now, { day = "auto" } = {}) {
    const time = formatClock(
        formatter("en-GB", {
            timeZone: zone,
            hourCycle: "h23",
            hour: "2-digit",
            minute: "2-digit",
        }).format(at),
    );
    const sameDay =
        formatter("en-CA", { timeZone: zone, dateStyle: "short" }).format(at) ===
        formatter("en-CA", { timeZone: zone, dateStyle: "short" }).format(now);

    if (day === "never" || (day === "auto" && sameDay)) {
        return time;
    }

    const date = formatter(undefined, {
        timeZone: zone,
        ...(at - now < 6 * DAY ? { weekday: "short" } : { day: "numeric", month: "short" }),
    }).format(at);

    return `${date} ${time}`;
}

/** The time zone's short name, when it is not this browser's: "UTC", "CET". */
export function zoneName(zone, at) {
    if (zone === HERE) {
        return "";
    }

    return (
        formatter("en-US", { timeZone: zone, timeZoneName: "short" })
            .formatToParts(at)
            .find((part) => part.type === "timeZoneName")?.value ?? zone
    );
}

export const dollars = (amount) =>
    amount >= 100 ? `$${amount.toFixed(0)}` : `$${amount.toFixed(2)}`;

export const shortPath = (path) => path?.replace(/^\/home\/[^/]+/, "~").replace(/^\/root/, "~");

/** Who set a schedule up, as its sheet says: you, a person, or Pi (for someone). */
export function setBy(schedule) {
    const { me } = store.state;
    const name = (id) => (id === me?.id ? "you" : "someone");

    if (schedule.by !== undefined) {
        return name(schedule.by);
    }

    return schedule.requestedBy === undefined ? "Pi" : `Pi, for ${name(schedule.requestedBy)}`;
}

export function heldWhy(schedule) {
    const { held } = schedule;

    if (held?.startsWith("they ") && schedule.by !== undefined) {
        const who = schedule.by === store.state.me?.id ? "You" : "Someone";

        return `${who} ${held.slice("they ".length)}`;
    }

    return held;
}

/** The timeline's width when it last showed: 0 until it has been measured once. */
let lastWidth = 0;

/**
 * One lane per session: its scheduled messages as pins at their times (a diamond for a repeat, a ring for one that
 * goes out once, amber while held), how long it has been at work as a bar up to now, and a line at now.
 */
export function Timeline({
    rows,
    range,
    setRange,
    now,
    selected,
    row,
    phone,
    next,
    colorOf,
    onPick,
    onRow,
}) {
    const scroller = useRef(null);
    // The width it had when last shown: the first draw uses it rather than measuring, which would make the browser lay
    // the whole board out at once, then draw it again. The observer says when it differs, after the browser's layout.
    const [width, setWidth] = useState(lastWidth);
    const [tip, setTip] = useState(null);
    const [expanded, setExpanded] = useState(() => rows.length <= 4 && !!next);
    const r = RANGES[range];

    useEffect(() => {
        const box = scroller.current;

        if (!box) {
            return;
        }

        const watch = new ResizeObserver(([entry]) => {
            lastWidth = Math.round(entry.contentRect.width);
            setWidth(lastWidth);
        });

        watch.observe(box);

        return () => watch.disconnect();
    }, []);

    const full = Math.max(width, Math.round((r.span / HOUR) * r.hourPx * (phone ? 1.6 : 1)));
    const t0 = now - r.span * PAST;
    const t1 = t0 + r.span;
    const x = (t) => ((t - t0) / r.span) * full;

    // Scrolled so that now shows, a little in from the left, when the range changes or the board opens.
    useLayoutEffect(() => {
        const box = scroller.current;

        if (box && width > 0) {
            box.scrollLeft = Math.max(0, x(now) - width * PAST);
        }
    }, [range, width > 0]);

    const ticks = [];

    for (let t = Math.ceil(t0 / r.step) * r.step; t < t1; t += r.step) {
        const local = new Date(t);
        const midnight = local.getHours() === 0 && local.getMinutes() === 0;

        if (!midnight && Math.abs(x(t) - x(now)) < 46) {
            continue;
        }

        ticks.push({
            at: t,
            day: midnight,
            label:
                midnight || range === "week"
                    ? formatter(undefined, {
                          weekday: "short",
                          ...(range === "week" ? { day: "numeric" } : {}),
                      }).format(local)
                    : clock(t, HERE, t, { day: "never" }),
        });
    }

    const lanes = (expanded ? rows : []).map((each) => {
        const marks = [];
        const run = each.run;

        if (run && run.tasks.length > 0) {
            const prompt = run.prompt;
            // A busy session's run began with its last message: that time outlasts a server restart, which the tasks'
            // own first-seen times do not.
            const start = Math.min(
                ...run.tasks.map((task) => task.since ?? now),
                run.busy && prompt?.at ? prompt.at : now,
            );
            const from = Math.max(0, x(start));

            const show = (event) => {
                const box = event.currentTarget.getBoundingClientRect();
                const gist = prompt ? messageGist(prompt.text) : undefined;
                const by = prompt?.from ?? gist?.source;
                const who = by ? `${by} · ` : "";
                const sent = prompt?.at ? `sent ${relative(prompt.at, now)} · ` : "";

                setTip({
                    text: gist?.text ?? "No message found",
                    when: `${who}${sent}at work for ${elapsed(now - start)}`,
                    x: Math.min(
                        box.right - 20,
                        Math.max(box.left, (event.clientX ?? box.left) - 20),
                    ),
                    y: box.bottom,
                    long: true,
                });
            };

            // The bar is thin; a lane-tall area over it takes the pointer, and a tap on a phone, where nothing hovers.
            marks.push(html`<button
                key="run"
                class="rb-runhit"
                style=${`left:${Math.max(0, from - REACH)}px;width:${x(now) - Math.max(0, from - REACH)}px;--bar-from:${from - Math.max(0, from - REACH)}px`}
                aria-label=${`At work for ${elapsed(now - start)}${prompt ? `. Last message: ${messageGist(prompt.text).text}` : ""}`}
                onPointerEnter=${(event) => event.pointerType === "mouse" && show(event)}
                onPointerLeave=${(event) => event.pointerType === "mouse" && setTip(null)}
                onClick=${(event) => (tip?.long ? setTip(null) : show(event))}
            >
                <span
                    class=${`rb-runbar ${run.tasks.some((task) => task.status === "running") ? "busy" : ""} ${run.approvals > 0 || run.card ? "waiting" : ""}`}
                ></span>
            </button>`);
        }

        // A label for a lane's first pin, where there is room for it before the next.
        const all = each.schedules
            .flatMap((schedule) => schedule.upcoming.filter((t) => t <= t1).map(x))
            .sort((a, b) => a - b);

        // A label starts 12px after its pin, at about 6.5px a character, padded.
        const room = (at, text) => {
            const end = 12 + text.length * 6.5 + 6 + 10;

            return all.every((other) => other <= at || other - at > end);
        };

        let labelled = phone;

        for (const schedule of each.schedules) {
            // The server lists a repeat's next `LISTED` times at most: past the last one, a dashed line says it goes on.
            const last = schedule.upcoming[schedule.upcoming.length - 1];

            if (schedule.every && schedule.upcoming.length >= LISTED && last < t1) {
                marks.push(html`<span
                    key=${`${schedule.id}-tail`}
                    class=${`rb-pin-tail ${schedule.held ? "held" : ""}`}
                    style=${`left:${x(last)}px;width:${Math.max(0, full - x(last))}px`}
                    title=${`Goes on ${repeatText(schedule) ?? ""}`}
                ></span>`);
            }

            schedule.upcoming
                .filter((t) => t <= t1)
                .forEach((t, i) => {
                    const left = x(t);
                    const label = `${clock(t, schedule.zone, now)}${zoneName(schedule.zone, t) ? ` ${zoneName(schedule.zone, t)}` : ""}`;

                    marks.push(html`<button
                        key=${`${schedule.id}-${t}`}
                        class=${`rb-pin ${schedule.every ? "repeat" : ""} ${i > 0 ? "later" : ""} ${schedule.held ? "held" : ""} ${selected === scheduleKey(schedule) ? "on" : ""}`}
                        style=${`left:${left}px`}
                        aria-label=${`${schedule.text}, ${label}`}
                        tabIndex=${i > 0 ? -1 : 0}
                        onClick=${() => onPick(schedule)}
                        onPointerEnter=${(event) => {
                            const box = event.currentTarget.getBoundingClientRect();

                            setTip({
                                text: schedule.text,
                                when: `${label} · ${relative(t, now)}${schedule.held ? " · held" : ""}`,
                                x: box.left,
                                y: box.bottom,
                            });
                        }}
                        onPointerLeave=${() => setTip(null)}
                    ></button>`);

                    const text = clock(t, HERE, now);

                    if (
                        !labelled &&
                        left < full - 60 &&
                        Math.abs(left - x(now)) > 24 &&
                        room(left, text)
                    ) {
                        marks.push(html`<span
                            key=${`${schedule.id}-label`}
                            class="rb-pin-label"
                            style=${`left:${left}px`}
                        >
                            ${text}
                        </span>`);
                        labelled = true;
                    }
                });
        }

        return { id: each.id, title: each.title, marks };
    });

    const legend = html`<span class="rb-legend" aria-hidden="true">
        <span><i class="rb-pin once"></i>once</span>
        <span><i class="rb-pin repeat"></i>repeats</span>
        <span><i class="rb-pin held"></i>held</span>
        <span><i class="rb-runbar busy"></i>at work</span>
        <span><i class="rb-runbar waiting"></i>waits for you</span>
    </span>`;

    return html`<section
        class=${`rb-timeline ${expanded ? "" : "folded"}`}
        hidden=${rows.length === 0}
        data-part="running-timeline"
        aria-label="Schedule timeline"
    >
        <div class="rb-tl-head">
            <button
                class="rb-disclosure"
                aria-expanded=${expanded}
                onClick=${() => {
                    setExpanded(!expanded);
                    setTip(null);
                }}
            >
                <${Icon} name="chevron" size=${14} />
                <span>${next ? "Coming up" : "Timeline"}</span>
                <span class="rb-tl-next" title=${next?.text}>
                    ${next ? `${relative(next.next, now)} · ${next.text}` : "No upcoming runs"}
                </span>
            </button>
            ${!phone && legend}
            <div class="segmented rb-range" role="group" aria-label="Range">
                ${Object.entries(RANGES).map(
                    ([key, each]) => html`<button
                        class=${range === key ? "on" : ""}
                        aria-pressed=${range === key}
                        onClick=${() => setRange(key)}
                    >
                        ${each.label}
                    </button>`,
                )}
            </div>
        </div>
        <div class="rb-tl-grid">
            <div class="rb-tl-labels">
                <div class="rb-axis"></div>
                ${lanes.map(
                    (lane) => html`<button
                        key=${lane.id}
                        class=${`rb-lane-label ${row === lane.id ? "on" : ""}`}
                        title=${lane.title}
                        onClick=${() => onRow(lane.id)}
                    >
                        <span class="folder-mark" style=${`--folder:${colorOf(lane.id)}`}></span>
                        <span class="rb-ellipsis">${lane.title}</span>
                    </button>`,
                )}
            </div>
            <div class="rb-tl-scroll" ref=${scroller} onScroll=${() => setTip(null)}>
                <div class="rb-tl-track" style=${`width:${full}px`}>
                    <div class="rb-axis">
                        ${ticks.map(
                            (each) => html`<span
                                key=${each.at}
                                class=${`rb-tick ${each.day ? "day" : ""}`}
                                style=${`left:${x(each.at)}px`}
                            >
                                ${each.label}
                            </span>`,
                        )}
                    </div>
                    ${ticks.map(
                        (each) => html`<span
                            key=${`g${each.at}`}
                            class=${`rb-gridline ${each.day ? "day" : ""}`}
                            style=${`left:${x(each.at)}px`}
                        ></span>`,
                    )}
                    <div class="rb-past" style=${`width:${x(now)}px`}></div>
                    ${lanes.map(
                        (lane) => html`<div
                            key=${lane.id}
                            class=${`rb-lane ${row === lane.id ? "on" : ""}`}
                        >
                            ${phone && html`<span class="rb-lane-name">${lane.title}</span>`}
                            ${lane.marks}
                        </div>`,
                    )}
                    <div class="rb-now" style=${`left:${x(now)}px`}>
                        <span>
                            ${clock(now, HERE, now, { day: "never" })}
                        </span>
                    </div>
                    ${
                        lanes.length === 0 &&
                        html`<div class="rb-tl-empty">Nothing to show here.</div>`
                    }
                </div>
            </div>
        </div>
        ${phone && legend}
        ${
            tip &&
            html`<div
                class=${`rb-tip ${tip.long ? "long" : ""}`}
                role="tooltip"
                style=${`left:${Math.min(innerWidth - (tip.long ? 370 : 270), Math.max(8, tip.x - 20))}px;top:${tip.y + 8}px`}
            >
                <b>${tip.text}</b>${tip.when}
            </div>`
        }
    </section>`;
}

/** How many of a session's tasks a phone's card shows before "more". */

export function Detail({ schedule, now, steer, color, onClose, onOpen, onCancel, onPause }) {
    const [confirming, setConfirming] = useState(false);
    const zone = zoneName(schedule.zone, schedule.next);

    useEffect(() => setConfirming(false), [schedule.session, schedule.id]);

    return html`<div class="rb-detail">
        <div class="rb-detail-head">
            <span class="folder-mark" style=${`--folder:${color}`}></span>
            <button class="rb-detail-title rb-ellipsis" onClick=${() => onOpen(schedule.session)}>
                ${schedule.sessionTitle}
            </button>
            <button class="icon-button" aria-label="Close details" onClick=${onClose}>
                <${Icon} name="close" size=${16} />
            </button>
        </div>
        ${
            schedule.paused !== undefined &&
            html`<div class="rb-held rb-paused">
                ${`Paused at ${clock(schedule.paused, schedule.zone, now, { day: "always" })}.`}
            </div>`
        }
        ${
            schedule.held &&
            html`<div class="rb-held">
                Held: ${heldWhy(schedule)}. Cancels at run time unless resolved.
            </div>`
        }
        <div class="rb-detail-body">
            <pre class="rb-message">${schedule.text}</pre>
            <dl class="rb-facts">
                <dt>${schedule.repeat ? "Repeats" : "Goes out"}</dt>
                <dd>${schedule.repeat ? repeatText(schedule) : "once"}</dd>
                <dt>Next</dt>
                <dd>
                    ${
                        schedule.paused !== undefined
                            ? "paused"
                            : html`${clock(schedule.next, schedule.zone, now, { day: "always" })}
                                  ${zone && ` ${zone}`}
                                  ${" · "}
                                  ${relative(schedule.next, now)}`
                    }
                </dd>
                <dt>Zone</dt>
                <dd>${schedule.zone}</dd>
                <dt>Set by</dt>
                <dd>${setBy(schedule)}</dd>
                <dt>Set up</dt>
                <dd>${relative(schedule.createdAt, now)}</dd>
                ${
                    schedule.every &&
                    html`<dt>Went out</dt>
                        <dd>${schedule.runs} ${schedule.runs === 1 ? "time" : "times"}</dd>`
                }
                <dt>Id</dt>
                <dd class="mono">${schedule.id}</dd>
            </dl>
            ${
                schedule.upcoming.length > 1 &&
                html`<div class="rb-sub">Coming up</div>
                    <div class="rb-upcoming">
                        ${schedule.upcoming.slice(0, 5).map(
                            (t) =>
                                html`<span key=${t}>
                                        ${clock(t, schedule.zone, now, { day: "always" })}
                                        ${zone && ` ${zone}`}
                                    </span>`,
                        )}
                    </div>`
            }
        </div>
        ${
            steer && confirming
                ? html`<div class="rb-actions">
                      <${Confirm}
                          title="Delete this schedule?"
                          text="It will not go out again."
                          yes="Delete"
                          onYes=${() => {
                              setConfirming(false);
                              onCancel(schedule);
                          }}
                          onNo=${() => setConfirming(false)}
                      />
                  </div>`
                : html`<div class="rb-actions">
                      <button class="button" onClick=${() => onOpen(schedule.session)}>
                          Open session
                      </button>
                      ${
                          steer &&
                          html`<button class="button" onClick=${() => onPause(schedule)}>
                                  ${schedule.paused === undefined ? "Pause" : "Resume"}
                              </button>
                              <button class="button danger" onClick=${() => setConfirming(true)}>
                                  Delete
                              </button>`
                      }
                  </div>`
        }
    </div>`;
}

const NEEDS_SHOWN = 6;

export function Needs({ needs, colorOf, onOpen, onPick }) {
    const [all, setAll] = useState(false);

    if (needs.length === 0) {
        return null;
    }

    // One more row costs the room of the button.
    const shown = all || needs.length <= NEEDS_SHOWN + 1 ? needs : needs.slice(0, NEEDS_SHOWN);

    const count = needs.reduce((sum, each) => sum + 1 + (each.more ?? 0), 0);

    const open = (each, event) => {
        if (each.schedule) {
            onPick(each.schedule);

            return;
        }

        const { me, sessions } = store.state;
        const { ask } = each;

        if (
            ask &&
            me &&
            canSteer() &&
            ask.requestedBy === me.id &&
            sessions.find((session) => session.id === each.session)?.approval === ask
        ) {
            closeRunning();
            openApproval(ask, event);
        } else {
            onOpen(each.approvalConversationId ?? each.session);
        }
    };

    return html`<div class="rb-panel board-needs" data-part="running-needs">
        <div class="label">
            Needs attention <span class="board-needs-count">${count}</span>
        </div>
        ${shown.map(
            (each) => html`<button
                key=${each.key}
                class="board-need waiting"
                onClick=${(event) => open(each, event)}
            >
                <span class="folder-mark" style=${`--folder:${colorOf(each.session)}`}></span>
                <span class="board-need-main">
                    <span class="board-need-head">
                        <b>${each.title}</b>
                        <span class="board-need-what">
                            ${each.status}${each.more > 0 ? ` +${each.more} more` : ""}
                        </span>
                    </span>
                    <span class="board-need-session">${each.what}</span>
                </span>
            </button>`,
        )}
        ${
            needs.length > NEEDS_SHOWN + 1 &&
            html`<button class="board-live-more rb-needs-more" onClick=${() => setAll(!all)}>
                ${all ? "Show fewer" : `Show ${needs.length - shown.length} more`}
            </button>`
        }
    </div>`;
}

/** The next runs of all schedules, by moment: their times are this browser's, so the list reads in order. */
export function NextUp({ schedules, now, colorOf, onPick }) {
    const times = schedules
        .filter((each) => !each.held)
        .flatMap((each) => each.upcoming.slice(0, 4).map((at) => ({ at, schedule: each })))
        .sort((a, b) => a.at - b.at)
        .slice(0, 6)
        .map((each) => ({ ...each, label: clock(each.at, HERE, now) }));

    if (times.length === 0) {
        return null;
    }

    const longest = Math.max(...times.map(({ label }) => label.length));

    return html`<div
        class="rb-panel"
        data-part="running-next"
        style=${`--next-time: ${longest}ch`}
    >
        <div class="label">Next up</div>
        ${times.map(
            ({ at, schedule, label }) => html`<button
                key=${`${scheduleKey(schedule)}-${at}`}
                class="rb-next"
                onClick=${() => onPick(schedule)}
            >
                <span class="rb-next-time">${label}</span>
                <span class="folder-mark" style=${`--folder:${colorOf(schedule.session)}`}></span>
                <span class="rb-ellipsis grow">${schedule.text}</span>
                <span class="rb-next-rel">${relative(at, now)}</span>
            </button>`,
        )}
    </div>`;
}
