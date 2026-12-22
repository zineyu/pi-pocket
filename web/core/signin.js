// The sign-in screen, for a browser that is not signed in.

import { useState } from "preact/hooks";
import { html } from "./ui.js";

export function SignIn() {
    const [value, setValue] = useState("");

    const go = () => {
        const text = value.trim();

        if (!text) {
            return;
        }

        try {
            const url = new URL(text, location.origin);

            if (url.searchParams.has("token")) {
                location.href = `${url.pathname}${url.search}`;

                return;
            }
        } catch {
            // not a URL
        }

        location.href = `/login?token=${encodeURIComponent(text)}`;
    };

    const onSubmit = (event) => {
        event.preventDefault();
        go();
    };

    return html`<div class="signin" data-part="sign-in">
        <div class="pi big">π</div>
        <h1>Pi Pocket</h1>
        <p class="muted">
            Use the startup sign-in link or your owner token.
        </p>
        <form class="row" onSubmit=${onSubmit}>
            <input
                value=${value}
                placeholder="Sign-in link or token"
                aria-label="Sign-in link or token"
                enterkeyhint="go"
                autocapitalize="none"
                autocorrect="off"
                autocomplete="off"
                spellcheck=${false}
                onInput=${(event) => setValue(event.currentTarget.value)}
            />
            <button class="button primary" type="submit" disabled=${!value.trim()}>Sign in</button>
        </form>
    </div>`;
}
