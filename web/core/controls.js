// Shared interactive UI controls for sheets and settings panels (`Segmented`, `SettingRow`, `ErrorBanner`, `Confirm`).
import { useId, useLayoutEffect, useRef } from "preact/hooks";
import { useBack } from "./back.js";
import { focusLost, html } from "./primitives.js";

/** A horizontal segmented picker rendered as a labelled group of toggle buttons. */
export function Segmented({ label, value, options, onChange, className = "", disabled = false }) {
    return html`<div
        class=${className ? `segmented ${className}` : "segmented"}
        role="group"
        aria-label=${label}
    >
        ${options.map((entry) => {
            const option = Array.isArray(entry) ? { value: entry[0], label: entry[1] } : entry;
            const active = Object.is(value, option.value);
            const optionDisabled = Boolean(disabled || option.disabled);

            return html`<button
                key=${String(option.value)}
                type="button"
                class=${active ? "on" : ""}
                aria-pressed=${active}
                disabled=${optionDisabled}
                title=${option.title}
                onClick=${(event) => !active && !optionDisabled && onChange(option.value, event)}
            >
                ${option.label}
            </button>`;
        })}
    </div>`;
}

/** A settings row with a title, optional detail line, and trailing control children. */
export function SettingRow({ title, detail, children, className = "" }) {
    return html`<div class=${className ? `setting-row ${className}` : "setting-row"}>
        <div class="setting-text">
            <span>${title}</span>
            ${detail && html`<span>${detail}</span>`}
        </div>
        ${children}
    </div>`;
}

/** An inline alert banner displaying an error message with an optional Retry action. */
export function ErrorBanner({
    error,
    onRetry,
    retryLabel = "Retry",
    compact = true,
    className = "",
}) {
    if (!error) {
        return null;
    }

    const message = typeof error === "string" ? error : (error?.message ?? String(error));
    const classes = ["error-box", compact ? "small" : "", className].filter(Boolean).join(" ");

    return html`<div class=${classes} role="alert">
        ${message}
        ${onRetry && html` <button type="button" class="link" onClick=${onRetry}>${retryLabel}</button>`}
    </div>`;
}

/** An inline confirmation dialog with focus management, Escape/back dismissal, and double-click guarding. */
export function Confirm({ text, title, yes, no = "Keep it", danger = true, onYes, onNo }) {
    const ref = useRef(null);
    const description = useId();
    const pending = useRef(false);

    useBack(true, onNo);

    useLayoutEffect(() => {
        const trigger = document.activeElement;
        const sheet = ref.current?.closest(".sheet");

        ref.current?.focus();

        return () =>
            requestAnimationFrame(() => {
                if (focusLost()) {
                    trigger?.focus();
                }

                if (focusLost()) {
                    sheet?.focus();
                }
            });
    }, []);

    return html`<div
        class="models-confirm"
        role="alertdialog"
        aria-label=${title}
        aria-describedby=${description}
        onKeyDown=${(event) => {
            if (event.key === "Escape" && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                onNo();
            }
        }}
    >
        <strong>${title}</strong>
        <span id=${description}>${text}</span>
        <div class="models-confirm-actions">
            <button type="button" class="button small" ref=${ref} onClick=${onNo}>
                ${no}
            </button>
            <button
                type="button"
                class=${danger ? "button small danger" : "button small"}
                onClick=${async () => {
                    if (pending.current) {
                        return;
                    }

                    pending.current = true;

                    try {
                        await onYes();
                    } finally {
                        pending.current = false;
                    }
                }}
            >
                ${yes}
            </button>
        </div>
    </div>`;
}
