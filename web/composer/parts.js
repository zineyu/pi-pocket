// Presentational sub-components and composer slot registrations for the message box.
import { QuoteLayer } from "./quote-box.js";
import { deviceStorage } from "../core/storage.js";
import { actions, attempt, openSheet, onItsWay } from "../core/store.js";
import { defineItem } from "../core/slots.js";
import { TeamBar } from "../sessions/team-bar.js";
import { TrustBar } from "../core/trust.js";
import { MicButton } from "../core/voice.js";
import { GoalBar, ModePick, modeHint, PlanBar, SEND_MODES, WatchBar } from "./bars.js";
import { formatBytes, html, Icon, Marked, modelLabel, Spinner } from "../core/ui.js";
import {
    CONFIRM_INTERRUPT,
    INLINE_KEY,
    PlacesButton,
    planShown,
    QUEUED_INTERRUPT_HINT,
    queuedMode,
    queuedReports,
    queuedText,
    shortModel,
    StopButton,
    wordHits,
} from "./helpers.js";

/** Queued and steer messages waiting in the dock above the message box. */
export function QueuedInbox({
    inbox,
    me,
    release,
    reading,
    setReading,
    interrupting,
    setInterrupting,
    queuedBy,
    editQueued,
    withdrawQueued,
}) {
    if (inbox.length === 0) {
        return null;
    }

    return html`            ${
        // How many wait: shown when the queue does not show them all (`dock.js`).
        inbox.length > 0 &&
        html`<div class="inbox-count">
                    ${inbox.length} ${inbox.length === 1 ? "message" : "messages"} waiting for Pi
                </div>`
    }
            ${
                inbox.length > 0 &&
                html`<div class="inbox">
                    ${inbox.map((item) => {
                        const mine =
                            item.by !== undefined &&
                            item.by === me?.id &&
                            true &&
                            (item.mode === "steer" || item.mode === "followUp");

                        return html`<div
                            class=${`queued ${release?.id === item.id ? "received" : ""}`}
                            key=${item.id}
                        >
                            <span class="queued-mode">
                                ${queuedMode(item)}
                                <span class="muted">${queuedBy(item)}</span>
                            </span>
                            <button
                                class=${`queued-text ${reading === item.id ? "open" : ""}`}
                                aria-expanded=${reading === item.id}
                                onClick=${() => setReading(reading === item.id ? null : item.id)}
                            >
                                <span class="queued-words">${queuedText(item)}</span>
                                ${
                                    mine &&
                                    html`<${Icon}
                                        name="chevron"
                                        size=${12}
                                        class=${`queued-chev ${reading === item.id ? "open" : ""}`}
                                    />`
                                }
                            </button>
                            ${
                                mine &&
                                reading !== item.id &&
                                html`<button
                                    class="link small queued-edit"
                                    title="Take it back into the message box to change it"
                                    onClick=${() => editQueued(item)}
                                >
                                    Edit
                                </button>`
                            }
                            ${
                                true &&
                                html`<button
                                    class="icon-button small queued-remove"
                                    aria-label=${queuedReports(item) ? "Discard these reports" : "Withdraw"}
                                    title=${queuedReports(item) ? "Discard these reports: Pi will not get them" : "Withdraw"}
                                    onClick=${() => void withdrawQueued(item)}
                                >
                                    <${Icon} name="close" size=${13} />
                                </button>`
                            }
                            ${
                                // Tapped open, one's own message: move it, or send it now. Only its sender can.
                                reading === item.id &&
                                mine &&
                                html`<div class="queued-actions">
                                    <button
                                        class="button small"
                                        title="Take it back into the message box to change it"
                                        onClick=${() => editQueued(item)}
                                    >
                                        Edit
                                    </button>
                                    <button
                                        class="button small"
                                        title=${modeHint(item.mode === "steer" ? "followUp" : "steer")}
                                        onClick=${() =>
                                            attempt(() =>
                                                actions.move(
                                                    item.id,
                                                    item.mode === "steer" ? "followUp" : "steer",
                                                ),
                                            )}
                                    >
                                        ${item.mode === "steer" ? "Move to queue" : "Steer now"}
                                    </button>
                                    <button
                                        class=${`button small ${interrupting === item.id ? "danger" : ""}`}
                                        title=${
                                            interrupting === item.id
                                                ? "Tap again to stop the run and send now."
                                                : QUEUED_INTERRUPT_HINT
                                        }
                                        onClick=${() => {
                                            if (CONFIRM_INTERRUPT && interrupting !== item.id) {
                                                setInterrupting(item.id);

                                                return;
                                            }

                                            // A third quick tap must not send it again.
                                            setInterrupting(null);
                                            void attempt(() => actions.move(item.id, "interrupt"));
                                        }}
                                    >
                                        ${interrupting === item.id ? "Interrupt now?" : "Interrupt now"}
                                    </button>
                                </div>`
                            }
                        </div>`;
                    })}
                </div>`
            }
    `;
}

