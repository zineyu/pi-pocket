// PiP conversation UI pieces: context meter, session linker, report/message items, welcome screen, composer, and waiting queue.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { OUTCOME_NOTE, pipReport } from "../sessions/agent-messages.js";
import { boxKey, keyBox } from "../core/box-keys.js";
import { splitQuote, withQuote } from "../composer/quote-text.js";
import {
    api,
    attempt,
    giveBackQuote,
    notify,
    openSheet,
    dropQuote,
    onItsWay,
    store,
    takeInsert,
} from "../core/store.js";
import { memoryAvailable, PendingMemories } from "../sheets/memory.js";
import { summarize } from "../transcript/turns.js";
import {
    attachedPictureSrc,
    contextLevel,
    entryImageUrl,
    formatBytes,
    formatTokens,
    html,
    Icon,
    Markdown,
    Spinner,
    splitAttachments,
    Thumb,
} from "../core/ui.js";
import { MicButton, useDictation } from "./voice.js";
import {
    closePip,
    compactPip,
    composerDraft,
    consumeFocusWanted,
    focusComposer,
    INTRO,
    NARROW,
    openPip,
    post,
    REPO_WATCH,
    REPORT,
    SCHEDULED,
    send,
    SIZES_ITSELF,
    SUGGESTIONS,
    WEBHOOK,
} from "./state.js";

/** `/compact`, or `/compact what to keep in mind`, typed in PiP's box. */
const COMPACT = /^\/compact(?:\s+([\s\S]*))?$/;

/** How close PiP is to its own compaction limit, never beyond the model's context window. */
export function PipContext({ stats, window }) {
    if (!window || stats?.contextTokens === undefined) {
        return null;
    }

    const used = stats.contextTokens;
    const at = store.state.server?.pipCompactAt;
    const limit = at > 0 ? Math.min(at, window) : window;
    const percent = Math.min(100, Math.round((used / limit) * 100));
    const about = stats.contextEstimated ? "~" : "";
    const tokens = `${about}${formatTokens(used)} of ${formatTokens(limit)} tokens in PiP's context.`;
    const when =
        at > window
            ? `PiP's idle compaction limit is ${formatTokens(at)} tokens.`
            : at > 0
              ? `PiP compacts itself above ${formatTokens(at)} once idle.`
              : "Compact it when it grows.";
    const cap = at > window ? " The meter is capped at the model's context window." : "";
    const title = `${tokens} ${when}${cap}`;

    return html`<span
        class="pip-context"
        role="img"
        aria-label=${`Context ${about}${percent}% full`}
        title=${title}
    >
        <span class=${`meter ${contextLevel(percent)}`}><span style=${`width:${percent}%`}></span></span>
        ${about}${percent}%
    </span>`;
}

/** A message in PiP's conversation without the "[from: Name]" a server with several people puts first. */
const writtenPipText = (text) => text.replace(/^\[from: [^\]\n]{1,60}\] /, "");

/**
 * PiP's words with bare session addresses (`/s/12`, as reports and tool results write them) made links named after
 * their sessions. Links already written stay as they are.
 */
export function linkPipSessions(text) {
    // What sessions said comes fenced for PiP (`pip.ts`); people read it as it is.
    text = text.replace(/\n?<\/?session-output>\n?/g, "\n");
    // `“Title” (/s/12)`, as reports name a session: one link.
    const named = text.replace(/“([^”\n[\]]{1,120})” \(\/s\/(\d+)\)/g, "[$1](/s/$2)");

    return named.replace(/(?<!\]\()(?<![\w/.])\/s\/(\d+)\b(?![\w/])/g, (_, id) => {
        const title = store.state.sessions.find((session) => session.id === Number(id))?.title;
        const label = (title ?? `/s/${id}`).replace(/[[\]]/g, "");

        return `[${label}](/s/${id})`;
    });
}

