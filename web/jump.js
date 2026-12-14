// Jumping the transcript to a message: from a reply's actions, a citation, a pin, or a reply's link.
import {
    closeSheet,
    isLoaded,
    isRow,
    loadEarlier,
    loadedFrom,
    notify,
    revealEntry,
    store,
} from "./store.js";

/** The newest jump: an earlier one still loading gives way to it. */
let jumps = 0;

/**
 * Close the sheet and scroll the transcript to a message, briefly highlighted. The docked People panel stays. Resolves
 * true once it shows, false when it cannot: not in the session's transcript, the session changed, or a newer jump came.
 * `quiet` leaves the "earlier history" notice to the caller (`pocket.reveal`).
 */
export function jumpToEntry(entryId, { quiet = false } = {}) {
    closeSheet();
    const jump = ++jumps;
    const { view, conversationId } = store.state;
    const current = () => jump === jumps && store.state.conversationId === conversationId;

    // In the session but not loaded yet (a view brings only the newest): load back to it first.
    if (view.order.includes(entryId) && !isLoaded(view, entryId)) {
        return loadEarlier({ from: entryId }).then(
            () => current() && isLoaded(store.state.view, entryId) && show(entryId, jump, quiet),
            (error) => {
                notify("error", error.message ?? String(error));

                return false;
            },
        );
    }

    return show(entryId, jump, quiet);
}

function missingWhy(entryId) {
    const { view } = store.state;
    const first = view.entries.get(view.order[0]);

    return view.order.includes(entryId) || first?.kind === "compaction" || first?.kind === "reset"
        ? "That message is in earlier history: use “Show earlier messages” at the top."
        : "That message is no longer in this conversation.";
}

/** The scroll and flash of a jump, once the entry is loaded. */
function show(entryId, jump, quiet) {
    // A message above the rows the transcript shows: show from it down. The render runs before the next frame.
    revealEntry(entryId);
    // An answer of only tool calls is a mark in a group of Pi's calls: the group opens (transcript.js).
    document.dispatchEvent(new CustomEvent("pocket:reveal", { detail: entryId }));

    return new Promise((resolve) =>
        requestAnimationFrame(() => {
            const found = document.getElementById(`entry-${entryId}`);

            if (jump !== jumps) {
                return resolve(false);
            }

            if (!found) {
                if (!quiet) {
                    notify("info", missingWhy(entryId));
                }

                return resolve(false);
            }

            // The mark has no size: its group's line is what shows.
            const element = found.classList.contains("entry-anchor")
                ? (found.closest(".activity")?.querySelector(".activity-head") ?? found)
                : found;

            // A long one from its top, where it starts: centered, its middle would show, and what was found may be above.
            const tall = element.getBoundingClientRect().height > innerHeight / 2;
            const still = document.documentElement.dataset.motion === "reduced";

            element.scrollIntoView({
                block: tall ? "start" : "center",
                behavior: still ? "auto" : "smooth",
            });
            element.classList.remove("flash");
            void element.offsetWidth;
            element.classList.add("flash");
            resolve(true);
        }),
    );
}

/** How many entries a page of earlier history holds (`app.history`), and how many contiguous pages a jump tries before seeking directly. */
const HISTORY_PAGE = 400;

/**
 * Resolve a target entry id inside an ordered list of entries to a renderable transcript row id.
 * Tool results render inside their calling assistant entry, so they resolve to `{ rowId, callId, found: true }`.
 */
