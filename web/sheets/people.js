// Signing another device in as the owner: a short-lived invite link and code.
import { useEffect, useRef, useState } from "preact/hooks";
import { api, attempt, closeSheet, notify, store } from "../store.js";
import { copyText, html, Loader, Sheet } from "../ui.js";

const OWNER_WARNING =
    "This link signs a device in as you: it can do everything the owner can, in every session and on this " +
    "machine. Open it only on your own device. Single-use, expires in 15 min.";

/** End an invite nobody will see: one the sheet stopped showing, or one that answered too late to show. */
const cancelInvite = (invite) => {
    if (invite?.code !== undefined) {
        // Sent even when the page goes (a reload, a web file edited), so it is never left live and unseen.
        fetch("/api/invite/cancel", {
            method: "POST",
            keepalive: true,
            headers: { "X-Pocket": "1", "content-type": "application/json" },
            body: JSON.stringify({ code: invite.code }),
        }).catch(() => {});
    }
};

export function InviteSheet() {
    const [made, setMade] = useState(null);
    // The newest invite could not be made: the sheet offers to try again rather than wait for ever.
    const [failed, setFailed] = useState(false);
    // Only the newest invite shows: one asked for before a change, answering late, must not stand for a new one.
    const latest = useRef(0);
    // The invite the sheet last showed: closing the sheet ends it.
    const shown = useRef(null);
    // Closed (gone, or still sliding away): nothing more is made, and what was being made ends when it answers.
    const mounted = useRef(true);
    const codeBlock = useRef(null);
    const open = () => mounted.current && store.state.sheet?.type === "invite";
    const create = ({ replacing = false } = {}) =>
        attempt(async () => {
            if (!open()) {
                return;
            }

            const ticket = ++latest.current;

            if (replacing) {
                cancelInvite(shown.current);
                shown.current = null;
            }

            setMade(null);
            setFailed(false);
            let answer;

            try {
                answer = await api("invite", { role: "owner" });
            } catch (error) {
                if (ticket === latest.current) {
                    setFailed(true);
                }

                throw error;
            }

            if (ticket !== latest.current || !open()) {
                cancelInvite(answer);

                return;
            }

            shown.current = answer;
            setMade(answer);
        });

    useEffect(() => {
        create({ replacing: true });
    }, []);
    useEffect(
        () => () => {
            mounted.current = false;
            cancelInvite(shown.current);
        },
        [],
    );

    const invite = made;

    useEffect(() => {
        if (invite?.code) {
            codeBlock.current?.scrollIntoView({
                block: "nearest",
                behavior: document.documentElement.dataset.motion === "reduced" ? "auto" : "smooth",
            });
        }
    }, [invite?.code]);

    return html`<${Sheet} title="Sign in another device" onClose=${closeSheet} size="form">
        <div class="error-box" role="note">
            <b>Full owner control.</b> ${OWNER_WARNING}
        </div>
        ${
            invite?.access?.url &&
            html`<p class="muted small">Other devices connect through ${invite.access.label}.</p>`
        }
        ${
            invite
                ? html`<div class="invite">
                    ${
                        invite.local &&
                        html`<div class="error-box">
                            This link only works on this device. To let other devices in, press <span class="mono">a</span> in the Pi Pocket terminal (or start it with <span class="mono">--access</span>) and pick Local network, Cloudflare Tunnel, or Tailscale. Then make a new invite.
                        </div>`
                    }
                    <div class="invite-details">
                    <div class="qr" dangerouslySetInnerHTML=${{ __html: invite.svg }}></div>
                    <p class="invite-ready" role="status">
                        ${"Invite ready, code " + invite.code.split("").join(" ") + ". Copy is below."}
                    </p>
                    <div class="invite-code" ref=${codeBlock}>
                        <div class="invite-code-head">
                            <span>Invite code</span>
                            <button
                                class="link small invite-code-copy"
                                aria-label="Copy the invite code"
                                onClick=${() =>
                                    copyText(invite.code).then(
                                        () => notify("info", "Code copied."),
                                        () => notify("error", "Could not copy."),
                                    )}
                            >
                                Copy
                            </button>
                        </div>
                        <div
                            class="invite-code-value"
                            aria-label=${"Invite code " + invite.code.split("").join(" ")}
                        >
                            <span>${invite.code.slice(0, 5)}</span>
                            <span>${invite.code.slice(5)}</span>
                        </div>
                        <div class="muted small">Enter on the sign-in screen.</div>
                    </div>
                    </div>
                    <div class="row">
                        <input
                            class="mono"
                            readonly
                            aria-label="Invite link"
                            value=${invite.url}
                            onFocus=${(event) => event.currentTarget.select()}
                        />
                        <button
                            class="button"
                            onClick=${() =>
                                copyText(invite.url).then(
                                    () => notify("info", "Link copied."),
                                    () => notify("error", "Could not copy."),
                                )}
                        >
                            Copy
                        </button>
                    </div>
                    ${
                        invite.alternatives?.length > 0 &&
                        html`<div class="muted small">
                            Also reachable at:
                            ${invite.alternatives.map(
                                (url) => html`<span class="invite-alternative">
                                    <span class="mono">${url}</span>
                                    <button
                                        class="link small"
                                        aria-label=${"Copy " + url}
                                        onClick=${() =>
                                            copyText(url).then(
                                                () => notify("info", "Link copied."),
                                                () => notify("error", "Could not copy."),
                                            )}
                                    >
                                        Copy
                                    </button>
                                </span>`,
                            )}
                        </div>`
                    }
                </div>`
                : failed
                  ? html`<p class="muted small">No invite was made. Try again with New invite.</p>`
                  : html`<${Loader} label="Making an invite" />`
        }
        <div class="row dialog-bar">
            <button
                class="button wide"
                aria-disabled=${!invite && !failed ? "true" : null}
                onClick=${() => (invite || failed) && create()}
            >
                New invite
            </button>
        </div>
    <//>`;
}
