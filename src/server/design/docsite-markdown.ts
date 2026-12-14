// Project text is escaped by marked's renderer overrides: only safe https links and page anchors keep markup.
import { Marked, Renderer } from "marked";

export function escapeHtml(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function slugify(text: string): string {
    return (
        text
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 60) || "section"
    );
}

function safeHref(url: string): string | undefined {
    const text = url.trim();

    if (/^https:\/\/[^\s"'<>]+$/i.test(text) || /^#[\w-]+$/.test(text)) {
        return text;
    }

    return undefined;
}

function docRenderer(): Renderer {
    const renderer = new Renderer();

    renderer.code = ({ text }) => `<pre><code>${escapeHtml(text)}</code></pre>`;

    renderer.heading = function heading({ tokens, depth }) {
        const level = Math.min(6, depth + 2);
        const plain = tokens.map((token) => token.raw).join("");

        return `<h${level} id="g-${slugify(plain)}">${this.parser.parseInline(tokens)}</h${level}>`;
    };

    renderer.html = ({ text }) => escapeHtml(text);
    renderer.image = ({ text }) => escapeHtml(text);

    renderer.link = function link({ href, tokens }) {
        const label = this.parser.parseInline(tokens);
        const safe = safeHref(href);

        if (safe === undefined) {
            return label;
        }

        return `<a href="${escapeHtml(safe)}"${safe.startsWith("#") ? "" : ' target="_blank" rel="noopener noreferrer"'}>${label}</a>`;
    };

    renderer.table = function table(token) {
        return `<div class="table-wrap">${Renderer.prototype.table.call(this, token)}</div>`;
    };

    return renderer;
}

const docs = new Marked({ gfm: true, breaks: false });

docs.use({ renderer: docRenderer() });

/** The HTML of a Markdown text, bounded to `maxBytes` of input. */
export function renderMarkdown(source: string, maxBytes = 16_384): string {
    return docs.parse(source.slice(0, maxBytes).replace(/\r\n?/g, "\n"), { async: false });
}

export function plural(count: number, one: string, many = `${one}s`): string {
    return `${count} ${count === 1 ? one : many}`;
}