/** The session a link in PiP's words opens: `/s/12`, written whole or as an address of this app. */
export function pipSessionOf(anchor) {
    const href = anchor.getAttribute("href") ?? "";
    const match = /^(?:https?:\/\/[^/]+)?\/s\/(\d+)\/?$/.exec(href);

    return match && (!/^https?:/.test(href) || new URL(href).origin === location.origin)
        ? Number(match[1])
        : null;
}

// ─── The panel ──────────────────────────────────────────────────────────────

/** A report from a session PiP follows, or a webhook's post (with what came as `data`): folded until opened. */
function Report({ text, label = "Report", data = null, outcome, conversationId }) {
    const [open, setOpen] = useState(false);

    return html`<div class=${`pip-report ${open ? "open" : ""}`}>
        <button
            type="button"
            class="pip-report-head"
            aria-expanded=${open}
            onClick=${() => setOpen(!open)}
        >
            <${Icon} name="pulse" size=${13} />
            <span>${label}</span>
            <${Icon} name="down" size=${13} class="pip-report-fold" />
        </button>
        <${Markdown}
            text=${linkPipSessions(text)}
            class="pip-report-text"
            conversationId=${conversationId}
        />
        ${data !== null && html`<pre class="pip-report-data">${data}</pre>`}
        ${
            outcome &&
            html`<div class="pip-report-outcome">
                <b data-outcome=${outcome.key}>Outcome: ${outcome.label}</b>
                ${OUTCOME_NOTE}
            </div>`
        }
    </div>`;
}

/**
 * A message's list of attached files (`splitAttachments`). Uploaded names can contain commas or parentheses: find the
 * name repeated at the end of its saved path.
 */
