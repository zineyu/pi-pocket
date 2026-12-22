// Artifacts and images, each in a viewer of its own; and sharing an artifact to anyone with a link.
import { useContext, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useArtifactBridge } from "../panels/artifact-bridge.js";
import { api, attempt, closeSheet, notify, openSheet, store } from "../core/store.js";
import { modeOf, paletteOf, themeVars } from "../core/theme.js";
import { formatBytes, html, Icon, Sheet, SheetBack, SheetInfo, timeAgo } from "../core/ui.js";

/**
 * The app's theme for a Markdown artifact's page, in its address: in its sandbox, the page cannot see the app's look,
 * and would otherwise take the browser's light or dark (`src/server/http/artifacts.ts`).
 */
function themeQuery() {
    const palette = paletteOf();
    const vars = themeVars(palette);
    const hex = (name) => vars[name].replace(/^#/, "");

    return `?${new URLSearchParams({
        mode: modeOf(palette),
        bg: hex("--o-bg"),
        fg: hex("--o-fg"),
        text: hex("--o-fg-bright"),
        accent: hex("--o-accent"),
        code: hex("--o-bg-dark"),
    })}`;
}

const mayDelete = (me) => me != null;

/** Resolves true when it is gone. */
export function deleteArtifact(conversationId, artifact) {
    const count = artifact.versions.length;
    const what =
        count > 1 ? `“${artifact.title}” and all ${count} versions` : `“${artifact.title}”`;

    if (
        !confirm(
            `Delete ${what}? Its links and its cards in replies stop working. Pi's own messages that made it still hold the text Pi sent. This cannot be undone.`,
        )
    ) {
        return Promise.resolve(false);
    }

    return attempt(async () => {
        await api(`c/${conversationId}/artifacts/${encodeURIComponent(artifact.id)}`, undefined, {
            method: "DELETE",
        });
        notify("info", `Deleted ${artifact.title}.`);

        return true;
    }).then((done) => done === true);
}

export function ArtifactsSheet() {
    const { artifacts, conversation } = store.state.view;
    const canDelete = mayDelete(store.state.me);
    const items = [...artifacts].sort(
        (a, b) => (b.versions.at(-1)?.createdAt ?? 0) - (a.versions.at(-1)?.createdAt ?? 0),
    );

    return html`<${Sheet} title="Artifacts" onClose=${closeSheet} wide=${true} size="list">
        ${
            items.length === 0 &&
            html`<p class="muted">
                No artifacts yet. Ask Pi to create a chart, demo, or page.
            </p>`
        }
        <div class="artifact-grid">
            ${items.map((artifact) =>
                [...artifact.versions].reverse().map(
                    (version) => html`<div class="artifact-tile">
                        <button
                            class="artifact-card dialog-row"
                            onClick=${() => openSheet({ type: "viewer", id: artifact.id, version: version.version })}
                        >
                            <span class="artifact-cover" aria-hidden="true">
                                <${Icon} name="file" size=${28} />
                                <span>${artifact.type}</span>
                            </span>
                            <span class="artifact-info">
                                <span class="artifact-name">${artifact.title}</span>
                                <span class="muted small mono">${artifact.id}</span>
                                <span class="muted small mono">
                                    ${artifact.type} v${version.version} · ${formatBytes(version.size)} · ${timeAgo(version.createdAt)}
                                </span>
                            </span>
                        </button>
                        ${
                            canDelete &&
                            html`<button
                                class="icon-button artifact-delete"
                                title="Delete this artifact"
                                aria-label=${`Delete ${artifact.title}`}
                                onClick=${() => deleteArtifact(conversation.id, artifact)}
                            >
                                <${Icon} name="trash" size=${16} />
                            </button>`
                        }
                    </div>`,
                ),
            )}
        </div>
    <//>`;
}

function useViewer() {
    const ref = useRef(null);
    const { navigationTrail, closing } = useContext(SheetInfo) ?? {};
    const back = useContext(SheetBack);

    useLayoutEffect(() => {
        const box = ref.current;
        const covered = () => store.state.launcher || store.state.auth;
        let displaced = null;

        // Focus that moves behind it comes back; a layer after it (the launcher, PiP, a notice) keeps its own.
        const keepFocus = ({ target }) => {
            if (
                !covered() &&
                box.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_PRECEDING
            ) {
                displaced = target;
                box.focus({ preventScroll: true });
            }
        };

        const escape = (event) => {
            if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                event.isComposing ||
                event.keyCode === 229 ||
                covered()
            ) {
                return;
            }

            event.preventDefault();
            (navigationTrail && back ? back : closeSheet)();
        };

        if (closing) {
            return;
        }

        if (!box.contains(document.activeElement)) {
            box.focus({ preventScroll: true });
        }

        document.addEventListener("focusin", keepFocus);
        addEventListener("keydown", escape);

        return () => {
            document.removeEventListener("focusin", keepFocus);
            removeEventListener("keydown", escape);

            const now = document.activeElement;

            // Closed with no opener to go back to (a session that All artifacts opened): its message box gets it.
            if (
                !store.state.sheet &&
                displaced?.isConnected &&
                (now === document.body || box.contains(now)) &&
                !matchMedia("(pointer: coarse)").matches
            ) {
                displaced.focus({ preventScroll: true });
            }
        };
    }, [navigationTrail, closing, back]);

    return ref;
}