/** History search, slash command, shell, dictation, and file-mention popovers and hints above the input. */
export function ComposerSuggestions({
    searching,
    searchQuery,
    recalled,
    chosenRecall,
    list,
    useRecall,
    browsing,
    setBrowsing,
    recall,
    keepPieces,
    shell,
    dictation,
    pasted,
    mentionsFiles,
    mention,
    inlineFiles,
    setInlineFiles,
    matches,
    found,
    chosenFile,
    chooseFile,
    suggestions,
    chosen,
    choose,
    parsed,
    unknownCommand,
    template,
}) {
    return html`
        ${
            searching &&
            html`<div
                id="composer-options"
                class="commands history-options"
                          role="listbox"
                          aria-label="Sent before"
                          ref=${list}
                      >
                          <div class="file-note">
                              ${
                                  searchQuery.trim()
                                      ? `History · “${searchQuery.trim()}” · Enter to use · Esc for your draft`
                                      : "History · type to search · Esc for your draft"
                              }
                          </div>
                          ${recalled.map(
                              (each, index) => html`<button
                                  id=${`composer-option-${index}`}
                                  class=${`command ${each === chosenRecall ? "on" : ""}`}
                                  role="option"
                                  aria-selected=${each === chosenRecall}
                                  onMouseDown=${(event) => event.preventDefault()}
                                  onClick=${() => useRecall(each)}
                              >
                                  <span class="command-description history-text">
                                      <${Marked}
                                          text=${each.replace(/\s+/g, " ")}
                                          hits=${wordHits(each.replace(/\s+/g, " "), searchQuery)}
                                      />
                                  </span>
                              </button>`,
                          )}
                          ${
                              recalled.length === 0 &&
                              html`<div class="file-note">
                                  No matching messages from this browser.
                              </div>`
                          }
                      </div>`
        }
                ${
                    browsing !== null &&
                    !searching &&
                    html`<div class="command-hint history-hint" data-part="history-hint">
                        <span class="muted">History · ↓</span>
                        ${" "}
                        <button
                            type="button"
                            class="link small"
                            onMouseDown=${(event) => event.preventDefault()}
                            onClick=${() => {
                                const { draft, pieces: saved } = browsing;

                                setBrowsing(null);
                                recall(draft);
                                keepPieces(saved);
                            }}
                        >
                            Back to draft
                        </button>
                    </div>`
                }
                ${
                    shell &&
                    html`<div class="command-hint">
                        <span class="command-name">${shell.context ? "!" : "!!"}</span> <span class="muted">· runs in folder · ${shell.context ? "Pi sees output (!! hides from Pi)" : "hidden from Pi"}</span>
                    </div>`
                }
                ${
                    dictation.listening &&
                    html`<div class="command-hint wraps muted dictation-hint" role="status">
                        <span class="listening-dot" aria-hidden="true"></span>
                        Listening. The last words can still change. The mic stops it.
                    </div>`
                }
                ${
                    pasted &&
                    !shell &&
                    html`<div class="command-hint muted">
                        Pasted text goes out in full where its placeholder is.
                    </div>`
                }
                ${
                    mentionsFiles &&
                    !mention &&
                    !searching &&
                    html`<div class="command-hint wraps">
                        <span class="muted">
                            ${inlineFiles ? "Mentioned files go with the message." : "Pi reads the files you mention."}
                        </span>
                        ${" "}
                        <button
                            class="link small"
                            onMouseDown=${(event) => event.preventDefault()}
                            onClick=${() => {
                                deviceStorage.setBool(INLINE_KEY, !inlineFiles);
                                setInlineFiles(!inlineFiles);
                            }}
                        >
                            ${inlineFiles ? "Let Pi read them" : "Send them along"}
                        </button>
                    </div>`
                }
                ${
                    mention &&
                    matches.length === 0 &&
                    !found.loading &&
                    html`<div class="command-hint wraps muted" role="status">
                        ${
                            mention.query
                                ? `No file matches “${mention.query}”: the @ goes as typed.`
                                : "No files here: the @ goes as typed."
                        }
                    </div>`
                }
                ${
                    mention &&
                    (matches.length > 0 || found.loading) &&
                    html`<div
                        id="composer-options"
                        class="commands file-options"
                        role="listbox"
                        aria-label="Files"
                        ref=${list}
                    >
                        ${matches.map(
                            (item, index) => html`<button
                                key=${item.path}
                                id=${`composer-option-${index}`}
                                class=${`command file-option ${item === chosenFile ? "on" : ""}`}
                                role="option"
                                aria-selected=${item === chosenFile}
                                onMouseDown=${(event) => event.preventDefault()}
                                onClick=${() => chooseFile(item)}
                            >
                                <${Icon}
                                    name=${item.dir ? "folder" : "file"}
                                    size=${14}
                                    class="file-icon"
                                />
                                <span class="file-name">
                                    <${Marked} text=${item.name} hits=${item.nameHits} />
                                    ${item.dir ? "/" : ""}
                                </span>
                                <span class="command-description">
                                    <${Marked} text=${item.parent} hits=${item.parentHits} />
                                </span>
                            </button>`,
                        )}
                        ${matches.length === 0 && html`<div class="file-note">Finding files…</div>`}
                        ${
                            found.truncated &&
                            html`<div class="file-note">
                                Large folder — incomplete list, favoring files nearer the project root.
                            </div>`
                        }
                    </div>`
                }
                ${
                    suggestions.length > 0 &&
                    html`<div
                        id="composer-options"
                        class="commands slash-options"
                        role="listbox"
                        aria-label="Slash commands"
                        ref=${list}
                    >
                        ${suggestions.map(
                            (command, index) => html`<button
                                id=${`composer-option-${index}`}
                                class=${`command ${command === chosen ? "on" : ""}`}
                                role="option"
                                aria-selected=${command === chosen}
                                onMouseDown=${(event) => event.preventDefault()}
                                onClick=${() => choose(command)}
                            >
                                <span class="command-name">/${command.name}</span>
                                ${
                                    command.args &&
                                    html`<span class="command-args">${command.args}</span>`
                                }
                                <span class="command-description">${command.description}</span>
                            </button>`,
                        )}
                    </div>`
                }
                ${
                    suggestions.length === 0 &&
                    parsed &&
                    html`<div class="command-hint">
                        <span class="command-name">/${parsed.command.name}</span>
                        ${
                            parsed.command.args &&
                            html` <span class="command-args">${parsed.command.args}</span>`
                        } <span class="muted">· ${parsed.command.description} · not sent to Pi</span>
                    </div>`
                }
                ${
                    suggestions.length === 0 &&
                    unknownCommand &&
                    html`<div class="command-hint wraps muted" role="status">
                        No command /${unknownCommand}: it goes to Pi as words.
                    </div>`
                }
                ${
                    suggestions.length === 0 &&
                    template &&
                    html`<div class="command-hint">
                        <span class="command-name">/${template.name}</span>
                        ${
                            template.args &&
                            html` <span class="command-args">${template.args}</span>`
                        } <span class="muted">· ${template.skill ? "skill" : "prompt template"}</span>
                    </div>`
                }
    `;
}

