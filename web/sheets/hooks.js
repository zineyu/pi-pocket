// Webhooks and watches: addresses other services post to, each turning every post into a message to Pi in a session or
// to PiP; and the repository watches PiP set up, which need no address.
import { useEffect, useRef, useState } from "preact/hooks";
import { pipAvailable } from "../pip/index.js";
import { api, attempt, closeSheet, navigate, notify, store } from "../core/store.js";
import {
    Confirm,
    copyText,
    DESKTOP,
    focusLost,
    formatWhen,
    html,
    Segmented,
    Sheet,
} from "../core/ui.js";

/** A hook's full address: the server's public one when it has one, else the one this browser uses. */
const addressOf = (base, hook) => `${(base ?? location.origin).replace(/\/$/, "")}${hook.path}`;

function copy(text, what) {
    copyText(text).then(
        () => notify("info", what),
        () => notify("error", "Could not copy."),
    );
}

/**
 * One hook: where it sends, what Pi is told to do, how it has been used; its address (and a signed one's secret), a new
 * secret, and removing it.
 */
function HookRow({ hook, base, fresh, editable, onSaved, onRemove, onRotate }) {
    const [draft, setDraft] = useState(null);
    const [saving, setSaving] = useState(false);
    const savingNow = useRef(false);
    const field = useRef(null);
    const change = useRef(null);
    const edited = useRef(false);
    const editing = draft !== null;

    useEffect(() => {
        if (editing) {
            field.current?.focus();

            if (DESKTOP.matches) {
                field.current?.closest(".field")?.scrollIntoView({ block: "nearest" });
            }
        } else if (edited.current) {
            change.current?.focus();
        }

        edited.current = editing;
    }, [editing]);

    const save = () => {
        if (savingNow.current) {
            return;
        }

        savingNow.current = true;
        setSaving(true);
        attempt(async () => {
            const updated = await api(`hooks/${encodeURIComponent(hook.id)}`, {
                instructions: draft,
            });

            onSaved(updated);
            setDraft(null);
        }).finally(() => {
            savingNow.current = false;
            setSaving(false);
        });
    };

    const open = (event) => {
        event.preventDefault();
        closeSheet();
        navigate(hook.target);
    };

    const used =
        hook.count === 0
            ? "no posts yet"
            : `${hook.count} post${hook.count === 1 ? "" : "s"}, last ${formatWhen(hook.lastAt)}`;
    const status = [
        hook.signed ? "GitHub, signed" : "secret in the address",
        ...(hook.anyone ? ["from anyone"] : []),
        used,
    ].join(" · ");

    return html`<div class=${`hook ${fresh ? "fresh" : ""}`}>
        <div class="hook-head">
            <strong class="grow">${hook.name}</strong>
            <span class="muted small">
                to ${hook.pip ? "PiP" : html`<a href=${`/s/${hook.target}`} onClick=${open}>${hook.targetTitle}</a>`}
            </span>
        </div>
        ${
            editing
                ? html`<div class="field">
                    <div class="label">What Pi should do with each post</div>
                    <textarea
                        aria-label=${`Edit the prompt of ${hook.name}`}
                        rows="4"
                        maxlength="2000"
                        ref=${field}
                        disabled=${saving}
                        value=${draft}
                        onInput=${(event) => setDraft(event.currentTarget.value)}
                        onKeyDown=${(event) => {
                            // Esc cancels the edit, as Cancel does; the sheet closes on the next Esc.
                            if (
                                event.key === "Escape" &&
                                !event.isComposing &&
                                event.keyCode !== 229
                            ) {
                                event.stopPropagation();
                                setDraft(null);
                            }
                        }}
                    ></textarea>
                    <div class="muted small">Leave empty for default instructions.</div>
                    <div class="hook-actions">
                        <button
                            class="button small ghost"
                            disabled=${saving}
                            onClick=${() => setDraft(null)}
                        >
                            Cancel
                        </button>
                        <button
                            class="button small primary"
                            aria-disabled=${saving ? "true" : undefined}
                            onClick=${save}
                        >
                            ${saving ? "Saving…" : "Save"}
                        </button>
                    </div>
                </div>`
                : hook.instructions && html`<div class="hook-text">${hook.instructions}</div>`
        }
        ${
            fresh &&
            html`<div class="mono small hook-address">${addressOf(base, hook)}</div>
                ${
                    hook.signed &&
                    html`<div class="mono small hook-address">Secret: ${hook.secret}</div>
                        <div class="muted small">
                            GitHub: Settings → Webhooks → Add webhook (application/json).
                        </div>`
                }`
        }
        <div class="hook-actions">
            <span class="muted small grow hook-status">${status}</span>
            <button
                class="button small"
                onClick=${() => copy(addressOf(base, hook), hook.signed ? "Address copied: GitHub's Payload URL." : "Address copied. Keep it secret: anyone with it can message Pi.")}
            >
                Copy address
            </button>
            ${
                hook.signed &&
                html`<button
                    class="button small"
                    onClick=${() => copy(hook.secret, "Secret copied: GitHub's Secret.")}
                >
                    Copy secret
                </button>`
            }
            ${
                editable &&
                draft === null &&
                html`<button
                    class="button small ghost"
                    ref=${change}
                    onClick=${() => setDraft(hook.instructions)}
                >
                    Edit prompt
                </button>`
            }
            <button class="button small ghost" disabled=${saving} onClick=${onRotate}>
                New secret
            </button>
            <button class="button small ghost" disabled=${saving} onClick=${onRemove}>
                Remove
            </button>
        </div>
    </div>`;
}

