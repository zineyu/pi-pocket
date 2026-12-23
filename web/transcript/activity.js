// What Pi did: its thinking and tool calls, a line each on a timeline, folded into groups that open. It hears which
// answer a jump asked to see (`pocket:reveal`).
import { useEffect, useRef, useState } from "preact/hooks";
import { activityOpen } from "../lib/activity-fold.js";
import { agyViewer } from "./agy-links.js";
import { describeCall, describersRevision } from "../lib/calls.js";
import { fromServer } from "../core/seen.js";
import { InlineArtifact } from "./rich.js";
import { SurfaceCard } from "../ext-host/surfaces.js";
import { store } from "../core/store.js";
import { prefs } from "../core/theme.js";
import { STOPPED, summarize } from "../lib/turns.js";
import { formatDuration, html, Icon } from "../core/ui.js";
import { FoldedLessons, memoryAvailable } from "../core/memory.js";
import { agentsKey, keep, Memo, settledFor, unrolling } from "../core/transcript-shared.js";
import { pendingLabel } from "../core/approvals.js";
import {
    callStatus,
    decisionOf,
    getRevealing,
    getRevealingCall,
    isArtifactCall,
    LESSON_CARDS,
    lessonCardAt,
    matchesRevealCall,
    newestLessonCallOf,
    setNewestLessonCall,
    ThoughtStep,
    ToolStep,
} from "./activity-steps.js";
export { LESSON_CARDS, setNewestLessonCall };

// ─── What Pi did: its thinking and tool calls, a line each on a timeline ───────────────

/** Measure the visible end before Preact draws. After follow places it, uncover the new work
 * and move its neighbors from their old screen positions, without changing layout or scroll. */
export function activityShift(column, previous) {
    if (!column) {
        return null;
    }

    const edge = column.parentElement.getBoundingClientRect().top;
    const before = new Map();
    let start;

    for (let row = column.lastElementChild; row; row = row.previousElementSibling) {
        const { top, bottom, height } = row.getBoundingClientRect();

        if (bottom < edge) {
            break;
        }

        if (row.matches(".live-line, .live-thought, .approval")) {
            start = top;
        }

        before.set(row, { top, height: height - (previous?.hidden(row) ?? 0) });
    }

    return () => {
        const moving = new Map();
        let first;
        let above;

        const cancel = () => {
            for (const { animation } of moving.values()) {
                animation.onfinish = null;
                animation.cancel();
            }

            moving.clear();
            column.removeAttribute("data-shifting");
        };

        for (let row = column.lastElementChild; row; row = row.previousElementSibling) {
            const old = before.get(row);
            const card = row.matches(".activity");
            const { top, bottom, height } = row.getBoundingClientRect();

            if (bottom < edge && !old) {
                break;
            }

            const fresh = card && !old && row.matches(".enter:not([data-arrived])");
            const from = old?.top ?? (fresh ? start : undefined);
            const distance = from === undefined ? (above ?? 0) : from - top;
            const cut = card && (old || fresh) ? Math.max(0, height - (old?.height ?? 0)) : 0;

            above = old ? distance : above;

            if (Math.abs(distance) < 1 && cut < 1) {
                continue;
            }

            const frames = { transform: [`translateY(${distance}px)`, "translateY(0)"] };

            if (cut > 0) {
                frames.clipPath = [
                    `inset(0 0 ${cut}px 0 round var(--r-card))`,
                    "inset(0 round var(--r-card))",
                ];
            }

            const animation = row.animate(frames, {
                duration: 290,
                easing: "cubic-bezier(0.24, 0.66, 0.25, 1)",
            });

            first ??= animation;
            moving.set(row, { animation, cut });
        }

        if (!first) {
            return null;
        }

        column.dataset.shifting = "";
        first.onfinish = cancel;

        return {
            cancel,
            // A second call can arrive before the first one has finished opening.
            hidden(row) {
                const step = moving.get(row);

                return (
                    step &&
                    step.cut * (1 - (step.animation.effect.getComputedTiming().progress ?? 1))
                );
            },
        };
    };
}

/** Groups opened or closed by hand, per conversation and group, for as long as the page is open. */
const openedGroups = new Map();
/**
 * An open group draws its newest steps, this many, and a button for the rest: a long run of Pi's alone can be hundreds of
 * steps, which made opening its session freeze on a phone. Groups shown in full, by hand or by a jump, are kept here.
 */
