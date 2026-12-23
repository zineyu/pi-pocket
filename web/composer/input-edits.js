// File upload, paste folding, and quote-safe editing handlers for the composer.
import {
    changedRange,
    isPiece,
    lineUnder,
    piecesIn,
    quoteStep,
    withoutQuote,
} from "../lib/quote-text.js";
import { actions, notify, uid } from "../core/store.js";
import {
    onTheWay,
    PASTE_CHARS,
    PASTE_LINES,
    pasteLabel,
    pasteTokens,
    savePastes,
} from "../core/drafts.js";
import { APPLE } from "../core/ui.js";
import { coarse, onQuoteLine, placeMention } from "./helpers.js";

/** Creates upload, retry, paste, quote-removal, and beforeinput handlers for the composer. */
export function useComposerInput({
    conversationId,
    box,
    text,
    piecesNow,
    removed,
    rewriting,
    pastes,
    setPastes,
    setFiles,
    quoted,
    marked,
    setMarked,
    sending,
    searching,
    setSearching,
    setBrowsing,
    setPick,
    edit,
    keepPieces,
    setCaret,
}) {
    const upload = (key, file) => {
        actions.upload(file).then(
            (attachment) =>
                setFiles((current) =>
                    current.map((each) =>
                        each.key === key
                            ? {
                                  ...each,
                                  state: "done",
                                  attachment,
                                  file: undefined,
                                  error: undefined,
                              }
                            : each,
                    ),
                ),
            (error) => {
                notify("error", `Could not upload ${file.name}: ${error.message}`);
                setFiles((current) =>
                    current.map((each) =>
                        each.key === key
                            ? { ...each, state: "failed", error: error.message }
                            : each,
                    ),
                );
            },
        );
    };

    const retry = (chip) => {
        setFiles((current) =>
            current.map((each) =>
                each.key === chip.key ? { ...each, state: "uploading", error: undefined } : each,
            ),
        );
        upload(chip.key, chip.file);
    };

    const addFiles = (list) => {
        for (const file of list) {
            const key = uid();
            const preview = file.type.startsWith("image/") ? URL.createObjectURL(file) : null;

            setFiles((current) => [
                ...current,
                { key, name: file.name, size: file.size, state: "uploading", preview, file },
            ]);
            upload(key, file);
        }
    };

    const onPaste = (event) => {
        const pastedFiles = [...(event.clipboardData?.files ?? [])];

        if (pastedFiles.length > 0) {
            event.preventDefault();
            addFiles(pastedFiles);

            return;
        }

        // A long paste goes in as a placeholder, so the box stays readable; the message goes out with the text.
        const value = event.clipboardData?.getData("text/plain") ?? "";
        const lines = value.replace(/\n$/, "").split("\n").length;

        if (sending || searching || (lines <= PASTE_LINES && value.length <= PASTE_CHARS)) {
            return;
        }

        event.preventDefault();
        const n = Math.max(0, ...Object.keys(pastes).map(Number)) + 1;
        const label = pasteLabel(n, value);
        const next = { ...pastes, [n]: value };

        const element = event.currentTarget;
        const outside = outsidePastes(text, element.selectionStart, element.selectionEnd);
        // Like any edit, it does not write inside a quote: it goes on the line under it.
        const place = writeAt(text, outside.start, outside.end, label);

        if (!place) {
            return;
        }

        setPastes(next);
        savePastes(conversationId, next);
        rewrite(
            `${place.text.slice(0, place.start)}${label}${place.text.slice(place.end)}`,
            place.start + label.length,
        );
        tellRemoved(outside.removed);
    };

    const tellRemoved = (tokens) => {
        if (tokens.length > 0) {
            notify(
                "info",
                `Pasted text #${tokens[0].n} taken out of the message. Undo (${APPLE ? "⌘" : "Ctrl+"}Z) puts it back.`,
            );
        }
    };

    const outsidePastes = (value, start, end) => {
        const tokens = pasteTokens(value, pastes);

        if (start === end) {
            const inside = tokens.find((token) => start > token.start && start < token.end);

            return inside
                ? { start: inside.end, end: inside.end, removed: [] }
                : { start, end, removed: [] };
        }

        const touched = tokens.filter((token) => token.start < end && token.end > start);

        return {
            start: Math.min(start, ...touched.map((token) => token.start)),
            end: Math.max(end, ...touched.map((token) => token.end)),
            removed: touched,
        };
    };

    const pasteEdit = (event) => {
        const element = event.currentTarget;
        const type = event.inputType ?? "";
        const deleting = type.startsWith("delete");
        let start = element.selectionStart;
        let end = element.selectionEnd;

        if (!event.cancelable || !(deleting || type.startsWith("insert"))) {
            return false;
        }

        // A word delete takes the spaces at the caret and at least one character past them.
        if (deleting && start === end) {
            const word = type.startsWith("deleteWord");

            if (type.endsWith("Backward")) {
                start -= word ? /\s*$/.exec(element.value.slice(0, start))[0].length : 0;
                start = Math.max(0, start - 1);
            } else {
                end += (word ? /^\s*/.exec(element.value.slice(end))[0].length : 0) + 1;
            }
        }

        const outside = outsidePastes(element.value, start, end);

        if (outside.start === start && outside.end === end && outside.removed.length === 0) {
            return false;
        }

        event.preventDefault();
        const put = deleting
            ? ""
            : /^insert(LineBreak|Paragraph)$/.test(type)
              ? "\n"
              : (event.data ?? event.dataTransfer?.getData("text/plain") ?? "");

        rewrite(
            `${element.value.slice(0, outside.start)}${put}${element.value.slice(outside.end)}`,
            outside.start + put.length,
        );
        tellRemoved(outside.removed);

        return true;
    };

    /**
     * Change the box's text to `value`, the caret at `at`, as an edit of its own: through the browser's editing while the
     * box has the focus, so that undo takes it back like typing; set directly otherwise. Our own edit skips `quoteStep`.
     */
    const rewrite = (value, at) => {
        const element = box.current;

        if (element && document.activeElement === element) {
            const change = changedRange(element.value, value, at);

            element.setSelectionRange(change.from, change.to);
            rewriting.current = true;

            try {
                const done =
                    change.insert === ""
                        ? change.from === change.to || document.execCommand("delete")
                        : document.execCommand("insertText", false, change.insert);

                if (done && element.value === value) {
                    element.setSelectionRange(at, at);
                    // Its input event may come only after this edit's own ends: the box's state follows now, so a
                    // render meanwhile does not put the old text back.
                    edit(value, at);

                    return;
                }
            } finally {
                rewriting.current = false;
            }
        }

        recall(value, at);
    };

    /** Take quotes `blocks` out of the box, each with its line; undo puts them back, pieces again (`update`). */
    const removeQuotes = (blocks) => {
        let words = text;
        let at = text.length;

        for (const block of [...blocks].sort((a, b) => b.start - a.start)) {
            ({ text: words, at } = withoutQuote(words, block));
        }

        // Through the box's own editing, so that undo has it: with the focus, unless that brings up a phone's keyboard.
        if (!coarse) {
            box.current?.focus();
        }

        rewrite(words, blocks.length === 1 ? at : words.length);
    };

    /**
     * Undo or redo in the box (`input` of a `history` type) brought back text: a piece it took out, where it was, is one
     * again, and the caret goes to the end of what came back rather than selecting it (a key would type over it).
     */
    const afterHistory = (element) => {
        const back = [];

        for (const piece of removed.current) {
            if (
                isPiece(element.value, piece) &&
                ![...piecesNow.current, ...back].some((each) => each.start === piece.start)
            ) {
                back.push(piece);
            }
        }

        if (back.length > 0) {
            keepPieces([...piecesNow.current, ...back], conversationId, element.value);
        }

        if (element.selectionStart !== element.selectionEnd) {
            const end = element.selectionEnd;

            element.setSelectionRange(end, end);
            setCaret(end);
        }
    };

    /** Where text written over `start`..`end` of `value` goes so that no quote changes: there, under a quote, or nowhere. */
    const writeAt = (value, start, end, written) => {
        const step = quoteStep(
            value,
            piecesIn(value, piecesNow.current),
            start,
            end,
            "insertFromPaste",
            written,
            null,
        );

        if (!step) {
            return { text: value, start, end };
        }

        if (!step.under) {
            return null;
        }

        const under = lineUnder(value, step.under);

        return { text: under.text, start: under.at, end: under.at };
    };

    /** An edit about to change the box (`beforeinput`): what it does to a quote, as `quoteStep` says. */
    const onBeforeInput = (event) => {
        if (searching || rewriting.current || pasteEdit(event)) {
            return;
        }

        const element = event.currentTarget;
        const value = element.value;
        const step = quoteStep(
            value,
            piecesIn(value, piecesNow.current),
            element.selectionStart,
            element.selectionEnd,
            event.inputType,
            event.data,
            marked,
        );

        // One the browser makes anyway (a phone keyboard's): doing ours too would edit twice. The quote it changes is
        // plain text from then on (`update`), its words all kept.
        if (!step || !event.cancelable || onTheWay.has(conversationId)) {
            return;
        }

        event.preventDefault();

        if (step.mark !== undefined) {
            setMarked(step.mark);
        } else if (step.remove) {
            removeQuotes([step.remove]);
        } else if (step.open !== undefined) {
            rewrite(`${value.slice(0, step.open)}\n${value.slice(step.open)}`, step.open);
        } else if (step.under) {
            // What was written into the quote (typed, pasted, dropped, a keyboard's correction) goes on the line under it
            // instead, so nothing is lost. A new line there only moves the caret under it.
            const under = lineUnder(value, step.under);
            const written = /^insert(LineBreak|Paragraph)$/.test(event.inputType)
                ? ""
                : (event.data ?? event.dataTransfer?.getData("text/plain") ?? "");

            rewrite(
                `${under.text.slice(0, under.at)}${written}${under.text.slice(under.at)}`,
                under.at + written.length,
            );
        }
    };

    return { upload, retry, addFiles, onPaste, removeQuotes, afterHistory, onBeforeInput };
}