/** Attached file chips and upload progress/retry controls inside the message box. */
export function ComposerFiles({ files, uploading, going, retry, forget, setFiles }) {
    if (files.length === 0) {
        return null;
    }

    return html`                    ${
        files.length > 0 &&
        html`<div class="files" data-no-swipe aria-busy=${uploading}>
                            ${files.map(
                                (file) => html`<span
                                    key=${file.key}
                                    class=${`chip ${file.preview ? "with-thumb" : ""} ${file.state === "failed" ? "failed" : ""}`}
                                    title=${file.state === "failed" ? `${file.name} did not upload: ${file.error}` : undefined}
                                >
                                    ${
                                        file.preview &&
                                        html`<img
                                            class="chip-thumb"
                                            data-upload=${file.attachment?.path}
                                            src=${file.preview}
                                            alt=""
                                            onError=${() => {
                                                // A browser that cannot decode the photo (HEIC in Chromium)
                                                // shows the file's chip instead of a broken image.
                                                URL.revokeObjectURL(file.preview);
                                                setFiles((current) =>
                                                    current.map((each) =>
                                                        each.key === file.key
                                                            ? { ...each, preview: null }
                                                            : each,
                                                    ),
                                                );
                                            }}
                                        />`
                                    }
                                    ${file.state === "uploading" ? html`<${Spinner} />` : file.preview ? "" : html`<${Icon} name="clip" size=${13} />`}
                                    <span class="chip-name" title=${file.name}>${file.name}</span>
                                    ${
                                        file.state === "failed"
                                            ? html`<span class="chip-failed">Failed</span>
                                                  <button
                                                      type="button"
                                                      class="link small chip-retry"
                                                      aria-label=${`Retry ${file.name}`}
                                                      onClick=${() => retry(file)}
                                                  >
                                                      Retry
                                                  </button>`
                                            : file.state === "uploading"
                                              ? html`<span class="muted">Uploading…</span>`
                                              : html`<span class="muted">${formatBytes(file.size)}</span>`
                                    }
                                    <button
                                        class="icon-button small"
                                        aria-label=${`Remove ${file.name}`}
                                        disabled=${onItsWay(going?.files, file.attachment?.path)}
                                        onClick=${() => {
                                            forget([file]);
                                            setFiles((current) =>
                                                current.filter((each) => each.key !== file.key),
                                            );
                                        }}
                                    >
                                        <${Icon} name="close" size=${12} />
                                    </button>
                                </span>`,
                            )}
                        </div>`
    }
    `;
}