const GROUP_STEPS = 24;
const wholeGroups = new Map();
/** When this page first saw a group that began before any of its entries was stored: the start of its clock. */
const groupSeen = new Map();
/** Where a group's clock stood when it last ticked: the end of a group whose stored times do not say. */
const groupTicked = new Map();

/**
 * How long a group took, from when its first answer began to its last result; ticking while it is live, without
 * drawing the group again. A group whose stored times do not say how long (a thought, then words) keeps what its clock
 * showed, or shows nothing.
 */
function GroupTime({ id, start, end, live }) {
    const [, tick] = useState(0);

    useEffect(() => {
        if (!live) {
            return;
        }

        const timer = setInterval(() => tick((n) => n + 1), 1000);

        return () => clearInterval(timer);
    }, [live]);

    if (start === undefined) {
        return null;
    }

    let until = end;

    if (live) {
        until = Date.now();
        keep(groupTicked, id, until);
    } else if (!(until > start)) {
        until = groupTicked.get(id);
    }

    if (until === undefined || !Number.isFinite(until) || until < start) {
        return null;
    }

    return html`<span class=${`activity-time ${live ? "live" : ""}`}>${formatDuration(until - start)}</span>`;
}

/**
 * Pi's thinking and tool calls between two of its words, as one line: what they did, and how long they took. It opens
 * into a timeline, a line per call, each drawn again only when what it shows changes. Open while it is live or in the
 * newest turn, closed before, unless opened or closed by hand. A command repeated on its approval card starts folded,
 * as does every group with Appearance's Keep activity folded.
 */