function resolveTarget(entries, entryId) {
    const entry = entries.find((each) => each && each.id === entryId);

    if (!entry) {
        return { found: false };
    }

    if (entry.kind === "toolResult" && entry.callId) {
        const owner = entries.find(
            (each) =>
                each &&
                each.kind === "assistant" &&
                Array.isArray(each.blocks) &&
                each.blocks.some((block) => block.type === "toolCall" && block.id === entry.callId),
        );

        if (owner) {
            return { rowId: owner.id, callId: entry.callId, found: true };
        }

        return { found: false, needsOwner: true, callId: entry.callId };
    }

    if (isRow(entry)) {
        return { rowId: entry.id, found: true };
    }

    return { found: false };
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

const activeEntriesOf = (view) => view.order.map((id) => view.entries.get(id)).filter(Boolean);

const firstRowOf = (view) => activeEntriesOf(view).find((each) => isRow(each));

/**
 * Jump to any authorized historical or active entry in the current session, including `toolResult` entries,
 * with `GET /api/c/:id/history?around=<entryId>` for entries before the loaded transcript.
 */
export async function jumpToHistoricalEntry(entryId) {
    if (!Number.isInteger(entryId) || entryId <= 0) {
        return false;
    }

    closeSheet();
    const jump = ++jumps;
    const { conversationId } = store.state;
    const current = () => jump === jumps && store.state.conversationId === conversationId;

    const finish = async (rowId, callId) => {
        if (!current()) {
            return false;
        }

        if (callId !== undefined) {
            // Wait one frame after mounting new history/items so Preact's post-paint `useEffect`
            // listeners (`pocket:reveal-call`) are registered before dispatching.
            await nextFrame();

            if (!current()) {
                return false;
            }

            document.dispatchEvent(
                new CustomEvent("pocket:reveal-call", { detail: { entryId: rowId, callId } }),
            );
        }

        const pending = jumpToEntry(rowId);
        const afterJump = jumps;
        const ok = await pending;

        if (
            ok &&
            callId !== undefined &&
            jumps === afterJump &&
            store.state.conversationId === conversationId
        ) {
            const findOpenStep = () =>
                [...document.querySelectorAll(".step.open[data-call-id]")].find(
                    (node) => node.dataset.callId === callId,
                );
            let step = findOpenStep();

            if (!step) {
                document.dispatchEvent(
                    new CustomEvent("pocket:reveal-call", { detail: { entryId: rowId, callId } }),
                );
                await nextFrame();
                await nextFrame();

                if (jumps !== afterJump || store.state.conversationId !== conversationId) {
                    return ok;
                }

                step =
                    findOpenStep() ??
                    [...document.querySelectorAll(".step[data-call-id]")].find(
                        (node) => node.dataset.callId === callId,
                    );
            }

            if (step) {
                const tall = step.getBoundingClientRect().height > innerHeight / 2;
                const still = document.documentElement.dataset.motion === "reduced";

                step.scrollIntoView({
                    block: tall ? "start" : "center",
                    behavior: still ? "auto" : "smooth",
                });
                step.classList.remove("flash");
                void step.offsetWidth;
                step.classList.add("flash");
            }
        }

        return ok;
    };

    try {
        // 1. Active context (`view.order` / `view.entries`).
        const { view } = store.state;

        if (view.order.includes(entryId)) {
            if (!isLoaded(view, entryId)) {
                await loadEarlier({ from: entryId });

                if (!current()) {
                    return false;
                }
            }

            let active = activeEntriesOf(store.state.view);
            let target = resolveTarget(active, entryId);

            if (target.needsOwner && loadedFrom(store.state.view) > 0) {
                await loadEarlier();

                if (!current()) {
                    return false;
                }

                active = activeEntriesOf(store.state.view);
                target = resolveTarget(active, entryId);
            }

            if (target.found) {
                return finish(target.rowId, target.callId);
            }
        }

        // 2. Already-loaded earlier history (`store.state.history`).
        const existingHistory = Array.isArray(store.state.history) ? store.state.history : [];

        if (existingHistory.length > 0) {
            const combined = [...existingHistory, ...activeEntriesOf(store.state.view)];
            const target = resolveTarget(combined, entryId);

            if (target.found) {
                if (loadedFrom(store.state.view) > 0) {
                    await loadEarlier();

                    if (!current()) {
                        return false;
                    }
                }

                const firstRow = firstRowOf(store.state.view);

                if (firstRow && store.state.transcriptFrom !== firstRow.id) {
                    store.set({ transcriptFrom: firstRow.id });
                    await nextFrame();
                }

                return finish(target.rowId, target.callId);
            }
        }

        // 3. A window around the entry. Within HISTORY_PAGE entries of the active context, it reaches that
        // context, so the transcript stays continuous; further back it is detached.
        const firstActiveId = store.state.view.order[0];

        // History mounts only above a fully loaded active context.
        if (firstActiveId !== undefined && loadedFrom(store.state.view) > 0) {
            await loadEarlier({ from: firstActiveId });

            if (!current()) {
                return false;
            }

            const target = resolveTarget(activeEntriesOf(store.state.view), entryId);

            if (target.found) {
                return finish(target.rowId, target.callId);
            }
        }

        const joined =
            firstActiveId !== undefined &&
            entryId < firstActiveId &&
            firstActiveId - entryId <= HISTORY_PAGE;
        let windowEntries = await actions.historyAround(
            entryId,
            joined ? firstActiveId : undefined,
        );

        if (!current()) {
            return false;
        }

        if (Array.isArray(windowEntries) && windowEntries.length > 0) {
            const active = activeEntriesOf(store.state.view);
            let target = resolveTarget([...windowEntries, ...active], entryId);

            // A tool result's assistant can lie just before the window: fetch one older page.
            if (target.needsOwner && windowEntries[0].id > 1) {
                const older = await actions.history(windowEntries[0].id);

                if (!current()) {
                    return false;
                }

                if (Array.isArray(older) && older.length > 0) {
                    windowEntries = [...older, ...windowEntries];
                    target = resolveTarget([...windowEntries, ...active], entryId);
                }
            }

            if (target.found) {
                const firstId = Math.min(target.rowId, entryId);
                const lastId = Math.max(target.rowId, entryId);
                const start = Math.max(
                    0,
                    windowEntries.findIndex((each) => each.id === firstId) - 15,
                );
                const lastIndex = windowEntries.findIndex((each) => each.id === lastId);
                const end = joined || lastIndex === -1 ? windowEntries.length : lastIndex + 25;
                const history = windowEntries.slice(start, end);
                const firstRow = firstRowOf(store.state.view);

                store.set({
                    history,
                    historyMeta: {
                        detached: !joined,
                        aroundEntryId: entryId,
                        hasOlder: (history[0]?.id ?? 0) > 1,
                    },
                    ...(firstRow ? { transcriptFrom: firstRow.id } : {}),
                });
                await nextFrame();

                return finish(target.rowId, target.callId);
            }
        }

        if (!current()) {
            return false;
        }

        notify("info", "That historical entry is not available in this session.");

        return false;
    } catch {
        if (!current()) {
            return false;
        }

        notify("info", "That historical entry is not available in this session.");

        return false;
    }
}