/** Reply quote strips, quote count header, and inline QuoteLayer overlay inside the message box. */
export function ComposerQuotes({
    strips,
    sending,
    dropStrips,
    quoted,
    removeQuotes,
    box,
    text,
    marked,
}) {
    return html`
        ${
            strips.length > 0 &&
            html`<div class="quote-strips" data-no-swipe>
                ${strips.map(
                    (strip, index) =>
                        html`<div class="quote-strip" data-part="quote-strip">
                                        <${Icon} name="reply" size=${13} />
                                        <span class="quote-strip-text">${strip}</span>
                                        <button
                                            type="button"
                                            class="icon-button small"
                                            aria-label="Remove the quote"
                                            disabled=${sending}
                                            onClick=${() => dropStrips(index)}
                                        >
                                            <${Icon} name="close" size=${12} />
                                        </button>
                                    </div>`,
                )}
                            ${
                                strips.length > 1 &&
                                html`<button
                                    type="button"
                                    class="link quote-strips-clear"
                                    disabled=${sending}
                                    onClick=${() => dropStrips()}
                                >
                                    Clear quotes
                                </button>`
                            }
                        </div>`
        }
                    ${
                        quoted.length > 0 &&
                        html`<div class="quote-count" data-part="quote-count">
                            <${Icon} name="reply" size=${13} />
                            <span>
                                <strong>${quoted.length}</strong>
                                ${quoted.length === 1 ? " quote" : " quotes"}
                            </span>
                            <span class="grow"></span>
                            <button
                                type="button"
                                class="link"
                                disabled=${sending}
                                onPointerDown=${(event) => event.preventDefault()}
                                onClick=${() => removeQuotes(quoted)}
                            >
                                ${quoted.length === 1 ? "Remove quote" : "Clear quotes"}
                            </button>
                        </div>`
                    }
                    ${
                        quoted.length > 0 &&
                        html`<${QuoteLayer}
                            box=${box}
                            text=${text}
                            blocks=${quoted}
                            marked=${marked}
                            locked=${sending}
                            onRemove=${(block) => removeQuotes([block])}
                        />`
                    }
    `;
}