/**
 * A repository watch PiP set up: the repository, what it looks for, where it sends; whether strangers' issues and PRs
 * reach it (only a person turns that on, never PiP), and removing it.
 */
function WatchRow({ watch, onRemove, onAnyone }) {
    const open = (event) => {
        event.preventDefault();
        closeSheet();
        navigate(watch.target);
    };

    const narrowed = [
        watch.label && `label ${watch.label}`,
        watch.assigned && "assigned to you",
        watch.events.includes("ci") && `CI on ${watch.branch}`,
    ].filter(Boolean);

    return html`<div class="hook">
        <div class="hook-head">
            <strong class="grow">${watch.repo}</strong>
            <span class="muted small">
                to ${watch.pip ? "PiP" : html`<a href=${`/s/${watch.target}`} onClick=${open}>${watch.targetTitle}</a>`}
            </span>
        </div>
        <div class="muted small">${watch.events.join(", ")}${narrowed.length > 0 ? ` · ${narrowed.join(", ")}` : ""}</div>
        ${watch.instructions && html`<div class="hook-text">${watch.instructions}</div>`}
        <div class="hook-actions">
            <span class="muted small grow">
                ${watch.count === 0 ? "nothing sent yet" : `${watch.count} sent, last ${formatWhen(watch.lastNewsAt)}`}${watch.note ? ` · ${watch.errors > 0 ? "last look failed" : "waiting"}: ${watch.note}` : ""}
            </span>
            <button class="button small ghost" onClick=${onRemove}>Remove</button>
        </div>
        <label class="check">
            <input type="checkbox" checked=${watch.anyone === true} onChange=${onAnyone} />
            From anyone, not only the repository's people
        </label>
    </div>`;
}

