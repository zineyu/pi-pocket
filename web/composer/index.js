// The message box: send, steer or queue while busy, attach files, mention files with @, run commands with !, recall
// what was sent before (↑, Ctrl+R), fold long pastes, pick the model, stop.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    loadTemplates,
    parseCommand,
    parseTemplate,
    suggestCommands,
    templatesKnown,
} from "./commands.js";
import { quoteStyleOf } from "./quote-box.js";
import {
    insertQuote,
    messageText,
    movedPieces,
    outsideQuotes,
    piecesIn,
    withQuotes,
} from "./quote-text.js";
import { loadFiles, mentionAt, mentionText, suggestFiles } from "../panels/files.js";
import { remember, searchHistory } from "../panels/history.js";
import { personStorage } from "../core/person-storage.js";
import {
    actions,
    attempt,
    canSteer,
    drafts,
    insertIntoComposer,
    dropQuote,
    notify,
    store,
    takeInsert,
} from "../core/store.js";
import { useDock } from "../panels/dock.js";
import { ComposerRow } from "./more.js";
import { TeamBar } from "../sessions/team-bar.js";
import { TrustBar } from "../core/trust.js";
import { StatusLine } from "../core/status-line.js";
import { prefs } from "../core/theme.js";
import { useDictation } from "../pip/voice.js";
import { FROM, GoalBar, HeldBar, ParentSessionButton, PlanBar, WatchBar } from "./bars.js";
import {
    backKey,
    beginSend,
    brokenPastes,
    chipOf,
    endSend,
    ended,
    expandPastes,
    keepBack,
    keptBack,
    keptRequest,
    loadAttached,
    loadPastes,
    loadPieces,
    loadStrips,
    onTheWay,
    PASTED,
    rememberPreview,
    requestKey,
    saveAttached,
    savePieces,
    saveStrips,
    sentListeners,
    takenBack,
    takingBack,
} from "./drafts.js";
import { APPLE, html } from "../core/ui.js";
import {
    clearOpenedByAlt,
    coarse,
    CONFIRM_INTERRUPT,
    fitBox,
    getOpenedByAlt,
    INLINE_KEY,
    MENTIONS_FILE,
    onQuoteLine,
    openingByAlt,
    placeMention,
    QUEUED_INTERRUPT_HINT,
    queuedReports,
    REMEMBER_CHARS,
    restorePosition,
    savePosition,
    shortModel,
} from "./helpers.js";
import {
    ComposerFiles,
    ComposerModeControls,
    ComposerQuotes,
    ComposerSuggestions,
    QueuedInbox,
} from "./parts.js";
import { useComposerInput } from "./input-edits.js";
import { useComposerKeys } from "./keys.js";

export { openingByAlt, shortModel, StatusLine };