/** Right-side controls inside the composer row: mode switch, mic button, send button, and stop button. */
export function ComposerModeControls({
    busy,
    sendMode,
    setSendMode,
    dictation,
    sending,
    canSend,
    shell,
    sendLabel,
    sendTitle,
    send,
}) {
    return html`
        ${
            busy &&
            html`<div
                class="mode-switch"
                                data-part="composer-button mode-switch"
                                role="radiogroup"
                                aria-label="Send as"
                                onKeyDown=${(event) => {
                                    // Arrows move between them, as in any group of radio buttons.
                                    if (/^Arrow(Left|Right|Up|Down)$/.test(event.key)) {
                                        const group = event.currentTarget;
                                        const modes = SEND_MODES.map(([value]) => value);
                                        const step = /^Arrow(Left|Up)$/.test(event.key) ? -1 : 1;

                                        event.preventDefault();
                                        setSendMode(
                                            modes[
                                                (modes.indexOf(sendMode) + step + modes.length) %
                                                    modes.length
                                            ],
                                        );
                                        requestAnimationFrame(() =>
                                            group.querySelector('[aria-checked="true"]')?.focus(),
                                        );
                                    }
                                }}
                            >
                                ${SEND_MODES.map(
                                    ([value, label, tip]) => html`<button
                                        role="radio"
                                        aria-checked=${sendMode === value ? "true" : "false"}
                                        tabindex=${sendMode === value ? "0" : "-1"}
                                        class=${`${sendMode === value ? "on" : ""} ${value === "interrupt" ? "interrupt" : ""}`}
                                        title=${tip}
                                        onMouseDown=${(event) => event.preventDefault()}
                                        onClick=${() => setSendMode(value)}
                                    >
                                        ${label}
                                    </button>`,
                                )}
                            </div>`
        }
                        ${busy && html`<${ModePick} mode=${sendMode} onPick=${setSendMode} />`}
                        <${MicButton}
                            dictation=${dictation}
                            class="composer-mic"
                            part="composer-button"
                            disabled=${sending}
                        />
                        <button
                            class=${`send-button ${canSend ? "ready" : ""} ${busy && sendMode === "interrupt" ? "interrupt" : ""} ${shell ? "run" : ""}`}
                            data-part="send-button"
                            data-state=${canSend ? "ready" : undefined}
                            aria-label=${sendLabel}
                            title=${sendTitle}
                            disabled=${!canSend}
                            onClick=${send}
                        >
                            ${
                                sending
                                    ? html`<${Spinner} />`
                                    : shell
                                      ? html`<${Icon} name="terminal" size=${16} stroke=${2.2} />`
                                      : html`<${Icon} name="send" size=${16} stroke=${2.4} />`
                            }
                        </button>
                        ${busy && html`<${StopButton} />`}
    `;
}

// The buttons on the left of the message box's row: the app's own items of the `composer` slot (slots.js), which a
// person can hide and reorder in Appearance, with extensions' after them. Each gets what the box knows: its file
// picker, the model and thinking level, and the session's view. Send, Stop, the mic, and Steer and Queue stay on the
// right, always.
defineItem("composer", {
    id: "core:places",
    label: "Places (phones)",
    order: 100,
    render: () => html`<${PlacesButton} />`,
});
defineItem("composer", {
    id: "core:attach",
    label: "Attach files",
    order: 200,
    // Where the model's name would be cut short, in a box up to 480px wide, it folds into ⋯ (`composer-more.js`).
    fold: 2,
    more: ({ picker }) => ({
        name: "Attach files",
        icon: "clip",
        run: () => picker.current?.click(),
    }),
    render: ({ picker }) =>
        html`<button
            class="icon-button attach-button"
            data-part="composer-button"
            aria-label="Attach files"
            title="Attach files"
            onClick=${() => picker.current?.click()}
        >
            <${Icon} name="clip" size=${17} />
        </button>`,
});
defineItem("composer", {
    id: "core:model",
    label: "Model",
    order: 300,
    render: ({ agent, level }) =>
        html`<button
            class=${`model-chip ${agent?.available === false ? "warn" : ""}`}
            data-part="model-chip"
            aria-label=${`Model: ${modelLabel(agent)}${level ? `, thinking ${level}` : ""}${agent?.available === false ? ", unavailable" : ""}`}
            title=${`Model and thinking: ${modelLabel(agent)}${level ? `, ${level}` : ""}${agent?.available === false ? " (unavailable)" : ""}`}
            onClick=${() => openSheet({ type: "model" })}
        >
            <${Icon} name="sparkle" size=${12} class="model-spark" />
            <span class="model-name">${shortModel(agent)}</span>
            ${
                agent?.available === false
                    ? html`<span class="model-off">unavailable</span>`
                    : level && html`<span class="model-level">${level}</span>`
            }
            <${Icon} name="chevron" size=${12} stroke=${2.2} class="model-caret" />
        </button>`,
});
defineItem("composer", {
    id: "core:plan",
    label: "Plan",
    order: 400,
    // In a box up to 480px wide, in the row's ⋯ menu (`composer-more.js`).
    fold: 1,
    more: ({ view }) =>
        planShown(view) && {
            name: "Plan",
            icon: "plan",
            toggle: true,
            on: view.plan?.on === true,
            run: () => attempt(() => actions.setPlan(!view.plan?.on)),
        },
    render: ({ view }) =>
        planShown(view) &&
        html`<button
            class=${`plan-chip ${view.plan?.on ? "on" : ""}`}
            data-part="composer-button plan-chip"
            aria-pressed=${view.plan?.on === true}
            title="Plan mode: Pi reads and proposes, and changes nothing until you approve"
            onMouseDown=${(event) => event.preventDefault()}
            onClick=${() => attempt(() => actions.setPlan(!view.plan?.on))}
        >
            Plan
        </button>`,
});