export function ActivityGroup({
    item,
    live,
    newest,
    after,
    busy,
    results,
    slots,
    approvals,
    conversationId,
}) {
    const id = `${conversationId}:${item.key}`;
    const [, redraw] = useState(0);
    const [fresh] = useState(() => settledFor !== null && settledFor === conversationId);
    // Only a group opened by hand gets the disclosure transition.
    const unrolled = useRef(-Infinity);

    if (
        (getRevealing().entryId !== null &&
            Date.now() - getRevealing().at < 2000 &&
            item.anchors.includes(getRevealing().entryId)) ||
        (getRevealingCall().callId !== null &&
            Date.now() - getRevealingCall().at < 2000 &&
            matchesRevealCall(item, getRevealingCall()))
    ) {
        keep(openedGroups, id, true);
        keep(wholeGroups, id, true);
    }

    const all = item.before.length === 0 ? item.steps : [...item.before, ...item.steps];
    const duplicate =
        all.length === 1 &&
        all[0].canRun &&
        repeatsCommand(all[0].block, results, slots, approvals);
    // Fold only on arrival. A later change must not close a step someone is reading.
    const initialWait = useRef(duplicate ? approvals[0].id : null);

    const released =
        initialWait.current !== null && (!duplicate || approvals[0].id !== initialWait.current);

    if (released) {
        initialWait.current = null;
    }

    // Count even the steps before the window: showing older ones never looks like new work.
    // The group has its own entrance. Only later steps and a command just uncovered by a decision arrive here.
    const previous = useRef(all.length);
    const added = released ? 1 : all.length - previous.current;

    previous.current = all.length;

    // A thought alone is the group's own line, not a step under a line that says the same: it opens to its words,
    // which stay folded until asked for, as a thought on the timeline does.
    const lone = all.length === 1 && all[0].block.type === "thinking" ? all[0] : null;
    // Show thinking on Open: thoughts show their words once written, unless Keep activity folded holds them shut.
    // Folded, an opened one does.
    const words = prefs().showThinking === "open";
    const open = activityOpen({
        chosen: openedGroups.get(id),
        lone: lone && {
            partial: lone.block.partial,
            streaming: lone.streaming,
            text: lone.block.text,
        },
        live,
        newest,
        words,
        fold: prefs().foldActivity === true || initialWait.current !== null,
    });

    // Calls that failed, said on the line too: folded, "edited 1" alone would read as done. A call someone denied did
    // not fail, nor a script stopped by a denial: its line says who denied it.
    const isFailedStep = (step) => {
        const result = step.block.type === "toolCall" ? results.get(step.block.id) : undefined;

        return (
            result?.isError === true &&
            !STOPPED.test(result.text ?? "") &&
            decisionOf(store.state.view.decisions, step.block, result)?.allow !== false
        );
    };

    const failed = all.filter(isFailedStep).length;
    // The lessons Pi saved, changed, or forgot in the steps it draws, by step: folded, those that still wait show on or
    // under its line, as opened they show at their steps. `item.before`'s are in rows not shown, as opened.
    const lessonAt =
        open || lone || !memoryAvailable(conversationId)
            ? []
            : item.steps.flatMap((step, index) => {
                  const lesson =
                      step.block.type === "toolCall" && step.block.name === "memory"
                          ? (results.get(step.block.id)?.details?.lesson ??
                            slots.get(step.block.id)?.details?.lesson)
                          : undefined;

                  return typeof lesson === "string" && lessonCardAt(lesson, step.block.id)
                      ? [{ lesson, index }]
                      : [];
              });
    const lessons = lessonAt.map((each) => each.lesson);
    const lessonBadge = prefs().foldedLessons === "badge";
    const first = all[0];
    let start = first.entry?.at === undefined ? undefined : fromServer(first.entry.at);

    if (start === undefined && first.entry === undefined) {
        if (!groupSeen.has(id)) {
            keep(
                groupSeen,
                id,
                after === undefined ? Date.now() : Math.min(Date.now(), fromServer(after)),
            );
        }

        start = groupSeen.get(id);
    }

    // The last result, or the last answer when the group ends with a thought.
    const times = all
        .flatMap((step) => [
            step.entry?.at,
            step.block.type === "toolCall" ? results.get(step.block.id)?.at : undefined,
        ])
        .filter((at) => at !== undefined);
    const end = times.length === 0 ? undefined : fromServer(Math.max(...times));
    const thinking =
        live && item.steps.at(-1).streaming && item.steps.at(-1).block.type === "thinking";
    // The steps' names, as the timeline draws them (below).
    const keys = new Set();
    // Begun in rows not shown, it goes on from their last call: a thought keeps its name when they show.
    const earlier = item.before.findLast((step) => step.block.type === "toolCall");
    let lastCall = earlier ? `c:${earlier.block.id || "#"}` : "start";
    let thoughts = 0;
    // A jump to one of its answers (Find, a pin, Changes, citation) opens it: `jumpToEntry` says which.
    const anchors = item.anchors.join();
    const callIds = item.steps
        .filter((step) => step.block.type === "toolCall")
        .map((step) => step.block.id)
        .join();
    // The steps not drawn yet, the oldest: each still names the steps after it (below), so keys stay as they were.
    const hidden = wholeGroups.get(id) ? 0 : Math.max(0, item.steps.length - GROUP_STEPS);

    useEffect(() => {
        if (anchors === "" && callIds === "") {
            return;
        }

        const reveal = (event) => {
            if (item.anchors.includes(event.detail)) {
                keep(openedGroups, id, true);
                keep(wholeGroups, id, true);
                redraw((n) => n + 1);
            }
        };

        const revealCall = (event) => {
            if (matchesRevealCall(item, event.detail)) {
                keep(openedGroups, id, true);
                keep(wholeGroups, id, true);
                redraw((n) => n + 1);
            }
        };

        document.addEventListener("pocket:reveal", reveal);
        document.addEventListener("pocket:reveal-call", revealCall);

        return () => {
            document.removeEventListener("pocket:reveal", reveal);
            document.removeEventListener("pocket:reveal-call", revealCall);
        };
    }, [anchors, callIds, id]);

    return html`<div
        class=${`activity ${open ? "open" : ""} ${fresh ? "enter" : ""}`}
        data-part="activity"
        data-state=${open ? "open" : undefined}
    >
        ${item.anchors.map(
            (entryId) => html`<span class="entry-anchor" id=${`entry-${entryId}`}></span>`,
        )}
        <button
            class="activity-head"
            data-part="activity-head"
            aria-expanded=${open}
            onClick=${() => {
                unrolled.current = open ? -Infinity : performance.now();
                keep(openedGroups, id, !open);

                // A waiting lesson or a failed step shows right away, even when hidden above the fold.
                if (
                    !open &&
                    (lessonAt.some((each) => each.index < hidden) ||
                        item.steps.some((step, index) => index < hidden && isFailedStep(step)))
                ) {
                    keep(wholeGroups, id, true);
                }

                redraw((n) => n + 1);
            }}
        >
            <${Icon} name="chevron" size=${14} class="chev" part="activity-chevron" />
            <span class="activity-summary">
                ${duplicate ? "Pending command" : activitySummary(all, thinking, slots, approvals)}
            </span>
            ${failed > 0 && html`<span class="activity-failed">${failed} failed</span>`}
            ${
                lessons.length > 0 &&
                lessonBadge &&
                html`<${FoldedLessons}
                    lessonIds=${lessons}
                    conversationId=${conversationId}
                    badge=${true}
                />`
            }
            <${GroupTime} id=${id} start=${start} end=${end} live=${live} />
        </button>
        ${
            lessons.length > 0 &&
            !lessonBadge &&
            html`<${FoldedLessons} lessonIds=${lessons} conversationId=${conversationId} />`
        }
        ${
            open &&
            lone &&
            html`<div class=${`activity-thought ${unrolling(unrolled)}`}>
                <div class="thought-body">${lone.block.text}</div>
            </div>`
        }
        ${
            open &&
            !lone &&
            html`<div
                class=${`timeline ${unrolling(unrolled)}`}
                data-part="timeline"
            >
                ${
                    hidden > 0 &&
                    html`<button
                        class="link timeline-earlier"
                        data-part="timeline-earlier"
                        onClick=${() => {
                            keep(wholeGroups, id, true);
                            redraw((n) => n + 1);
                        }}
                    >
                        Show ${hidden} earlier ${hidden === 1 ? "step" : "steps"}
                    </button>`
                }
                ${item.steps.map(({ block, entry, streaming, canRun }, index) => {
                    const arriving =
                        settledFor === conversationId && index >= item.steps.length - added;

                    // A call is named by its id, the same streamed and stored; a thought by the call before it. Not by
                    // place: earlier steps join the front when earlier messages show.
                    if (block.type === "thinking") {
                        const key = `t:${lastCall}:${thoughts++}`;

                        return (
                            index >= hidden &&
                            html`<${Memo} key=${key} deps=${[block, streaming, words]}>
                                <${ThoughtStep}
                                    block=${block}
                                    streaming=${streaming}
                                    words=${words}
                                    arriving=${arriving}
                                />
                            <//>`
                        );
                    }

                    const slot = slots.get(block.id);
                    const approval = waitingCall(slot, approvals);
                    let key = `c:${block.id || `#${index}`}`;

                    // A provider can use an id twice, or none.
                    if (keys.has(key)) {
                        key = `${key}#${index}`;
                    }

                    keys.add(key);
                    lastCall = key;
                    thoughts = 0;

                    if (index < hidden) {
                        return null;
                    }

                    return html`<${Memo}
                        key=${key}
                        deps=${[
                            block,
                            entry,
                            canRun,
                            busy,
                            conversationId,
                            ...callDeps(block, results, slots, approvals),
                        ]}
                    >
                        <${ToolStep}
                            arriving=${arriving}
                            call=${block}
                            result=${results.get(block.id)}
                            slot=${slot}
                            approval=${approval}
                            entryId=${entry?.id}
                            streaming=${entry === undefined}
                            canRun=${canRun}
                            busy=${busy}
                            conversationId=${conversationId}
                        />
                    <//>`;
                })}
            </div>`
        }
    </div>`;
}