/** The person's webhooks (every one, for the owner), and a form to make one for this session or for PiP. */
export function HooksSheet() {
    const { view, me } = store.state;
    const here =
        view.conversation?.kind === "session" && !view.conversation.pip ? view.conversation : null;
    const [list, setList] = useState(null);
    const [name, setName] = useState("");
    const [instructions, setInstructions] = useState("");
    const [target, setTarget] = useState(here ? "here" : "pip");
    const [github, setGithub] = useState(true);
    const [anyone, setAnyone] = useState(false);
    const [making, setMaking] = useState(false);
    const makingNow = useRef(false);
    const [fresh, setFresh] = useState(null);
    const [confirming, setConfirming] = useState(null);
    const steer = true;
    const heading = useRef(null);
    const toHeading = () =>
        requestAnimationFrame(() => {
            if (focusLost()) {
                heading.current?.focus();
            }
        });
    const load = () => attempt(async () => setList(await api("hooks")));
    const targets = [here && ["here", "This session"], pipAvailable() && ["pip", "PiP"]].filter(
        Boolean,
    );

    useEffect(() => void load(), []);

    // One hook per tap: a second tap while the first is on its way would make another, with its own secret.
    const make = () => {
        if (makingNow.current) {
            return;
        }

        makingNow.current = true;
        setMaking(true);
        attempt(async () => {
            const hook = await api("hooks", {
                target: target === "pip" ? "pip" : here.id,
                name: name.trim(),
                instructions: instructions.trim(),
                signed: github,
                anyone: github && anyone,
            });

            setName("");
            setInstructions("");
            setAnyone(false);
            setFresh(hook.id);
            await load();
        }).finally(() => {
            makingNow.current = false;
            setMaking(false);
        });
    };

    const remove = (hook) =>
        setConfirming({
            title: `Remove “${hook.name}”?`,
            text: "Posts to its address stop reaching Pi.",
            yes: "Remove",
            danger: true,
            onYes: async () => {
                setConfirming(null);
                await attempt(async () => {
                    await api(`hooks/${encodeURIComponent(hook.id)}/remove`, {});
                    await load();
                    toHeading();
                });
            },
        });

    const rotate = (hook) => {
        const where = hook.signed
            ? "Paste the new one into GitHub's Secret for it."
            : "Give the new address to whatever posts to it.";

        setConfirming({
            title: `Rotate secret for “${hook.name}”?`,
            text: `Posts with the old secret stop getting in. ${where}`,
            yes: "Rotate",
            danger: true,
            onYes: async () => {
                setConfirming(null);
                await attempt(async () => {
                    await api(`hooks/${encodeURIComponent(hook.id)}/rotate`, {});
                    setFresh(hook.id);
                    await load();
                });
            },
        });
    };

    const unwatch = (watch) =>
        setConfirming({
            title: `Stop watching ${watch.repo}?`,
            text: "Nothing more comes from it.",
            yes: "Stop watching",
            danger: true,
            onYes: async () => {
                setConfirming(null);
                await attempt(async () => {
                    await api(`repo-watches/${encodeURIComponent(watch.id)}/remove`, {});
                    await load();
                    toHeading();
                });
            },
        });

    const setWatchAnyone = (watch, event) => {
        const on = event.currentTarget.checked;

        if (!on) {
            attempt(() =>
                api(`repo-watches/${encodeURIComponent(watch.id)}/anyone`, { anyone: false }),
            ).finally(load);

            return;
        }

        event.currentTarget.checked = false;
        setConfirming({
            title: `Allow anyone on ${watch.repo}?`,
            text: `Let anyone's issues and PRs on ${watch.repo} reach ${watch.pip ? "PiP" : "Pi"}? Strangers' words then come with your instructions.`,
            yes: "Allow",
            no: "Cancel",
            danger: true,
            onYes: async () => {
                setConfirming(null);
                await attempt(() =>
                    api(`repo-watches/${encodeURIComponent(watch.id)}/anyone`, { anyone: true }),
                ).finally(load);
            },
        });
    };

    return html`<${Sheet}
        title="Webhooks and watches"
        onClose=${closeSheet}
        wide=${true}
        size="list"
    >
        ${
            steer &&
            targets.length > 0 &&
            html`<div class="hook-form">
                <div class="field">
                    <div class="label">Name</div>
                    <input
                        aria-label="Name"
                        placeholder="Deploys"
                        maxlength="60"
                        value=${name}
                        onInput=${(event) => setName(event.currentTarget.value)}
                    />
                </div>
                <div class="field">
                    <div class="label">What Pi should do with each post</div>
                    <textarea
                        aria-label="What Pi should do with each post"
                        rows="3"
                        maxlength="2000"
                        placeholder="When a deploy fails, find out why and fix it. Ignore the ones that pass."
                        value=${instructions}
                        onInput=${(event) => setInstructions(event.currentTarget.value)}
                    ></textarea>
                </div>
                <div class="field">
                    <div class="label">Posted by</div>
                    <${Segmented}
                        label="Posted by"
                        value=${github}
                        options={[
                            [true, "GitHub"],
                            [false, "Another service"],
                        ]}
                        onChange=${setGithub}
                    />
                    <div class="muted small">
                        ${github ? "Signed with a separate secret." : "Secret is in the URL; anyone with it can message Pi as you."}
                    </div>
                </div>
                ${
                    github &&
                    html`<label class="check">
                        <input
                            type="checkbox"
                            checked=${anyone}
                            onChange=${(event) => setAnyone(event.currentTarget.checked)}
                        />
                        Allow posts from anyone outside the repository
                    </label>
                    <div class="muted small">
                        ${anyone ? "Issues, PRs, and comments from strangers on GitHub can reach Pi." : "Off: only repository writers can trigger this (requires gh push access)."}
                    </div>`
                }
                ${
                    targets.length > 1 &&
                    html`<div class="field">
                        <div class="label">Sends to</div>
                        <${Segmented}
                            label="Sends to"
                            value=${target}
                            options=${targets}
                            onChange=${setTarget}
                        />
                    </div>`
                }
                <button
                    class="button primary wide"
                    disabled=${name.trim() === "" || making}
                    onClick=${make}
                >
                    Make webhook
                </button>
            </div>`
        }
        ${list === null && html`<p class="muted">Loading…</p>`}
        ${
            list?.repoWatches?.length > 0 &&
            html`<div class="group">
                <div class="group-title">Repositories watched</div>
                ${list.repoWatches.map(
                    (watch) =>
                        html`<${WatchRow}
                            key=${watch.id}
                            watch=${watch}
                            onRemove=${() => unwatch(watch)}
                            onAnyone=${(event) => setWatchAnyone(watch, event)}
                        />`,
                )}
            </div>`
        }
        ${
            confirming &&
            html`<${Confirm}
                title=${confirming.title}
                text=${confirming.text}
                yes=${confirming.yes}
                no=${confirming.no}
                danger=${confirming.danger}
                onYes=${confirming.onYes}
                onNo=${() => setConfirming(null)}
            />`
        }
        ${list && html`<div class="group-title" tabindex="-1" ref=${heading}>Webhooks</div>`}
        ${list?.hooks.length === 0 && html`<p class="muted">No webhooks yet.</p>`}
        ${list?.hooks.map(
            (hook) => html`<${HookRow}
                key=${hook.id}
                hook=${hook}
                base=${list.base}
                fresh=${hook.id === fresh}
                editable=${steer}
                onSaved=${(updated) =>
                    setList((current) => ({
                        ...current,
                        hooks: current.hooks.map((each) =>
                            each.id === updated.id ? { ...each, ...updated } : each,
                        ),
                    }))}
                onRemove=${() => remove(hook)}
                onRotate=${() => rotate(hook)}
            />`,
        )}
        ${
            list &&
            html`<p class="muted small">To watch a repository without a webhook URL, ask PiP.</p>
                ${
                    !list.base &&
                    html`<p class="muted small">
                        Webhook URLs use ${location.origin} and must be reachable externally.
                    </p>`
                }`
        }
    <//>`;
}
