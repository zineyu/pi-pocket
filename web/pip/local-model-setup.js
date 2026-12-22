import { Confirm } from "../composer/model-confirm.js";

/** Sets the iOS audio session type (Safari 16.4 and later); does nothing elsewhere. */
export function setAudioSession(type) {
    try {
        if (navigator.audioSession && navigator.audioSession.type !== type) {
            navigator.audioSession.type = type;
        }
    } catch {
        // Not supported here.
    }
}

/**
 * Shared status subscription, capability registration, and setup sheet for local-model extensions
 * (Hush and Pippen voice).
 */
export function registerLocalModelExtension(pocket, config) {
    const { html, useEffect, useState } = pocket;
    const owner = pocket.me() != null;
    const listeners = new Set();
    let status = null;
    let added = null;

    const apply = (next) => {
        status = next;

        if (typeof pocket[config.capability] === "function") {
            if (status?.state === "ready" && added === null) {
                added = pocket[config.capability](config.createCapability());
            } else if (status?.state !== "ready" && added !== null) {
                added.remove();
                added = null;
            }
        }

        for (const listener of listeners) {
            listener(status);
        }
    };

    pocket.on("status", apply);
    pocket.api("status").then(apply, () => {});

    if (owner) {
        function Setup() {
            const [shown, setShown] = useState(status);
            const [error, setError] = useState(null);
            const [removing, setRemoving] = useState(null);

            useEffect(() => {
                listeners.add(setShown);

                return () => listeners.delete(setShown);
            }, []);

            const act = (method) => {
                setError(null);

                return pocket
                    .api("setup", method === "POST" ? {} : undefined, { method })
                    .then(apply, (failure) => setError(failure.message));
            };

            if (shown === null) {
                return html`<${pocket.Loader} label=${config.title} />`;
            }

            const { state, detail, updateAvailable, latestVersion, updateError } = shown;
            const asking = removing === shown;
            const pending = removing === "pending";
            const credits =
                typeof config.credits === "function" ? config.credits(shown) : config.credits;

            return html`<div class=${config.setupClass}>
                <p>${config.about}</p>
                <div class="setting">
                    <div class="grow">
                        <div class="small">${config.settingLabel}</div>
                        <div class=${`small ${state === "failed" ? "warn" : "muted"}`}>
                            ${detail}
                        </div>
                    </div>
                    ${
                        state === "installing" || state === "missing" || state === "failed"
                            ? html`<button
                                  class="button small primary"
                                  aria-disabled=${state === "installing"}
                                  onClick=${() => state !== "installing" && act("POST")}
                              >
                                  ${
                                      state === "installing"
                                          ? "Setting up…"
                                          : state === "failed"
                                            ? "Try again"
                                            : "Set up"
                                  }
                              </button>`
                            : state === "ready"
                              ? html`<div class=${config.actionsClass}>
                                    ${
                                        updateAvailable &&
                                        html`<button
                                            class="button small primary"
                                            disabled=${asking || pending}
                                            onClick=${() => act("POST")}
                                        >
                                            ${
                                                latestVersion
                                                    ? `Update to v${latestVersion}`
                                                    : "Update model"
                                            }
                                        </button>`
                                    }
                                    <button
                                        type="button"
                                        class="button small"
                                        disabled=${pending}
                                        aria-expanded=${asking}
                                        onClick=${() => setRemoving(asking ? null : shown)}
                                    >
                                        Remove
                                    </button>
                                </div>`
                              : null
                    }
                </div>
                ${
                    asking &&
                    html`<${Confirm}
                        title=${config.removeTitle}
                        text=${config.removeText}
                        yes="Remove"
                        onNo=${() => setRemoving(null)}
                        onYes=${() => {
                            setRemoving("pending");
                            act("DELETE").finally(() => setRemoving(null));
                        }}
                    />`
                }
                ${
                    (error || updateError) &&
                    html`<div class="error-box small">
                        ${error || `Update failed: ${updateError}`}
                    </div>`
                }
                ${
                    typeof pocket[config.capability] !== "function" &&
                    html`<div class="error-box small">${config.unsupportedCapability}</div>`
                }
                <details class="models-credit">
                    <summary>Credits and licence</summary>
                    <p class="muted">${credits}</p>
                </details>
            </div>`;
        }

        pocket.style("style.css");
        pocket.sheet({ id: "setup", title: config.title, component: Setup, size: "form" });
        pocket.menu({
            id: config.menuId,
            label: config.menuLabel,
            hint: config.menuHint,
            sheet: "setup",
        });
    }

    return { getStatus: () => status };
}
