import { createMemo } from "solid-js";
import { renderMarkdown } from "../../lib/markdown";

export interface MarkdownContentProps {
    text: string;
    class?: string;
}

export function MarkdownContent(props: MarkdownContentProps) {
    const html = createMemo(() => renderMarkdown(props.text));

    const handleClick = (event: MouseEvent) => {
        const target = event.target;

        if (!(target instanceof Element)) {
            return;
        }

        const button = target.closest<HTMLButtonElement>("button[data-copy-code]");

        if (!button) {
            return;
        }

        const code = button.closest(".code-block")?.querySelector("pre code")?.textContent ?? "";

        if (!navigator.clipboard) {
            return;
        }

        const previous = button.textContent ?? "Copy";

        void navigator.clipboard
            .writeText(code)
            .then(() => {
                button.textContent = "Copied";

                window.setTimeout(() => {
                    button.textContent = previous;
                }, 1500);
            })
            .catch(() => {});
    };

    return <div class={`markdown ${props.class ?? ""}`} onClick={handleClick} innerHTML={html()} />;
}