export function Composer({ focusOnOpen = true }) {
    const { view, conversationId } = store.state;
    const personId = store.state.me?.id ?? null;
    const historyScope = { person: store.state.me?.id, conversation: conversationId };
    const [text, setText] = useState(() => drafts.get(conversationId));
    const [files, setFiles] = useState(() => loadAttached(conversationId));
    // How a message goes while Pi works: "steer", "followUp" (Queue), or "interrupt" (stop the run, then send).
    const [sendMode, setSendMode] = useState("steer");
    // The queued message tapped open, wrapped: one line each until then. The queue holds only a message's start.
    const [reading, setReading] = useState(null);
    // The queued message whose Interrupt was tapped once (`CONFIRM_INTERRUPT`).
    const [interrupting, setInterrupting] = useState(null);
    // Slash command suggestions: the highlighted one, and whether Escape hid the list.
    const [pick, setPick] = useState(0);
    const [hideCommands, setHideCommands] = useState(false);
    // File mentions: where the caret is, and the mention Escape hid (by where it starts).
    const [caret, setCaret] = useState(() => drafts.get(conversationId).length);
    const [hiddenMention, setHiddenMention] = useState(null);
    const [pastes, setPastes] = useState(() => loadPastes(conversationId));
    // The quotes Reply put in the box (`loadPieces`), and the one a first Backspace under it marked, by its start.
    const [pieces, setPieces] = useState(() => loadPieces(conversationId));
    // The pieces as the last edit left them, before a render shows them; and those an edit of the box took out, which
    // its undo puts back as they were.
    const piecesNow = useRef(pieces);
    const removed = useRef([]);
    const [marked, setMarked] = useState(null);
    // The passages Reply put in strips over the box instead (`loadStrips`).
    const [strips, setStrips] = useState(() => loadStrips(conversationId));
    // ↑ through what was sent before: where in that list, and the draft ↓ comes back to, with its pieces. Ctrl+R
    // searches it.
    const [browsing, setBrowsing] = useState(null);
    const [searching, setSearching] = useState(null);
    const searchingNow = useRef(false);

    searchingNow.current = searching !== null;
    const searchQuery = searching?.query ?? null;
    const boxText = searchQuery ?? text;
    const [inlineFiles, setInlineFiles] = useState(() => localStorage.getItem(INLINE_KEY) === "1");
    const box = useRef(null);
    const list = useRef(null);

    // Scroll only the list. During rotation, scrollIntoView can also move the short pane and
    // leave Send behind the rail after the keyboard settles.
    const showPick = () => {
        const menu = list.current;
        const option = menu?.querySelector(".command.on");

        if (!option) {
            return;
        }

        const row = option.getBoundingClientRect();
        const top = menu.getBoundingClientRect().top + menu.clientTop;
        const bottom = top + menu.clientHeight;

        if (row.top < top) {
            menu.scrollTop += row.top - top;
        } else if (row.bottom > bottom) {
            menu.scrollTop += row.bottom - bottom;
        }
    };

    // While the box makes an edit of its own (`rewrite`), its `beforeinput` is not checked again.
    const rewriting = useRef(false);
    // The box as it comes and goes (taking the wheel shows it, with the draft in it): fitted to its text at once, and
    // again when its width changes, which can come after the window's resize (the Peek column becoming a strip).
    const [setBox] = useState(() => {
        let width = -1;
        let height = 0;
        let following = true;
        let top = 0;
        let composing = false;
        let pending = false;
        const atEnd = (element) =>
            element.scrollHeight - element.scrollTop <= element.clientHeight + 8;

        // A paste and the keyboard can resize the box in one frame. A scroll event may already
        // see the new size before the observer does. Do not mistake it for scrolling up to read.
        const scroll = ({ currentTarget: element }) => {
            top = element.scrollTop;

            if (element.clientHeight === height && element.clientWidth === width) {
                following = atEnd(element);
            }
        };

        const follow = (element) => {
            if (
                height &&
                following &&
                document.activeElement === element &&
                element.selectionStart === element.value.length &&
                !atEnd(element)
            ) {
                element.scrollTop = element.scrollHeight;
            }

            following = atEnd(element);
        };

        // Let the input method finish with the selection before following a resize.
        const composition = ({ type, currentTarget }) => {
            composing = type === "compositionstart";

            if (!composing && pending) {
                pending = false;
                follow(currentTarget);
            }
        };

        const observer = new ResizeObserver(([{ target: element }]) => {
            if (composing) {
                pending = true;
            } else {
                follow(element);
            }

            height = element.clientHeight;

            if (element.clientWidth !== width) {
                width = element.clientWidth;
                requestAnimationFrame(() => {
                    fitBox(box.current);

                    if (coarse && document.activeElement === box.current) {
                        showPick();
                    }
                });
            }
        });

        // A landscape keyboard can leave room for only the box and status (about 100px),
        // not another 46px row. Measure the pane after the rail, not the layout viewport.
        // The editor's width already excludes the safe insets. Leave at least 286px for
        // the field, the 6px grid gap and 112px for the list.
        let paneHeight = 0;
        let editorWidth = 0;
        const room = new ResizeObserver((entries) => {
            const previous = paneHeight;

            for (const { target, contentRect } of entries) {
                if (target.matches(".pane")) {
                    paneHeight = contentRect.height;
                } else {
                    editorWidth = contentRect.width;
                }
            }

            box.current
                ?.closest(".composer-edit")
                ?.toggleAttribute("data-side-options", paneHeight < 146 && editorWidth >= 404);

            // A shorter list can lose the active option even if the text field stays as wide.
            if (paneHeight < previous && list.current && document.activeElement === box.current) {
                requestAnimationFrame(showPick);
            }
        });

        return (element) => {
            if (box.current && !composing && !searchingNow.current) {
                savePosition(conversationId, box.current, top);
            }

            box.current?.removeEventListener("scroll", scroll);
            box.current?.removeEventListener("compositionstart", composition);
            box.current?.removeEventListener("compositionend", composition);
            box.current = element;
            following = true;
            top = 0;
            composing = false;
            pending = false;
            // A frame later, not now: measuring in the middle of a render lays the whole page out early, and again for
            // the frame, which on a phone made opening a session freeze longer. Still before the frame is painted.
            requestAnimationFrame(() => fitBox(element));
            observer.disconnect();
            room.disconnect();
            width = -1;
            height = 0;

            if (element) {
                // Before focus or any edit, never in a later frame that could override them.
                restorePosition(conversationId, element);
                element.addEventListener("scroll", scroll);
                element.addEventListener("compositionstart", composition);
                element.addEventListener("compositionend", composition);
                // The keyboard can change only the padding of a one-line field.
                observer.observe(element, { box: "border-box" });

                const pane = coarse && element.closest(".pane");
                const editor = pane && element.closest(".composer-edit");

                if (editor) {
                    room.observe(pane);
                    room.observe(editor);
                }
            }
        };
    });
    // Dictation writes into the box as typing does, so the draft keeps what was heard.
    const dictation = useDictation(
        box,
        (value, at) => {
            if (searching) {
                setSearching((current) => current && { ...current, query: value });
                setPick(0);

                return;
            }

            setBrowsing(null);
            edit(value, at);
        },
        {
            place: (value, start, end) => (searching ? null : writeAt(value, start, end, " ")),
            conversation: conversationId,
        },
    );
    // What is above the message box, and how it shares the room with the conversation (`dock.js`).
    const dock = useRef(null);
    const picker = useRef(null);
    const busy = view.live.busy;
    const agent = view.agent;
    // The message on its way from here (`onTheWay`): the box holds it, read only, until it went.
    const going = onTheWay.get(conversationId);
    const sending = going !== undefined;
    // The receipt usually beats the room update. Keep the space a long draft or files gave up
    // until the row takes it, so the conversation does not jump down and straight back up.
    const [release, setRelease] = useState(null);

    useEffect(() => {
        if (!release) {
            return;
        }

        const timer = setTimeout(() => setRelease(null), 300);

        return () => clearTimeout(timer);
    }, [release]);
    // How Reply's quotes show (Appearance): in the box's text, drawn as Fade, Tint, or Ghost; or in strips over it.
    const quoteStyle = quoteStyleOf(prefs());

    // An Interrupt is for the run it was chosen in: when Pi stops working, an unused one goes back to Steer, so it does
    // not stop the next run. Steer and Queue stay as the person chose.
    useEffect(() => {
        if (!busy) {
            setSendMode((mode) => (mode === "interrupt" ? "steer" : mode));
        }
    }, [busy]);
    // A queued message's Interrupt asks for a second tap for a few seconds only, as Undo in a diff does.
    useEffect(() => {
        if (interrupting === null) {
            return;
        }

        const timer = setTimeout(() => setInterrupting(null), 4000);

        return () => clearTimeout(timer);
    }, [interrupting]);
    // A cached box can render before /api/me and run its effects after it. Its empty
    // file list is not a removal. Only save files drawn for the current person.
    useEffect(() => {
        if (personId !== null && personId === store.state.me?.id) {
            saveAttached(conversationId, files);
        }
    }, [files]);
    useEffect(() => {
        const clear = () => setFiles([]);

        addEventListener("pocket:signedOut", clear);

        return () => removeEventListener("pocket:signedOut", clear);
    }, []);
    // A message from here went (sent by this box, or by the one before it showed again): it leaves the box.
    useEffect(() => {
        const went = (id, record) => {
            if (id !== conversationId) {
                return;
            }

            setBrowsing(null);
            setSearching(null);
            update(drafts.get(id));
            setPastes(loadPastes(id));
            keepPieces(loadPieces(id), id);
            setStrips(loadStrips(id));
            setFiles((current) => {
                const gone = current.filter((file) => record.files.includes(file.attachment?.path));

                forget(gone);

                return current.filter((file) => !gone.includes(file));
            });
        };

        sentListeners.add(went);

        return () => sentListeners.delete(went);
    }, [conversationId]);
    // The request id kept for the box's words: a change ends the wait of what was taken back.
    const request = keptRequest(conversationId)?.requestId;

    // What the person typed or attached in this box, as the last render has it: not the textarea, which an update made in
    // an effect does not change until the next render.
    const sinceDrawn = useRef({ text, files });
    // The box was drawn before the person was known (the device's copy of the session shows first on a reload), so it
    // read nothing from the person's storage, which is theirs only once /api/me says who they are.
    const drawnUnknown = useRef(personId === null);

    sinceDrawn.current = { text, files };

    // The queued messages of this conversation taken back (`keepBack`) go before the box's words,
    // once no send is on its way. When the person becomes known, what the device keeps for the box (draft, files, pasted
    // text, quotes) is read first, in this one pass, unless something was typed or attached meanwhile, and the taken-back
    // messages go on top of it.
    useEffect(() => {
        if (personId === null) {
            return;
        }

        const fresh =
            drawnUnknown.current &&
            sinceDrawn.current.text === "" &&
            sinceDrawn.current.files.length === 0;
        let words = sinceDrawn.current.text;
        let chips = [];

        drawnUnknown.current = false;

        if (fresh) {
            words = drafts.get(conversationId);
            chips = loadAttached(conversationId);
            setPastes(loadPastes(conversationId));
            keepPieces(loadPieces(conversationId), conversationId, words);
            setStrips(loadStrips(conversationId));
        }

        // Read now, not at the render: a send can begin between the two.
        const all = onTheWay.has(conversationId) ? [] : keptBack(conversationId);
        const now = keptRequest(conversationId)?.requestId;
        const ready = (back) => !back.after || back.after !== now || ended.has(back.after);
        const list = all.filter(ready);

        if (list.length === 0) {
            if (fresh) {
                setText(words);
                setCaret(words.length);
                setFiles(chips);
            }

            return;
        }

        const waiting = all.filter((back) => !ready(back));

        personStorage.set(
            backKey(conversationId),
            waiting.length === 0 ? null : JSON.stringify(waiting),
        );
        words = fresh ? words : drafts.get(conversationId);

        for (const back of list) {
            words = words.trim() === "" ? back.text : `${back.text}\n${words}`;
            chips = [...back.attachments.map(chipOf), ...chips];
        }

        const at = list.at(-1).text.length;

        setReading(null);
        setSearching(null);
        update(words, at);
        setFiles((current) => [...chips, ...current]);
        requestAnimationFrame(() => {
            box.current?.focus();
            box.current?.setSelectionRange(at, at);
        });
    }, [conversationId, sending, takenBack, request, personId]);
    useEffect(() => {
        // The pass above restores the whole draft once known. Reading just its text
        // here would look like an edit and prevent the files from coming back.
        if (personId === null) {
            return;
        }

        const draft = drafts.get(conversationId);

        dictation.stop(true);
        setText(draft);
        setCaret(box.current?.value === draft ? box.current.selectionStart : draft.length);
        setPastes(loadPastes(conversationId));
        keepPieces(loadPieces(conversationId), conversationId, draft);
        removed.current = [];
        setMarked(null);
        setStrips(loadStrips(conversationId));
        setBrowsing(null);
        setSearching(null);
    }, [conversationId]);
    // A session opens with the caret in its message box, ready to type: not on a touch screen, where the keyboard would
    // come up over the conversation, nor after Alt+Up/Down on an Apple keyboard (`openingByAlt`), nor while another text
    // field has the focus (the docked chat a mention opened, the session search): words typed there stay there.
    useEffect(() => {
        const byAlt = getOpenedByAlt() === conversationId;
        const active = document.activeElement;
        const typingElsewhere =
            active instanceof HTMLElement &&
            active !== box.current &&
            (active.isContentEditable || /^(INPUT|TEXTAREA)$/.test(active.tagName));

        clearOpenedByAlt();

        if (focusOnOpen && !coarse && !byAlt && !typingElsewhere) {
            box.current?.focus({ preventScroll: true });
        }
    }, []);
    // Text sent here from the chat, the notes ("Send to Pi"), or another app (Share) goes after whatever is in the box,
    // once: the message box is made again for every session, and must not add the same text there. Shared files are
    // attached the same way.
    const insert = store.state.composerInsert;
    const lastInsert = useRef(insert);

    useEffect(() => {
        // A new box or a send that just ended must not lend a waiting mention its caret.
        const immediate = insert?.fileMention && insert !== lastInsert.current;

        lastInsert.current = insert;

        if (!insert || sending) {
            return;
        }

        const draft = drafts.get(conversationId);
        const stale = immediate && box.current?.value !== draft;
        const blocks = piecesIn(draft, stale ? loadPieces(conversationId) : piecesNow.current);
        const underQuote =
            blocks.some((piece) => draft.slice(piece.end).trim() === "") ||
            (immediate && onQuoteLine(draft, draft.trimEnd().length));
        const taken = takeInsert(draft, conversationId, underQuote);

        if (taken?.files.length > 0) {
            addFiles(taken.files);
        }

        if (!taken?.text) {
            return;
        }

        // Another tab changed the draft. Its quotes and pastes belong with its text, not with the old caret.
        if (stale) {
            keepPieces(blocks, conversationId, draft);
            setPastes(loadPastes(conversationId));
            setStrips(loadStrips(conversationId));
        }

        const placed =
            immediate && !stale && taken.mention
                ? placeMention(draft, box.current.selectionEnd, taken.mention, blocks)
                : null;

        setSearching(null);
        update(placed?.text ?? taken.text, placed?.at);
        requestAnimationFrame(() => {
            const element = box.current;

            if (!element || (placed && element.value !== placed.text)) {
                return;
            }

            if (placed) {
                // Focus scrolls the textarea to its caret. The new value initially puts it at the end.
                element.setSelectionRange(placed.at, placed.at);
                element.focus();
            } else {
                element.focus();
                element.setSelectionRange(element.value.length, element.value.length);
            }
        });
    }, [insert?.n, sending, conversationId]);
    // A passage Reply quoted goes into the box after what is there, as a piece, with the caret on the line under it; or,
    // in Separate, into a strip over the box, after the others. It waits while a send is on its way, and under PiP's
    // board, where this box does not show.
    const replying = store.state.replyQuotes;

    useEffect(() => {
        if (replying.length === 0 || sending) {
            return;
        }

        replying.forEach(dropQuote);

        if (quoteStyle === "separate") {
            const next = [...loadStrips(conversationId), ...replying.map((each) => each.text)];

            setStrips(next);
            saveStrips(conversationId, next);

            return;
        }

        let words = drafts.get(conversationId);
        let at = words.length;
        const added = [];

        for (const each of replying) {
            const quoted = insertQuote(words, each.text);

            words = quoted.text;
            at = quoted.at;
            added.push({ start: quoted.start, end: quoted.end, text: quoted.block });
        }

        // The pieces there move with the edit (`update`), and the new ones join them.
        setSearching(null);
        recall(words, at);
        keepPieces([...piecesNow.current, ...added], conversationId, words);
        requestAnimationFrame(() => {
            const element = box.current;

            // The new line under it comes into view, above the keyboard on a phone too.
            if (element) {
                element.scrollTop = element.scrollHeight;
            }
        });
    }, [replying, sending, conversationId]);
    useEffect(() => {
        const fit = () => fitBox(box.current);

        fit();
        addEventListener("resize", fit);
        // A theme's font wraps the text another way, once its stylesheets or the font itself have loaded.
        document.addEventListener("pocket:theme", fit);
        document.fonts?.addEventListener("loadingdone", fit);

        return () => {
            removeEventListener("resize", fit);
            document.removeEventListener("pocket:theme", fit);
            document.fonts?.removeEventListener("loadingdone", fit);
        };
    }, [boxText]);

    /** The quotes that are pieces, saved with the draft of `id` (this box's own by default), each still in `words`. */
    const keepPieces = (next, id = conversationId, words = drafts.get(id)) => {
        const kept = piecesIn(words, next);

        piecesNow.current = kept;
        setPieces(kept);
        savePieces(id, kept);
    };

    const update = (value, at = value.length) => {
        const before = drafts.get(conversationId);

        // Each piece moves with the edit, by where it was; one the edit changed is plain text from now on, and kept as it
        // was (`removed`), so that undo, which puts its words back there, makes it a piece again.
        if (piecesNow.current.length > 0) {
            const { kept, lost } = movedPieces(before, value, at, piecesNow.current);

            removed.current = [...removed.current, ...lost].slice(-20);
            keepPieces(kept, conversationId, value);
        }

        setText(value);
        setMarked(null);
        setCaret(at);
        drafts.set(conversationId, value);
        setPick(0);

        if (!value.startsWith("/") || value === "/") {
            setHideCommands(false);
        }

        if (value.startsWith("/")) {
            loadTemplates();
        }
    };

    /**
     * The box's own change of its words (typing, dictation, history, a suggestion, a module's key): none while they are
     * on their way (`onItsWay`). What comes from elsewhere (`insertIntoComposer`, Edit on a queued message) goes in, once
     * they went or did not.
     */
    const edit = (value, at) => {
        if (onTheWay.has(conversationId)) {
            return;
        }

        // Changed words are a new message, also when typed again the same: not one sent again
        // after a lost answer.
        if (value !== text && keptRequest(conversationId)) {
            personStorage.set(requestKey(conversationId), null);
        }

        update(value, at);
    };

    // Ctrl+R: what was sent before that has the words in the box.
    const recalled = searching ? searchHistory(searchQuery, historyScope) : [];
    const chosenRecall = recalled[Math.min(pick, recalled.length - 1)];
    const suggestions = hideCommands || searching ? [] : suggestCommands(text);
    const chosen = suggestions[Math.min(pick, suggestions.length - 1)];
    const parsed = searching ? null : parseCommand(text);
    const template = parsed || searching ? null : parseTemplate(text);
    const unknownCommand =
        !parsed && !template && !searching && !hideCommands && templatesKnown()
            ? /^\/([\w:-]+)(?:\s|$)/.exec(text)?.[1]
            : undefined;
    // `!command` runs in the session's folder and Pi sees it; `!!command`, only the people here.
    const shell =
        !searching && text.startsWith("!")
            ? { context: !text.startsWith("!!"), command: text.replace(/^!!?/, "").trim() }
            : null;
    // A file named in a quote is the passage's: only one in the person's own words goes along.
    const mentionsFiles =
        !searching && !shell && !parsed && MENTIONS_FILE.test(outsideQuotes(text));
    const pasted = !searching && PASTED.test(text);

    PASTED.lastIndex = 0;
    // The @path being typed at the caret, and the files that match it. Slash command names come first.
    // The quotes of the box that are pieces: drawn under its text, and each kept whole. An @ in one is the passage's.
    const quoted = searching ? [] : piecesIn(text, pieces);
    const inQuote = quoted.some((block) => caret > block.start && caret <= block.end);
    const typed =
        suggestions.length === 0 && !searching && !shell && !inQuote
            ? mentionAt(text, caret)
            : null;
    const mention = typed && typed.start !== hiddenMention ? typed : null;
    const found = mention ? suggestFiles(mention.query) : null;
    const matches = found?.items ?? [];
    const chosenFile = matches[Math.min(pick, matches.length - 1)];
    const optionCount = recalled.length || suggestions.length || matches.length;

    // A new mention checks the folder's list again, in the background; a hidden one shows again once it is gone.
    useEffect(() => {
        if (mention) {
            loadFiles();
        }
    }, [mention?.start, conversationId]);
    useEffect(() => {
        if (!typed && hiddenMention !== null) {
            setHiddenMention(null);
        }
    }, [typed === null]);
    // Arrowing through a long list keeps the highlighted one in view.
    useEffect(showPick, [pick]);

    const focusEnd = () =>
        requestAnimationFrame(() => {
            const element = box.current;

            if (!element) {
                return;
            }

            element.focus();
            element.setSelectionRange(element.value.length, element.value.length);
        });

    /** Run a slash command. The text goes away once it worked; attached files stay for the next message. */
    const runCommand = async ({ command, arg }, sent) => {
        // Only an extension's command runs on the server, which finds a first run by its request id.
        const record = beginSend(
            conversationId,
            { text, files: [] },
            command.extension ? ["command", command.id, sent] : null,
        );

        if (!record) {
            return;
        }

        const ok = await attempt(async () => {
            await command.run(arg, record.requestId);

            return true;
        });

        endSend(conversationId, record, Boolean(ok));
    };

    /**
     * A picked file goes into the box in place of what was typed, with a space after it. A folder goes in with its "/",
     * and its own files show next.
     */
    const chooseFile = (item) => {
        const written = mentionText(item.path);
        const rest = text.slice(mention.end);
        const space = item.dir || /^\s/.test(rest) ? "" : " ";
        const at = mention.start + written.length + (item.dir ? 0 : 1);

        edit(`${text.slice(0, mention.start)}${written}${space}${rest}`, at);
        requestAnimationFrame(() => {
            const element = box.current;

            if (!element) {
                return;
            }

            element.focus();
            element.setSelectionRange(at, at);
        });
    };

    /** A tapped suggestion: commands that take text, and prompt templates, fill the box; the others run at once unless `completeOnly`. */
    const choose = (command, { completeOnly = false } = {}) => {
        if (completeOnly || command.args || command.template) {
            const space = command.args || command.template ? " " : "";

            edit(`/${command.name}${space}`);
            focusEnd();
        } else if (strips.length > 0 || quoted.length > 0) {
            notify("info", "A quote cannot go with a command. Remove the quotes to run it.");
        } else {
            runCommand({ command, arg: "" }, `/${command.name}`);
        }
    };

    const forget = (list) => {
        for (const file of list) {
            if (file.preview) {
                URL.revokeObjectURL(file.preview);
            }
        }
    };

    // Something in the box: on a phone while Pi works, Send takes the mic's place (style.css).
    const filled = boxText.trim() !== "" || strips.length > 0 || files.length > 0;
    const uploading = files.some((file) => file.state === "uploading");
    const canSend =
        store.state.me != null &&
        !sending &&
        !uploading &&
        (boxText.trim() !== "" || strips.length > 0 || files.some((file) => file.state === "done"));

    /** Take strip `index` away, or all of them. */
    const dropStrips = (index = null) => {
        const next = index === null ? [] : strips.filter((_, each) => each !== index);

        setStrips(next);
        saveStrips(conversationId, next);
    };

    /** What went out stays for ↑. */
    const sent = (full) => {
        if (full.length <= REMEMBER_CHARS) {
            remember(full, historyScope);
        }
    };

    /** Run `!command` in the session's folder. Its entry shows once it is done; until then, a row says it runs. */
    const runShell = async (full) => {
        const command = full.replace(/^!!?/, "").trim();

        if (command === "") {
            return notify("info", "Say which command to run, such as !git status.");
        }

        if (store.state.connection === "closed") {
            store.reconnectNow?.();
            notify("error", "You appear to be offline — reconnecting. Try again in a moment.");

            return;
        }

        const record = beginSend(conversationId, { text, files: [] }, ["shell", full]);

        if (!record) {
            return;
        }

        const started = await attempt(() =>
            actions.shell(command, !full.startsWith("!!"), record.requestId),
        );

        endSend(conversationId, record, Boolean(started));

        if (!started) {
            return;
        }

        store.set((state) => ({
            pendingShells: [
                ...state.pendingShells,
                { taskId: started.taskId, command, conversationId, at: Date.now() },
            ],
        }));
        sent(full);
    };

    // `other`: Ctrl/⌘+Enter, which sends the other way round (Steer and Queue swap; Interrupt stays).
    const send = async (other = false) => {
        if (!canSend) {
            return;
        }

        const failed = files.find((file) => file.state === "failed");

        if (failed) {
            notify("error", `${failed.name} did not upload. Retry it or remove it first.`);

            return;
        }

        // While searching, the box holds the search words, not a message.
        if (searching) {
            if (chosenRecall !== undefined) {
                useRecall(chosenRecall);
            }

            return;
        }

        // A command runs or expands only as it is: a quote with it, in strips that go first or in its own text, would
        // stop it or become part of it (a "> …" line is a redirection to a shell). A piece an edit made plain text, its
        // words still where they were (`removed`), counts too: what put them back or joined its line may have lost it.
        const quoteIn = [...piecesNow.current, ...removed.current].some((piece) =>
            text.startsWith(piece.text, piece.start),
        );

        if (
            (strips.length > 0 || quoted.length > 0 || quoteIn) &&
            (parsed || shell || template || text.trimStart().startsWith("/skill:"))
        ) {
            return notify("info", "A quote cannot go with a command. Remove the quotes to run it.");
        }

        // An input method's edit can cut a placeholder that `pasteEdit` could not hold back.
        const broken = brokenPastes(text, pastes);

        if (broken.length > 0) {
            return notify(
                "error",
                `Pasted text #${broken[0]} lost part of its placeholder, so it would not go. Undo or remove it first.`,
            );
        }

        // What shows is what goes: words still coming would land in the emptied box.
        dictation.stop(true);
        // Each quote goes as a paragraph of its own, as written: a placeholder in one is the passage's words.
        const full = messageText(text, quoted, (words) => expandPastes(words, pastes));

        if (parsed) {
            if (full.length <= REMEMBER_CHARS) {
                remember(full, historyScope);
            }

            return runCommand(parseCommand(full) ?? parsed, full);
        }

        if (shell) {
            return runShell(full);
        }

        if (store.state.connection === "closed") {
            store.reconnectNow?.();
            notify("error", "You appear to be offline — reconnecting. Try again in a moment.");

            return;
        }

        const attachments = files
            .filter((file) => file.state === "done")
            .map((file) => file.attachment);
        const paths = attachments.map((attachment) => attachment.path);
        // The message is its quote strips, its words (its quotes in them), and files, which a reload keeps.
        const message = withQuotes(strips, full);
        const record = beginSend(conversationId, { text, strips, files: paths }, [
            "message",
            message,
            paths,
        ]);

        if (!record) {
            return;
        }

        if (attachments.length) {
            box.current
                ?.closest(".composer")
                ?.querySelectorAll(".chip-thumb[data-upload]")
                .forEach(rememberPreview);
        }

        const ok = await attempt(() =>
            actions.submit(
                message,
                attachments,
                busy
                    ? other === true && sendMode !== "interrupt"
                        ? sendMode === "steer"
                            ? "followUp"
                            : "steer"
                        : sendMode
                    : "followUp",
                inlineFiles && mentionsFiles,
                record.requestId,
            ),
        );

        const editor = box.current?.closest(".composer-edit");

        if (ok && editor && !document.hidden) {
            setRelease({
                id: ok.submissionId,
                order: view.order,
                inbox: view.inbox,
                height: editor.getBoundingClientRect().height,
            });
        }

        // Files pasted while it went stay for the next message.
        endSend(conversationId, record, Boolean(ok));

        if (ok) {
            // Interrupting stops the run: do not let the next message stop one by habit.
            if (sendMode === "interrupt") {
                setSendMode("steer");
            }

            sent(full);

            if (!coarse) {
                box.current?.focus();
            }
        }
    };

    // Edit on a queued message: it comes back for this conversation, also when another shows by
    // then (another session, PiP's board), and waits there (`keepBack`).
    const editQueued = async (item) => {
        if (takingBack.has(item.id)) {
            return;
        }

        takingBack.add(item.id);
        const back = await attempt(() => actions.editQueued(item.id, conversationId));

        takingBack.delete(item.id);

        if (back) {
            keepBack(conversationId, back);
        }
    };

    // Edit on a held message: the same, for one a Stop held.
    const editHeld = async (item) => {
        if (takingBack.has(item.key)) {
            return;
        }

        takingBack.add(item.key);
        const back = await attempt(() => actions.editHeld(item.key, conversationId));

        takingBack.delete(item.key);

        if (back) {
            keepBack(conversationId, back);
        }
    };

    // Withdraw a queued message; for the user's own text message, offer a one-tap restore into the box.
    const withdrawQueued = async (item) => {
        const ownText =
            item.by === me?.id && !queuedReports(item)
                ? (item.text ?? "").replace(FROM, "").trim()
                : "";
        const ok = await attempt(() => actions.withdraw(item.id));

        if (ok && ownText !== "") {
            notify("info", "Withdrew queued message. Tap to put it back in the box.", () =>
                insertIntoComposer(ownText),
            );
        }
    };

    const { recall, openSearch, closeSearch, useRecall, browseHistory, onKey } = useComposerKeys({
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
    });

    const { upload, retry, addFiles, onPaste, removeQuotes, afterHistory, onBeforeInput } =
        useComposerInput({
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
        });

    const placeholder = dictation.listening
        ? "Listening…"
        : busy
          ? sendMode === "steer"
              ? "Steer the current run…"
              : sendMode === "interrupt"
                ? "Stop the run and send this now…"
                : "Queue a message for after this run…"
          : "Ask Pi anything…";
    const inbox = view.inbox ?? [];
    const released = release && !filled;
    const reserve = released && release.order === view.order && release.inbox === view.inbox;
    const { me } = store.state;
    const queuedBy = (item) =>
        item.by === undefined ? "" : item.by === me?.id ? " · you" : " · someone";

    useDock(dock);
    const unavailable = view.workspaceUnavailable ?? null;
    const writes = unavailable === null && canSteer();

    useEffect(() => {
        if (!writes) {
            dictation.stop(true);
        }
    }, [writes]);

    if (unavailable !== null) {
        const archived =
            store.state.sessions.find((session) => session.id === conversationId)?.archived ===
            true;

        return html`<footer class="composer-wrap" data-part="composer">
            <div class="dock" data-part="dock" ref=${dock}>
                <${TeamBar} />
            </div>
            <${ParentSessionButton} />
            <div class="view-only workspace-unavailable" data-part="workspace-unavailable">
                <span><strong>Read-only.</strong> ${unavailable}</span>
                ${
                    !archived &&
                    canSteer() &&
                    html`<button
                        class="button small"
                        onClick=${() =>
                            attempt(() =>
                                actions.updateSession(conversationId, { archived: true }),
                            )}
                    >
                        Archive session
                    </button>`
                }
            </div>
            <${StatusLine} />
        </footer>`;
    }

    if (!canSteer()) {
        return html`<footer class="composer-wrap" data-part="composer">
            <div class="dock" data-part="dock" ref=${dock}>
                ${
                    inbox.length > 0 &&
                    html`<div class="queue-count">
                        ${inbox.length} ${inbox.length === 1 ? "message" : "messages"} waiting for Pi
                    </div>`
                }
                <${PlanBar} blocked=${true} />
                <${GoalBar} />
                <${WatchBar} />
                <${TeamBar} />
            </div>
            <${ParentSessionButton} />
            <div class="view-only">
                <span><strong>View only.</strong> You can read along here.</span>
            </div>
            <${StatusLine} />
        </footer>`;
    }

    const level =
        agent?.thinkingLevel && agent.thinkingLevel !== "off" && agent.reasoning
            ? agent.thinkingLevel
            : null;
    const mod = APPLE ? "⌘" : "Ctrl+";
    const sendLabel = sending
        ? "Sending"
        : shell
          ? shell.context
              ? "Run in the folder"
              : "Run in the folder, hidden from Pi"
          : !busy
            ? "Send"
            : sendMode === "interrupt"
              ? "Interrupt and send"
              : sendMode === "followUp"
                ? "Send to queue"
                : "Send to steer";
    const sendTitle =
        coarse || sending
            ? sendLabel
            : !busy || shell || sendMode === "interrupt"
              ? `${sendLabel} (Enter)`
              : sendMode === "followUp"
                ? `Queue (Enter · ${mod}Enter to steer)`
                : `Steer (Enter · ${mod}Enter to queue)`;

    return html`<footer class="composer-wrap" data-part="composer">
        <div class="dock" data-part="dock" ref=${dock}>
            <${HeldBar} blocked=${false} onEdit=${editHeld} />
            <${QueuedInbox}
                inbox=${inbox}
                me=${me}
                release=${release}
                reading=${reading}
                setReading=${setReading}
                interrupting=${interrupting}
                setInterrupting=${setInterrupting}
                queuedBy=${queuedBy}
                editQueued=${editQueued}
                withdrawQueued=${withdrawQueued}
            />
            <${PlanBar} blocked=${false} />
            <${GoalBar} />
            <${WatchBar} />
            <${TeamBar} />
            <${TrustBar} />
        </div>
        <${ParentSessionButton} />
        <div
            class=${`composer-edit ${released ? "released" : ""}`}
            style=${reserve ? { height: `${release.height}px` } : undefined}
        >
                <${ComposerSuggestions}
                    searching=${searching}
                    searchQuery=${searchQuery}
                    recalled=${recalled}
                    chosenRecall=${chosenRecall}
                    list=${list}
                    useRecall=${useRecall}
                    browsing=${browsing}
                    setBrowsing=${setBrowsing}
                    recall=${recall}
                    keepPieces=${keepPieces}
                    shell=${shell}
                    dictation=${dictation}
                    pasted=${pasted}
                    mentionsFiles=${mentionsFiles}
                    mention=${mention}
                    inlineFiles=${inlineFiles}
                    setInlineFiles=${setInlineFiles}
                    matches=${matches}
                    found=${found}
                    chosenFile=${chosenFile}
                    chooseFile=${chooseFile}
                    suggestions=${suggestions}
                    chosen=${chosen}
                    choose=${choose}
                    parsed=${parsed}
                    unknownCommand=${unknownCommand}
                    template=${template}
                />
                <div
                    class=${`composer ${busy ? "busy" : ""} ${filled ? "filled" : ""} ${sending ? "sending" : ""} ${quoted.length > 0 ? "quoting" : ""}`}
                    data-quote-style=${quoteStyle === "separate" ? undefined : quoteStyle}
                    data-part="message-box"
                    aria-busy=${sending ? "true" : undefined}
                    onClick=${(event) => {
                        // The box is one target: a tap on its edge, around the files sent along, between its buttons,
                        // or on Send with nothing to send (a disabled button takes no taps), goes to the text.
                        if (
                            event.target === event.currentTarget ||
                            event.target.classList.contains("composer-row") ||
                            event.target.classList.contains("files")
                        ) {
                            box.current?.focus();
                        }
                    }}
                    onDragOver=${(event) => event.preventDefault()}
                    onDrop=${(event) => {
                        event.preventDefault();
                        addFiles([...(event.dataTransfer?.files ?? [])]);
                    }}
                >
                    <${ComposerFiles}
                        files=${files}
                        uploading=${uploading}
                        going=${going}
                        retry=${retry}
                        forget=${forget}
                        setFiles=${setFiles}
                    />
                    <${ComposerQuotes}
                        strips=${strips}
                        sending=${sending}
                        dropStrips=${dropStrips}
                        quoted=${quoted}
                        removeQuotes=${removeQuotes}
                        box=${box}
                        text=${text}
                        marked=${marked}
                    />
                    <textarea
                        ref=${setBox}
                        rows="1"
                        value=${boxText}
                        readonly=${sending}
                        aria-label="Message to Pi"
                        aria-autocomplete="list"
                        aria-controls=${optionCount ? "composer-options" : undefined}
                        aria-activedescendant=${
                            optionCount
                                ? `composer-option-${Math.min(pick, optionCount - 1)}`
                                : undefined
                        }
                        placeholder=${placeholder}
                        onInput=${(event) => {
                            if (searching) {
                                setSearching(
                                    (current) =>
                                        current && { ...current, query: event.currentTarget.value },
                                );
                                setPick(0);

                                return;
                            }

                            setBrowsing(null);
                            edit(event.currentTarget.value, event.currentTarget.selectionStart);

                            if (event.inputType?.startsWith("history")) {
                                afterHistory(event.currentTarget);
                            }
                        }}
                        onBeforeInput=${onBeforeInput}
                        onKeyDown=${onKey}
                        onKeyUp=${(event) => setCaret(event.currentTarget.selectionStart)}
                        onClick=${(event) => {
                            setCaret(event.currentTarget.selectionStart);
                            setMarked(null);
                        }}
                        onFocus=${() => loadFiles({ ifMissing: true })}
                        onPaste=${onPaste}
                        enterkeyhint=${coarse ? "enter" : "send"}
                    ></textarea>
                    <${ComposerRow}
                        context=${{ picker, agent, level, view, dictation, busy, filled }}
                        fits=${`${busy}|${filled}|${dictation.listening}|${sendMode}|${shortModel(agent)}|${level}|${agent?.available}`}
                    >
                        <input
                            ref=${picker}
                            type="file"
                            multiple
                            hidden
                            onChange=${(event) => {
                                addFiles([...event.currentTarget.files]);
                                event.currentTarget.value = "";
                            }}
                        />
                        <span class="grow"></span>
                        <${ComposerModeControls}
                            busy=${busy}
                            sendMode=${sendMode}
                            setSendMode=${setSendMode}
                            dictation=${dictation}
                            sending=${sending}
                            canSend=${canSend}
                            shell=${shell}
                            sendLabel=${sendLabel}
                            sendTitle=${sendTitle}
                            send=${send}
                        />
                    <//>
                </div>
            </div>
        <${StatusLine} />
    </footer>`;
}
