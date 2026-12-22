// Multi-selection, long-press, context menu, and bulk action handlers for the session list.
import { useEffect, useMemo } from "preact/hooks";
import { useBack } from "../core/back.js";
import {
    canSteer,
    navigate,
    isUnread,
    store,
    workspaceOrder,
    openId as markedOpen,
} from "../core/store.js";
import { finishedUnseen } from "../core/seen.js";
import { isPinned, togglePin } from "../core/theme.js";
import { markRead, setArchived } from "./session-groups.js";
import { getPressedIn, PRESS_MS, PRESS_SHOWS_MS, PRESS_SLOP, setPressedIn } from "./session-row.js";

/** Manages session selection, keyboard range picking, long-press actions, and bulk toolbar actions. */
export function useSessionSelection({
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
}) {
    const chosen = useMemo(() => {
        if (selected.size === 0) {
            return [];
        }

        // A row a fold hides is not chosen: an action runs only on rows the person can see were picked.
        const rows = new Set(
            groups.flatMap((group) => views.get(group).rows.map(({ session }) => session.id)),
        );

        return shown
            .filter((session) => selected.has(session.id) && rows.has(session.id))
            .map((session) => session.id);
    }, [shown, groups, selected, views]);
    // Taps select while the bar shows: not for rows selected and then hidden (archived, searched away, or folded).
    const tapping = tapSelects && chosen.length > 0;
    const order = workspaceOrder();
    const numbers = useMemo(
        () => new Map(order.map((session, index) => [session.id, index])),
        [order],
    );

    /** The rows from `from` to `to` as they show, or just `to` when either is out of view. */
    const span = (from, to) => {
        const ids = visible.current;
        const a = ids.indexOf(from);
        const b = ids.indexOf(to);

        return a === -1 || b === -1 ? [to] : ids.slice(Math.min(a, b), Math.max(a, b) + 1);
    };

    /**
     * A plain click opens the session. Shift+click selects from the last row picked (or the open one) to this row;
     * Ctrl/⌘+Enter on a focused row selects it or lets it go.
     */
    const pick = (event, id) => {
        // A Ctrl/⌘ press already selected, or a touch moved too far to count as a tap.
        if (held.current === id && event.detail > 0) {
            held.current = null;

            return;
        }

        if (event.shiftKey) {
            // From the last row picked, or else the open session, if it shows; or else from this row on.
            if (!visible.current.includes(anchor.current)) {
                const open = markedOpen();

                anchor.current = visible.current.includes(open) ? open : id;
            }

            setSelected(new Set([...picked.current, ...span(anchor.current, id)]));

            return;
        }

        if (event.ctrlKey || event.metaKey || tapping) {
            const next = new Set(picked.current);

            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }

            anchor.current = id;
            setSelected(next);

            return;
        }

        clearSelection();

        if (explorer) {
            explorer.focus = id;
            explorer.scroll = list.current.scrollTop;
        }

        navigate(id);
    };

    /** A family's lead in Priority opens its session. */
    const openLead = (id) => {
        clearSelection();
        navigate(id);
    };

    /**
     * A finger (or a pen) held on a row opens its actions in a sheet, as a right-click does with a mouse. The row shows the press while it is held; moving (a scroll, a drag) lets it go. The click the lift
     * may then make, on the row or on the scrim that rose under it, does nothing. While the finger is held nothing on
     * the page can be selected: the sheet rises under the finger, and Android's own long press would otherwise select
     * the word there and raise its Copy bar over the sheet.
     */
    const press = (event, id, setPressing) => {
        const session = sessions.find((each) => each.id === id);

        // Nothing to offer: an archived session, for someone who cannot bring it back.
        if (!session || (session.archived && !canSteer())) {
            return;
        }

        const { pointerId, clientX: x, clientY: y, currentTarget } = event;
        let fired = false;
        let after = 0;
        const root = document.documentElement;
        const shows = setTimeout(() => setPressing(true), PRESS_SHOWS_MS);

        const open = setTimeout(() => {
            // A filter, route change or another person can remove the row under the finger.
            if (
                !currentTarget.isConnected ||
                !store.state.sessions.some((each) => each.id === id)
            ) {
                return stop();
            }

            fired = true;
            setPressing(false);
            setPressedIn(startSelect);
            // Over the drawer, which stays: Select goes on there.
            store.set({ sheet: { type: "session", id } });
        }, PRESS_MS);

        const move = (each) => {
            if (
                each.pointerId === pointerId &&
                !fired &&
                Math.hypot(each.clientX - x, each.clientY - y) >= PRESS_SLOP
            ) {
                cancel();
            }
        };

        const lift = (each) => {
            if (each.pointerId !== pointerId) {
                return;
            }

            if (!fired) {
                return stop();
            }

            // The lift's click comes at once, if at all; the next press is someone else's tap.
            removeEventListener("pointerup", lift, true);
            removeEventListener("pointercancel", lift, true);
            after = setTimeout(stop, 400);
        };

        // A finger's mouse events only: its mousedown can close the scrim before the click, and Enter on a sheet's
        // item is a click too. Keep the guard through mousedown so the click cannot act on an item under the lift.
        const eat = (each) => {
            if (fired && each.detail > 0) {
                each.preventDefault();
                each.stopPropagation();

                if (each.type === "click") {
                    stop();
                }
            }
        };

        // Android's own long press: no menu, and no text selection. The row's own text cannot be selected already,
        // but the sheet this press opens, rising under the finger, could be: Android would select the word under it
        // and raise its Copy bar over the sheet. So, while the finger is held, the page selects nothing.
        const quiet = (each) => each.preventDefault();
        const hold = (each) => each.preventDefault();

        const cancel = () => {
            // Some pens and touchscreens still send a click after a short drag.
            held.current = id;
            stop();
        };

        const stop = () => {
            unpress.current = null;
            clearTimeout(shows);
            clearTimeout(open);
            clearTimeout(after);
            setPressing(false);
            root.classList.remove("holding");
            removeEventListener("pointermove", move, true);
            removeEventListener("pointerup", lift, true);
            removeEventListener("pointercancel", lift, true);
            removeEventListener("pointerdown", cancel, true);
            removeEventListener("blur", cancel);
            removeEventListener("mousedown", eat, true);
            removeEventListener("click", eat, true);
            removeEventListener("contextmenu", quiet, true);
            removeEventListener("selectstart", hold, true);
        };

        unpress.current?.();
        unpress.current = stop;
        root.classList.add("holding");
        addEventListener("pointerdown", cancel, true);
        addEventListener("blur", cancel);
        addEventListener("pointermove", move, true);
        addEventListener("pointerup", lift, true);
        addEventListener("pointercancel", lift, true);
        addEventListener("mousedown", eat, true);
        addEventListener("click", eat, true);
        addEventListener("contextmenu", quiet, true);
        addEventListener("selectstart", hold, true);
    };

    // Ctrl+click (a Mac's right-click) still selects; Shift+right-click keeps the browser's own menu, though Shift+F10
    // (the Menu key, with no button down) opens ours, under the row. A long press already did its own.
    const menu = (event, id) => {
        // No button down (Chromium says -1), or Shift+F10 where a browser says 0: a key, not a pointer.
        const keyboard = event.button === -1 || (event.button === 0 && event.shiftKey);

        if ((event.shiftKey && !keyboard) || event.defaultPrevented) {
            return;
        }

        event.preventDefault();
        const session = sessions.find((each) => each.id === id);

        if (event.ctrlKey || !session || (session.archived && !canSteer())) {
            return;
        }

        const box = event.currentTarget.getBoundingClientRect();

        setPressedIn(startSelect);
        store.set({
            sheet: {
                type: "session",
                id,
                at: keyboard
                    ? { x: Math.round(box.left + 24), y: Math.round(box.bottom) }
                    : { x: event.clientX, y: event.clientY },
            },
        });
    };

    /**
     * Ctrl/⌘+press on a row selects it (or, if it was selected, unselects it); dragging on does the same to every row
     * between it and the pointer. Once the pointer moves, the list scrolls along near its top or bottom edge. A finger
     * held on a row opens its actions instead.
     */
    const select = (event, id, setPressing) => {
        if (event.button !== 0 || !event.isPrimary) {
            return;
        }

        held.current = null;

        if (event.pointerType !== "mouse") {
            press(event, id, setPressing);

            return;
        }

        if (event.shiftKey) {
            // No text selection: the click extends the session selection instead.
            event.preventDefault();

            return;
        }

        if (!event.ctrlKey && !event.metaKey) {
            return;
        }

        event.preventDefault();
        held.current = id;
        const box = list.current;
        const root = document.documentElement;
        const before = picked.current;
        const adding = !before.has(id);

        anchor.current = id;
        let reached = null;

        const reach = (to) => {
            if (to === reached) {
                return;
            }

            reached = to;
            const next = new Set(before);

            for (const each of span(id, to)) {
                if (adding) {
                    next.add(each);
                } else {
                    next.delete(each);
                }
            }

            setSelected(next);
        };

        reach(id);
        const start = event.clientY;
        let y = start;

        // The row at the pointer's height, held inside the list so a drag past its sides or ends still counts.
        const under = () => {
            const rect = box.getBoundingClientRect();
            const row = document
                .elementFromPoint(
                    rect.left + box.clientWidth / 2,
                    Math.min(rect.bottom - 2, Math.max(rect.top + 2, y)),
                )
                ?.closest?.(".session-row[data-id]");

            if (!row || !box.contains(row)) {
                return;
            }

            const found = visible.current.find((each) => String(each) === row.dataset.id);

            if (found !== undefined) {
                reach(found);
            }
        };

        // No frame until the pointer moves: a press near an edge is not a drag.
        let frame = 0;

        const scroll = () => {
            const rect = box.getBoundingClientRect();
            const edge = 36;
            const past =
                y < rect.top + edge
                    ? y - rect.top - edge
                    : y > rect.bottom - edge
                      ? y - rect.bottom + edge
                      : 0;

            if (past !== 0) {
                box.scrollTop += Math.max(-24, Math.min(24, past / 2));
                under();
            }

            frame = requestAnimationFrame(scroll);
        };

        const move = (each) => {
            // The button came up where this page did not hear it, say in another window.
            if ((each.buttons & 1) === 0) {
                return stop();
            }

            y = each.clientY;

            if (frame === 0 && Math.abs(y - start) > 4) {
                frame = requestAnimationFrame(scroll);
            }

            under();
        };

        // No text selection meanwhile, on the rows or past them.
        const noText = (each) => each.preventDefault();

        const stop = () => {
            cancelAnimationFrame(frame);
            root.classList.remove("selecting");
            removeEventListener("pointermove", move);
            removeEventListener("pointerup", stop);
            removeEventListener("pointercancel", stop);
            removeEventListener("blur", stop);
            removeEventListener("selectstart", noText, true);
        };

        root.classList.add("selecting");
        getSelection()?.removeAllRanges();
        addEventListener("pointermove", move);
        addEventListener("pointerup", stop);
        addEventListener("pointercancel", stop);
        addEventListener("blur", stop);
        addEventListener("selectstart", noText, true);
    };

    const restoring =
        chosen.length > 0 && chosen.every((id) => tree.nodes.get(id)?.session.archived);
    const canPinChosen = chosen.every((id) => !tree.nodes.get(id)?.session.archived);

    const archiveChosen = () => {
        clearSelection();
        setArchived(chosen, !restoring);
    };

    const allPinned = chosen.length > 0 && chosen.every((id) => pinned.includes(id));

    const pinChosen = () => {
        for (const id of chosen) {
            if (isPinned(id) === allPinned) {
                togglePin(id);
            }
        }

        clearSelection();
    };

    const unreadChosen = chosen
        .map((id) => tree.nodes.get(id)?.session)
        .filter(
            (session) =>
                session && !session.archived && (isUnread(session.id) || finishedUnseen(session)),
        );

    const markReadChosen = () => {
        clearSelection();
        markRead(unreadChosen);
    };

    // Esc lets go of the selection, unless something else takes it: a sheet, the launcher, a text field, or a menu.
    const selecting = selected.size > 0;

    // On a touch screen, so does back.
    useBack(tapping, clearSelection);

    useEffect(() => {
        if (!selecting) {
            return;
        }

        const onKey = (event) => {
            if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                store.state.sheet ||
                store.state.launcher
            ) {
                return;
            }

            // Taken: this Esc lets go of the selection, and closes nothing else.
            event.preventDefault();
            clearSelection();
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [selecting]);

    return {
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
    };
}