/**
 * A page Pi showed in its reply (`artifact` with `inline: true`): its card once the call has published, between the words around
 * it. Until then, and if the call failed, was denied, or stopped, its step as the timeline draws it, so the reason shows.
 * A `ui` call shows its surface as a card (`SurfaceCard`, which follows the store itself) and, with none, its step.
 */
export function InlineRow({ item, results, slots, approvals, busy, conversationId }) {
    const { block, entry, canRun } = item.step;
    const result = results.get(block.id);
    const details = result?.details;
    const slot = slots.get(block.id);
    const approval = waitingCall(slot, approvals);
    const published =
        result !== undefined &&
        !result.isError &&
        details?.inline === true &&
        typeof details.id === "string" &&
        Number.isInteger(details.version);

    const step = html`<div class="activity open">
        <div class="timeline">
            <${ToolStep}
                arriving=${settledFor === conversationId}
                call=${block}
                result=${result}
                slot=${slot}
                approval=${approval}
                entryId=${entry?.id}
                streaming=${entry === undefined}
                canRun=${canRun}
                busy=${busy}
                conversationId=${conversationId}
            />
        </div>
    </div>`;

    return html`<div class="inline-row">
        ${item.anchors.map(
            (entryId) => html`<span class="entry-anchor" id=${`entry-${entryId}`}></span>`,
        )}
        ${
            published
                ? html`<${InlineArtifact}
                      conversationId=${conversationId}
                      id=${details.id}
                      title=${details.title ?? details.id}
                      version=${details.version}
                  />`
                : block.name === "ui" && !result?.isError
                  ? html`<${SurfaceCard}
                        conversationId=${conversationId}
                        callId=${block.id}
                        details=${details}
                        fallback=${step}
                    />`
                  : step
        }
    </div>`;
}