function attachedFiles(block) {
    if (block === undefined) {
        return [];
    }

    return block.split("\n").flatMap((line) => {
        const suffix = /^- (.*), ([^,]*), (\d+) bytes\)( \[Image: .*)?$/.exec(line);

        if (!suffix) {
            return [];
        }

        const candidates = [...suffix[1].matchAll(/ \(/g)].map((separator) => ({
            path: suffix[1].slice(0, separator.index),
            name: suffix[1].slice(separator.index + 2),
            mime: suffix[2],
            size: Number(suffix[3]),
            noted: suffix[4] !== undefined,
        }));
        const file = candidates.find((candidate) => candidate.path.endsWith(candidate.name));

        return file ? [file] : [];
    });
}

/** One of the panel's rows: a message, a report, a group of PiP's calls, or its words. */
export function Item({ item, last, busy, conversationId }) {
    if (item.type === "row") {
        const entry = item.entry;

        if (entry.kind === "user") {
            // Reports, posts, and scheduled messages whole: what came from outside may hold anything, an attachment
            // heading too, and is read only as the plain data it is.
            const body = writtenPipText(entry.text);

            if (body.startsWith(REPORT)) {
                const report = pipReport(body.slice(REPORT.length));

                return html`<${Report}
                    text=${report.text}
                    outcome=${report.outcome}
                    conversationId=${conversationId}
                />`;
            }

            const hook = WEBHOOK.exec(body);
            const watched = hook ? null : REPO_WATCH.exec(body);
            const outside = hook ?? watched;

            if (outside) {
                const posted = post(body.slice(outside[0].length));

                return html`<${Report}
                    label=${`${watched ? "GitHub" : "Webhook"}: ${outside[1]}`}
                    text=${posted.text}
                    data=${posted.data}
                    conversationId=${conversationId}
                />`;
            }

            if (body.startsWith(SCHEDULED)) {
                return html`<div class="pip-event">
                    <${Icon} name="pulse" size=${13} />
                    <span>${body.slice(SCHEDULED.length)}</span>
                </div>`;
            }

            const [text, block] = splitAttachments(body);
            // Uploaded pictures also remain readable when the chosen model cannot take inline images.
            const files = attachedFiles(block);
            // A browser cannot show a HEIC photo: it shows the JPEG the model got, or goes as a file.
            const pictures = files.flatMap((file) => {
                const src = attachedPictureSrc(file, files, entry, conversationId);

                return src === null ? [] : [{ file, src }];
            });
            const others = files.filter(
                (file) => !pictures.some((picture) => picture.file === file),
            );

            // A passage asked about (Ask PiP) shows as a quote block above the words, as in a session.
            const quote = splitQuote(text);

            return html`<div class="pip-you">
                ${
                    quote
                        ? html`<blockquote class="reply-quote" data-part="reply-quote">
                                  ${quote.passage}
                              </blockquote>
                              ${quote.rest && html`<div>${quote.rest}</div>`}`
                        : text && html`<div>${text}</div>`
                }
                ${
                    others.length > 0 &&
                    html`<div class="attachments">
                        ${others.map((file) => html`<span class="chip">📎 ${file.name}</span>`)}
                    </div>`
                }
                ${
                    (pictures.length > 0 || entry.images > 0) &&
                    html`<div class="thumbs">
                        ${
                            pictures.length > 0
                                ? pictures.map(
                                      ({ file, src }) => html`<${Thumb}
                                          src=${src}
                                          alt=${file.name}
                                      />`,
                                  )
                                : Array.from(
                                      { length: entry.images },
                                      (_, index) => html`<${Thumb}
                                          src=${entryImageUrl(entry.id, index, conversationId)}
                                          alt=${`Image ${index + 1}`}
                                      />`,
                                  )
                        }
                    </div>`
                }
            </div>`;
        }

        const line =
            entry.kind === "reset"
                ? "Fresh start"
                : entry.kind === "compaction"
                  ? "Earlier messages summarized"
                  : entry.kind === "note"
                    ? `${entry.name} ${entry.text}`
                    : null;

        return line && html`<div class="pip-event"><span>${line}</span></div>`;
    }

    if (item.type === "inline") {
        return html`<div class="pip-steps">
            <span class="pip-tick"><${Icon} name="check" size=${10} /></span>
            <span>${summarize([item.step], false)}</span>
        </div>`;
    }

    if (item.type === "activity") {
        const thinking =
            item.steps.at(-1)?.streaming && item.steps.at(-1).block.type === "thinking";
        const working = busy && last;

        return html`<div class=${`pip-steps ${working ? "working" : ""}`}>
            ${working ? html`<${Spinner} hidden=${true} />` : html`<span class="pip-tick"><${Icon} name="check" size=${10} /></span>`}
            <span>${summarize(item.steps, thinking)}</span>
        </div>`;
    }

    if (item.type === "reply") {
        const text = item.blocks.map((each) => each.block.text).join("\n\n");
        const growing = item.blocks.some((each) => each.growing);
        const entry = item.entry;

        return html`<div class="pip-reply">
            ${
                text.trim() !== "" &&
                html`<${Markdown}
                    text=${linkPipSessions(text)}
                    cache=${!growing}
                    conversationId=${conversationId}
                />`
            }
            ${entry?.stopReason === "aborted" && html`<div class="pip-event"><span>Stopped</span></div>`}
            ${
                entry?.stopReason === "error" &&
                html`<div class="pip-error">${entry.error ?? "The model request failed."}</div>`
            }
        </div>`;
    }

    return null;
}

export function Welcome({ id, name, hasModel }) {
    const first = (name ?? "").split(/\s+/)[0];

    return html`<div class="pip-welcome">
        <p class="pip-hello">Hi${first ? ` ${first}` : ""}. I’m PiP.</p>
        <p class="pip-intro">${INTRO}</p>
        ${
            !hasModel &&
            html`<p class="pip-intro">
                <button
                    type="button"
                    class="button small"
                    onClick=${() => openSheet({ type: "model", pipId: id })}
                >
                    Choose a model to use these suggestions
                </button>
            </p>`
        }
        <div class="pip-chips">
            ${SUGGESTIONS.map(
                (suggestion) => html`<button
                    type="button"
                    class="pip-chip"
                    key=${suggestion}
                    disabled=${!hasModel && !suggestion.endsWith("…")}
                    onClick=${() =>
                        suggestion.endsWith("…")
                            ? openPip(suggestion.slice(0, -1))
                            : send(id, suggestion, false)}
                >
                    ${suggestion}
                </button>`,
            )}
        </div>
    </div>`;
}

/**
 * PiP's one message box, with its one draft (`composerDraft`): in its panel, or with `board` in the session's place,
 * where it takes what is put into that place's box (`insertIntoComposer`) and has the session box's theme parts.
 */
export function Composer({ id, busy, board = false, children }) {
    const [saved, setSaved] = useState(() => {
        composerDraft.syncText();

        return composerDraft.state;
    });
    const { text, files, pending } = saved;
    const ref = useRef(null);
    const picker = useRef(null);
    const draft = store.state.pipDraft;
    // A passage to ask about (Ask PiP by a selection): it goes quoted before the next message.
    const quote = store.state.pipQuote;
    const change = composerDraft.changeText;
    const uploading = files.some((file) => file.state === "uploading");
    const hasMessage = text.trim() !== "" || files.length > 0 || Boolean(quote);
    const sendDisabled =
        !hasMessage || (uploading && !COMPACT.test(text.trim())) || Boolean(pending);

    useLayoutEffect(() => {
        const unsubscribe = composerDraft.subscribe(setSaved);

        setSaved(composerDraft.state);

        return unsubscribe;
    }, []);

    const fit = () => {
        const box = ref.current;

        if (box && !SIZES_ITSELF) {
            box.style.height = "auto";
            box.style.height = `${Math.min(box.scrollHeight, 160)}px`;
        }
    };

    // PiP's box takes Alt+V while it shows, over the session's. As the board, it is the box of PiP's conversation open in
    // the app's place, which a module can open to dictate (`pocket.openConversation`).
    const dictation = useDictation(ref, change, { top: true, conversation: board ? id : null });

    useLayoutEffect(fit, [text]);
    useEffect(() => {
        const box = ref.current;
        let width;
        const observer = new ResizeObserver(([entry]) => {
            if (!SIZES_ITSELF && width !== entry.contentRect.width) {
                width = entry.contentRect.width;
                requestAnimationFrame(fit);
            }

            // A keyboard or rotation can push the last line below the fold. Leave edits higher up alone.
            if (document.activeElement === box && box.selectionStart === box.value.length) {
                box.scrollTop = box.scrollHeight;
            }
        });

        observer.observe(box);

        return () => observer.disconnect();
    }, []);
    // A phone's keyboard would cover the panel as it opens: there, the box waits for a tap, unless one asked for the
    // focus (Ask PiP). Elsewhere it takes the focus as it mounts, in the same task as the key that opened it, so the
    // next keys land here.
    useLayoutEffect(() => {
        const wanted = consumeFocusWanted();

        if (!NARROW.matches || wanted) {
            ref.current?.focus({ preventScroll: true });
        }
    }, []);
    useEffect(() => {
        if (draft) {
            change(draft.text);
            ref.current?.focus();
            // Used: opened again later, the box keeps what was typed since.
            store.set({ pipDraft: null });
        }
    }, [draft?.n]);

    const insert = board ? store.state.composerInsert : null;

    useEffect(() => {
        const taken = insert && takeInsert(composerDraft.state.text, store.state.conversationId);

        if (taken?.files.length > 0) {
            composerDraft.addFiles(taken.files);
        }

        if (taken?.text) {
            change(taken.text);
            ref.current?.focus();
        }
    }, [insert?.n]);

    const submit = async (event) => {
        event?.preventDefault();
        // Read the durable-in-this-tab draft, not a render's text or an old panel's queue.
        const message = composerDraft.state.text.trim();
        const compact = COMPACT.exec(message);
        const quoted = store.state.pipQuote;

        if (message === "" && composerDraft.state.files.length === 0 && !quoted) {
            return;
        }

        if (compact && quoted) {
            notify("info", "A quote cannot go with a command. Remove the quote to run it.");

            return;
        }

        if (compact && id === undefined) {
            notify("error", "PiP is not ready yet. Try again in a moment.");

            return;
        }

        const token = composerDraft.begin(Boolean(compact));

        if (!token) {
            return;
        }

        // What shows is what goes: words still coming would land in the emptied box. The quote goes with the words, out
        // of PiP's box at once, so neither of PiP's places offers it again while it goes.
        dictation.stop(true);
        dropQuote(quoted);
        let success = false;

        try {
            // Compact never sends or removes the attachments waiting in the box.
            success = compact
                ? (await compactPip(id, compact[1]?.trim())) !== undefined
                : await send(
                      id,
                      quoted ? withQuote(quoted.text, message) : message,
                      busy,
                      token.files.map((file) => file.attachment),
                      quoted?.session === undefined ? undefined : { session: quoted.session },
                  );
        } finally {
            composerDraft.finish(token, success);
        }

        if (!success) {
            giveBackQuote(quoted);
        }
    };

    const onPaste = (event) => {
        const pasted = [...(event.clipboardData?.files ?? [])];

        if (pasted.length === 0) {
            return; // Normal text paste retains the browser's caret/selection behavior.
        }

        event.preventDefault();
        composerDraft.addFiles(pasted);
        const words = event.clipboardData?.getData("text/plain") ?? "";
        const box = event.currentTarget;

        if (words) {
            const at = box.selectionStart;
            const end = box.selectionEnd;
            const current = composerDraft.state.text;

            change(`${current.slice(0, at)}${words}${current.slice(end)}`);
            requestAnimationFrame(() =>
                box.setSelectionRange(at + words.length, at + words.length),
            );
        }
    };

    return html`<div
        class="pip-composer-wrap"
        onDragOver=${(event) => {
            if ([...(event.dataTransfer?.types ?? [])].includes("Files")) {
                event.preventDefault();
            }
        }}
        onDrop=${(event) => {
            const dropped = [...(event.dataTransfer?.files ?? [])];

            if (dropped.length > 0) {
                event.preventDefault();
                composerDraft.addFiles(dropped);
            }
        }}
    >
        <div class="pip-extras">
            ${children}
            ${
                id !== undefined &&
                store.state.me != null &&
                memoryAvailable(id) &&
                html`<${PendingMemories} id=${id} before=${board ? undefined : closePip} />`
            }
            ${
                files.length > 0 &&
                html`<div class="pip-attachments" aria-label="Files attached to PiP">
                    ${files.map(
                        (file) => html`<div class="pip-attachment" key=${file.key}>
                            ${file.preview && html`<${Thumb} src=${file.preview} alt=${file.name} />`}
                            <span class="pip-attachment-name">${file.name}</span>
                            <span class="muted">${formatBytes(file.size)}</span>
                            ${
                                file.state === "uploading" &&
                                html`<${Spinner} label=${`Uploading ${file.name}`} />`
                            }
                            <button
                                type="button"
                                class="icon-button pip-attachment-remove"
                                aria-label=${`Remove ${file.name}`}
                                disabled=${onItsWay(pending?.files, file)}
                                onClick=${() => composerDraft.removeFile(file.key)}
                            >
                                <${Icon} name="close" size=${14} />
                            </button>
                        </div>`,
                    )}
                </div>`
            }
            ${
                quote &&
                html`<div class="quote-strip pip-quote-strip" data-part="quote-strip">
                    <${Icon} name="reply" size=${13} />
                    <span class="quote-strip-text">${quote.text}</span>
                    <button
                        type="button"
                        class="icon-button small"
                        aria-label="Remove the quote"
                        onClick=${() => dropQuote(quote)}
                    >
                        <${Icon} name="close" size=${12} />
                    </button>
                </div>`
            }
        </div>
        <form
            class="pip-composer"
            data-part=${board ? "message-box" : undefined}
            onSubmit=${submit}
        >
            <input
                class="pip-file-picker"
                ref=${picker}
                type="file"
                multiple
                hidden
                disabled=${id === undefined}
                onChange=${(event) => {
                    composerDraft.addFiles([...(event.currentTarget.files ?? [])]);
                    event.currentTarget.value = "";
                }}
            />
            <button
                type="button"
                class="icon-button pip-attach"
                aria-label="Attach files to PiP"
                title="Attach files. Images need an image-capable model to be read inline."
                disabled=${id === undefined}
                onClick=${() => picker.current?.click()}
            >
                <${Icon} name="clip" size=${18} />
            </button>
            <textarea
                ref=${ref}
                rows="1"
                value=${text}
                placeholder=${dictation.listening ? "Listening…" : busy ? "Tell PiP more…" : "Ask PiP…"}
                aria-label="Message to PiP"
                enterkeyhint="send"
                onInput=${(event) => change(event.currentTarget.value)}
                onPaste=${onPaste}
                onKeyDown=${(event) => {
                    // A module's key (`pocket.composerKey`) comes first, as in the session's box.
                    const keyed = keyBox(event.currentTarget, "pip", (value, start, end) => {
                        change(value);
                        requestAnimationFrame(() => ref.current?.setSelectionRange(start, end));
                    });

                    if (boxKey(event, keyed)) {
                        event.preventDefault();

                        return;
                    }

                    if (
                        event.key === "Enter" &&
                        !event.shiftKey &&
                        !event.isComposing &&
                        event.keyCode !== 229
                    ) {
                        submit(event);
                    }
                }}
            ></textarea>
            <${MicButton} dictation=${dictation} class="pip-mic" size=${18} />
            ${
                busy && !hasMessage && !pending
                    ? html`<button
                          type="button"
                          class="icon-button pip-send"
                          aria-label="Stop PiP"
                          title="Stop"
                          onClick=${() => attempt(() => api(`c/${id}/abort`, {}))}
                      >
                          <${Icon} name="stop" size=${18} />
                      </button>`
                    : html`<button
                          type="submit"
                          class="icon-button pip-send"
                          data-part=${board ? "send-button" : undefined}
                          aria-label="Send to PiP"
                          disabled=${sendDisabled}
                      >
                          <${Icon} name="send" size=${18} />
                      </button>`
            }
        </form>
    </div>`;
}

/** When PiP takes a message that waits: a steer at its next pause, a queued one when it finishes its work. */
const pendingWhen = (item, busy) =>
    !busy
        ? "Waiting for PiP"
        : item.mode === "steer"
          ? "PiP reads this at its next pause"
          : "PiP reads this when it finishes";

/** Who sent a message, as the server writes it at the start when several people use Pi (`FROM_PREFIX`). */
const FROM = /^\[from: [^\]\n]{1,60}\] /;

/** Your messages in `view` (PiP's) that wait while PiP works: shown at once, as waiting, until PiP takes them. */
export function Waiting({ id, view, busy }) {
    const me = store.state.me;

    return (view.inbox ?? [])
        .filter((item) => item.by === me?.id && (item.mode === "steer" || item.mode === "followUp"))
        .map(
            (item) => html`<div class="pip-you pending" key=${`pending-${item.id}`}>
                <div>
                    ${
                        typeof item.label === "string" && item.label !== ""
                            ? `▸ ${item.label}${item.summary ? `: ${item.summary}` : ""}`
                            : (item.text ?? "").replace(FROM, "")
                    }
                </div>
                <div class="pip-pending-line">
                    <span>${pendingWhen(item, busy)}</span>
                    <button
                        type="button"
                        class="pip-pending-withdraw"
                        onClick=${() =>
                            attempt(() => api(`c/${id}/withdraw`, { submissionId: item.id }))}
                    >
                        Withdraw
                    </button>
                </div>
            </div>`,
        );
}
