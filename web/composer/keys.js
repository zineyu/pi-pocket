// History recall, Ctrl+R search, and keyboard navigation handlers for the composer.
import { boxKey, keyBox } from "../core/box-keys.js";
import { sentHistory } from "../core/history.js";
import { drafts } from "../core/store.js";
import { onTheWay, savePieces } from "../core/drafts.js";
import { coarse } from "./helpers.js";

/** Creates history recall/search and keydown handlers for the composer. */
export function useComposerKeys({
    conversationId,
    historyScope,
    text,
    setText,
    pick,
    setPick,
    setHideCommands,
    setCaret,
    setHiddenMention,
    pieces,
    setPieces,
    piecesNow,
    setMarked,
    browsing,
    setBrowsing,
    searching,
    setSearching,
    box,
    list,
    keepPieces,
    edit,
    recalled,
    chosenRecall,
    suggestions,
    chosen,
    parsed,
    mention,
    matches,
    chosenFile,
    chooseFile,
    choose,
    send,
}) {
    /** Put a message sent before into the box, to send again or change. */
    const recall = (value, at = value.length) => {
        edit(value, at);
        requestAnimationFrame(() => box.current?.setSelectionRange(at, at));
    };

    const openSearch = () => {
        if (onTheWay.has(conversationId)) {
            return;
        }

        const kept = browsing ?? { draft: text, pieces: piecesNow.current };

        setBrowsing(null);
        setSearching({
            query: "",
            draft: kept.draft,
            pieces: kept.pieces,
            replaced: browsing ? text : null,
        });
        setPick(0);
        requestAnimationFrame(() => box.current?.setSelectionRange(0, 0));
    };

    const closeSearch = () => {
        const kept = searching;

        setSearching(null);

        if (!kept) {
            return;
        }

        const at = kept.draft.length;

        setCaret(at);

        // If Ctrl+R opened while ↑-browsing, restore the original draft to the box, and to storage
        // only when no other tab changed the saved draft since.
        if (kept.replaced !== null) {
            setText(kept.draft);
            piecesNow.current = kept.pieces;
            setPieces(kept.pieces);

            if (drafts.get(conversationId) === kept.replaced) {
                drafts.set(conversationId, kept.draft);
                savePieces(conversationId, kept.pieces);
            }
        }

        requestAnimationFrame(() => box.current?.setSelectionRange(at, at));
    };

    const useRecall = (value) => {
        const kept = searching;
        const index = sentHistory(historyScope).lastIndexOf(value);

        setSearching(null);
        keepPieces([], conversationId, "");
        recall(value);

        if (kept) {
            setBrowsing({ index, draft: kept.draft, pieces: kept.pieces });
        }
    };

    /**
     * ↑ in an empty box, or a deliberate (non-repeat) press at caret 0, goes back through what was sent; once going
     * back, ↑ on the first line goes further and ↓ on the last line comes forward, then to the draft. Holding ↑ to
     * walk up a multi-line draft stops at caret 0 without wiping the draft.
     */
    const browseHistory = (event) => {
        const element = event.currentTarget;

        if (element.selectionStart !== element.selectionEnd) {
            return false;
        }

        const list = sentHistory(historyScope);

        if (event.key === "ArrowUp") {
            const starts =
                text === "" ||
                (element.selectionStart === 0 && !event.repeat) ||
                (browsing !== null && !text.slice(0, element.selectionStart).includes("\n"));

            if (!starts) {
                return false;
            }

            const index = (browsing?.index ?? list.length) - 1;

            if (index < 0) {
                return false;
            }

            // The draft keeps its quotes, pieces again when ↓ brings it back.
            setBrowsing({
                index,
                draft: browsing?.draft ?? text,
                pieces: browsing?.pieces ?? piecesNow.current,
            });
            recall(list[index]);

            return true;
        }

        if (browsing === null || text.slice(element.selectionEnd).includes("\n")) {
            return false;
        }

        const index = browsing.index + 1;

        if (index < list.length) {
            setBrowsing({ ...browsing, index });
            recall(list[index]);
        } else {
            setBrowsing(null);
            recall(browsing.draft);
            keepPieces(browsing.pieces);
        }

        return true;
    };

    const onKey = (event) => {
        // Some IMEs clear isComposing before the Enter that accepts the candidate.
        if (event.isComposing || event.keyCode === 229) {
            return;
        }

        // A quote marked by a first Backspace waits only for the second.
        if (event.key !== "Backspace" && !/^(Shift|Control|Alt|Meta)$/.test(event.key)) {
            setMarked(null);
        }

        // A module's key (`pocket.composerKey`) comes first: it may take any key, the box's own too.
        const keyed = keyBox(event.currentTarget, "session", (value, start, end) => {
            if (searching) {
                setSearching((current) => current && { ...current, query: value });
                setPick(0);
            } else {
                edit(value, start);
            }

            requestAnimationFrame(() => box.current?.setSelectionRange(start, end));
        });

        if (boxKey(event, keyed)) {
            event.preventDefault();

            return;
        }

        if (
            event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "r"
        ) {
            event.preventDefault();
            setPick(0);

            if (searching) {
                closeSearch();
            } else {
                openSearch();
            }

            return;
        }

        // While searching, these keys are the search's: with nothing found, Enter must not send the search words.
        if (searching) {
            const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

            if (move !== undefined) {
                event.preventDefault();

                if (recalled.length > 0) {
                    setPick(
                        (Math.min(pick, recalled.length - 1) + move + recalled.length) %
                            recalled.length,
                    );
                }

                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();
                closeSearch();

                return;
            }

            if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
                event.preventDefault();

                if (chosenRecall !== undefined) {
                    useRecall(chosenRecall);
                }

                return;
            }
        }

        if (matches.length > 0) {
            const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

            if (move !== undefined) {
                event.preventDefault();
                setPick(
                    (Math.min(pick, matches.length - 1) + move + matches.length) % matches.length,
                );

                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();
                setHiddenMention(mention.start);

                return;
            }

            // Tab completes; Enter completes too, unless the file's path is typed out already, which sends.
            const typedOut = !chosenFile.dir && mention.query === chosenFile.path;

            if (
                event.key === "Tab" ||
                (event.key === "Enter" && !event.shiftKey && !coarse && !typedOut)
            ) {
                event.preventDefault();
                chooseFile(chosenFile);

                return;
            }
        }

        if (suggestions.length > 0) {
            const move = { ArrowDown: 1, ArrowUp: -1 }[event.key];

            if (move !== undefined) {
                event.preventDefault();
                setPick(
                    (Math.min(pick, suggestions.length - 1) + move + suggestions.length) %
                        suggestions.length,
                );

                return;
            }

            if (event.key === "Escape") {
                event.preventDefault();
                setHideCommands(true);

                return;
            }

            // Tab always completes into the box without executing; Enter executes unless still completing.
            if (event.key === "Tab") {
                event.preventDefault();
                choose(chosen, { completeOnly: true });

                return;
            }

            const typedOut = parsed && text.trim() === `/${chosen.name}`;

            if (event.key === "Enter" && !event.shiftKey && !coarse && !typedOut) {
                event.preventDefault();
                choose(chosen);

                return;
            }
        }

        if (
            (event.key === "ArrowUp" || event.key === "ArrowDown") &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey
        ) {
            if (browseHistory(event)) {
                event.preventDefault();
            }

            return;
        }

        const chord = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;

        if (event.key === "Enter" && (chord || (!event.shiftKey && !coarse))) {
            event.preventDefault();
            send(chord);
        }
    };

    return { recall, openSearch, closeSearch, useRecall, browseHistory, onKey };
}
