import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { Marked, type Tokens } from "marked";

function escapeHtml(text: string): string {
    return text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");
}

function highlightCode(
    text: string,
    rawLanguage: string | undefined,
): { html: string; language: string } {
    const language = rawLanguage?.trim().split(/\s+/)[0]?.toLowerCase() ?? "";

    if (language && hljs.getLanguage(language)) {
        return {
            html: hljs.highlight(text, { language }).value,
            language,
        };
    }

    return { html: escapeHtml(text), language };
}

const marked = new Marked({
    gfm: true,
    breaks: true,
    renderer: {
        code(token: Tokens.Code) {
            const { html, language } = highlightCode(token.text, token.lang);
            const languageAttr = language ? ` language-${escapeHtml(language)}` : "";

            return (
                `<div class="code-block">` +
                `<div class="code-block-header">` +
                `<span>${escapeHtml(language || "text")}</span>` +
                `<button type="button" data-copy-code="true">Copy</button>` +
                `</div>` +
                `<pre><code class="hljs${languageAttr}">${html}</code></pre>` +
                `</div>`
            );
        },
    },
});

/** Render Markdown to HTML, highlighting code and stripping unsafe markup with DOMPurify. */
export function renderMarkdown(source: string): string {
    const html = marked.parse(source, { async: false });

    return DOMPurify.sanitize(typeof html === "string" ? html : "");
}