/** Whether a step is still at work: a thought being written, or a call that has not finished. */
export function stepLive(step, results, slots, approvals, busy) {
    if (step.block.type === "thinking") {
        return step.streaming;
    }

    const slot = slots.get(step.block.id);
    const approval = waitingCall(slot, approvals);
    const status = callStatus({
        result: results.get(step.block.id),
        slot,
        approval,
        decision: store.state.view.decisions?.[step.block.id],
        streaming: step.entry === undefined,
        canRun: step.canRun,
        busy,
    });

    return status === "running" || status === "approval";
}

function waitingCall(slot, approvals) {
    return slot?.taskId === undefined
        ? undefined
        : approvals.find((each) => each.taskId === slot.taskId);
}

/** Only the exact command on a single approval card, with no other arguments or evidence. */
function repeatsCommand(block, results, slots, approvals) {
    if (approvals.length !== 1 || block.name !== "bash" || !block.id) {
        return false;
    }

    const slot = slots.get(block.id);
    const [ask] = approvals;

    return (
        slot?.status === "pending" &&
        !slot.output &&
        !slot.details &&
        !results.has(block.id) &&
        !store.state.view.decisions?.[block.id] &&
        waitingCall(slot, approvals) === ask &&
        ask.callId === block.id &&
        ask.tool === "bash" &&
        !ask.form &&
        Boolean(ask.reason && ask.subject) &&
        !block.clipped &&
        block.args?.command === ask.subject &&
        Object.keys(block.args).length === 1 &&
        describeCall(block).subject === ask.subject
    );
}

/** A call still waiting for approval must not count as work done, even when the group is folded. */
function activitySummary(steps, thinking, slots, approvals) {
    if (!approvals.length) {
        return summarize(steps, thinking);
    }

    const pending = [];
    const rest = steps.filter(({ block }) => {
        const ask = block.type === "toolCall" && waitingCall(slots.get(block.id), approvals);

        if (ask) {
            pending.push(ask);
        }

        return !ask;
    });
    const summary = summarize(rest, thinking);

    return pending.length ? [pendingLabel(pending), summary].filter(Boolean).join(" · ") : summary;
}

/** What a tool call's line shows besides the call: its result, its live slot, who decided on it, what it made. */
export function callDeps(block, results, slots, approvals) {
    const { view } = store.state;
    const slot = slots.get(block.id);
    const decision = decisionOf(view.decisions, block, results.get(block.id));
    const deps = [
        results.get(block.id),
        slot === undefined ? "" : JSON.stringify(slot),
        decision === undefined ? "" : JSON.stringify(decision),
        // How extensions describe their tools' calls (`pocket.toolCall`).
        describersRevision(),
    ];

    if (slot?.taskId !== undefined) {
        deps.push(waitingCall(slot, approvals)?.id);

        if (block.name === "bash") {
            deps.push(repeatsCommand(block, results, slots, approvals));
        }
    }

    if (isArtifactCall(block.name)) {
        deps.push((view.artifacts ?? []).map((each) => `${each.id}:${each.type}`).join());
    }

    if (block.name === "subagent") {
        deps.push(agentsKey(view));
    }

    // The link to an Antigravity run's viewer shows once the antigravity module has loaded.
    if (block.name === "antigravity") {
        deps.push(agyViewer());
    }

    // With `LESSON_CARDS.newestOnly`, a later call that names the same lesson takes its card away.
    if (block.name === "memory") {
        deps.push(
            LESSON_CARDS.newestOnly,
            LESSON_CARDS.newestOnly && newestLessonCallOf(results.get(block.id)?.details?.lesson),
        );
    }

    // Whether the browser is there to watch (`browserAvailable`), and open already.
    if (block.name === "browser") {
        deps.push(store.state.browserOpen, store.state.server);
    }

    return deps;
}