// Tab out of the page's frame lands here, not on the app behind: it goes round to the first control. Shift+Tab from
// the first control (the shared Tab loop) lands here too, and goes to the frame.
function wrapFocus(event) {
    const stops = [
        ...event.currentTarget.parentElement.querySelectorAll("a[href], button, select, iframe"),
    ].filter((each) => !each.disabled && each.getClientRects().length > 0);

    (event.relatedTarget === stops[0] ? stops.at(-1) : stops[0])?.focus({ preventScroll: true });
}

export function ArtifactViewer({ id, version }) {
    const { view, me } = store.state;
    const viewer = useViewer();
    const artifact = view.artifacts.find((each) => each.id === id);
    const frame = useRef(null);

    // What its page may ask: a follow-up in the message box, and its own saved state (`artifact-bridge.js`). Only an HTML
    // page has the bridge: a Markdown or SVG page has no script of the app's to open the line.
    useArtifactBridge(frame, {
        artifact: id,
        source: `the artifact “${artifact?.title ?? id}”`,
        enabled: artifact?.type === "html",
    });
    const [shown, setShown] = useState(version ?? artifact?.versions.at(-1)?.version);
    const [nonce, setNonce] = useState(0);
    const latest = artifact?.versions.at(-1)?.version;
    const theme = artifact?.type === "markdown" ? themeQuery() : "";
    const src = `/a/${view.conversation.id}/${encodeURIComponent(id)}/${shown ?? "latest"}${theme}`;
    const downloadHref = `/api/c/${view.conversation.id}/artifacts/${encodeURIComponent(id)}/download${shown !== undefined ? `?version=${shown}` : ""}`;
    // Not in the session, and listed as deleted: someone deleted it.
    const deleted = artifact === undefined && Object.hasOwn(view.artifactsEnded ?? {}, id);

    const remove = () =>
        deleteArtifact(view.conversation.id, artifact).then((done) => done && closeSheet());

    return html`<div
        class="viewer"
        ref=${viewer}
        role="dialog"
        aria-modal="true"
        aria-label=${artifact?.title ?? id}
        tabindex="-1"
    >
        <header class="viewer-head">
            <div class="viewer-title">
                <strong>${artifact?.title ?? id}</strong>
                <span class="muted small">
                    ${artifact?.type ?? ""} · version ${shown}
                    ${latest && shown !== latest ? html` · <button class="link" onClick=${() => setShown(latest)}>latest is v${latest}</button>` : ""}
                </span>
            </div>
            ${
                artifact &&
                artifact.versions.length > 1 &&
                html`<select
                    aria-label="Version"
                    value=${shown}
                    onChange=${(event) => setShown(Number(event.currentTarget.value))}
                >
                    ${[...artifact.versions]
                        .reverse()
                        .map(
                            (each) => html`<option value=${each.version}>v${each.version}</option>`,
                        )}
                </select>`
            }
            <button class="icon-button" title="Reload" onClick=${() => setNonce(nonce + 1)}>
                ↻
            </button>
            <div class="viewer-actions">
                ${
                    artifact &&
                    me != null &&
                    html`<a
                        class="button small"
                        href=${downloadHref}
                        download
                        title="Download this artifact"
                    >
                        Download
                    </a>`
                }
                <a class="button small" href=${src} target="_blank" rel="noopener">Open tab</a>
                ${
                    mayDelete(me) &&
                    artifact &&
                    html`<button
                        class="icon-button danger"
                        title="Delete this artifact"
                        aria-label="Delete this artifact"
                        onClick=${remove}
                    >
                        <${Icon} name="trash" />
                    </button>`
                }
            </div>
            <button class="icon-button viewer-close" onClick=${closeSheet} aria-label="Close">
                <${Icon} name="close" />
            </button>
        </header>
        ${
            deleted
                ? html`<p class="muted viewer-gone">This artifact was deleted.</p>`
                : html`<iframe
                      ref=${frame}
                      key=${`${src}#${nonce}`}
                      src=${src}
                      sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads"
                      allow="fullscreen; clipboard-write; accelerometer; gyroscope"
                      title=${artifact?.title ?? id}
                  ></iframe>`
        }
        <span tabindex="0" aria-hidden="true" onFocus=${wrapFocus}></span>
    </div>`;
}

/** An image full screen. Tap anywhere to close; Open shows it in its own tab to zoom, save, or share. */
export function ImageViewer({ src, alt }) {
    const viewer = useViewer();

    return html`<div
        class="lightbox"
        ref=${viewer}
        tabindex="-1"
        role="dialog"
        aria-modal="true"
        aria-label=${alt || "Image"}
        onClick=${closeSheet}
    >
        <img src=${src} alt=${alt ?? ""} />
        <div class="lightbox-bar" onClick=${(event) => event.stopPropagation()}>
            <span class="lightbox-title">${alt ?? ""}</span>
            <a class="button small" href=${src} target="_blank" rel="noopener">Open</a>
            <button class="icon-button" onClick=${closeSheet} aria-label="Close">
                <${Icon} name="close" />
            </button>
        </div>
    </div>`;
}
