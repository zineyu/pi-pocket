// Markdown rendering, DOMPurify sanitization, code folding, file link handling, and delegated document listeners.

import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useRef } from "preact/hooks";
import { highlight, langOf } from "../transcript/highlight.js";
import { blockMath, inlineMath } from "../transcript/math.js";
import { fenceFor, markdownRevision, mathOn, mountMath } from "../transcript/markdown-ext.js";
import { actions, filesShown, notify, openSheet, store } from "./store.js";
import { APPLE, currentConversation, html, imageSource } from "./primitives.js";
import { COLOR_LIMIT, copyText } from "./format.js";

// ─── Markdown ──────────────────────────────────────────────────────────────────

// Line breaks are each `Markdown`'s to choose (`breaks`).
marked.setOptions({ gfm: true });

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Text as HTML that shows it as written. */
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ESCAPES[char]);

/** A fence's language as it may be kept: a short name of safe characters, or nothing. */
const FENCE_NAME = /^[\w+#.-]{1,24}$/;

// Markers are unpredictable and exist only for one parse, so reply HTML cannot impersonate math.
let mathMarkers = null;

function mathMarker(text, display) {
    const marker = `pocket-math-${[...crypto.getRandomValues(new Uint32Array(4))].join("-")}`;

    mathMarkers?.set(marker, { text, display });

    return `<code>${marker}</code>`;
}

marked.use({
    extensions: [
        {
            name: "pocketBlockMath",
            level: "block",
            // Only `$$` at the start of a line: marked cuts the paragraph there, and joins its parts with a line break.
            start: (src) => {
                const found = mathOn() ? /\n {0,3}\$\$/.exec(src) : null;

                return found === null ? undefined : found.index + 1;
            },
            tokenizer(src) {
                const found = mathOn() && blockMath(src);

                return found ? { type: "pocketBlockMath", ...found } : undefined;
            },
            renderer: (token) => `<p>${mathMarker(token.text, true)}</p>`,
        },
        {
            name: "pocketInlineMath",
            level: "inline",
            start: (src) => (mathOn() ? src.indexOf("$") : undefined),
            tokenizer(src) {
                const found = mathOn() && inlineMath(src);

                return found ? { type: "pocketInlineMath", ...found } : undefined;
            },
            renderer: (token) => mathMarker(token.text, token.display),
        },
    ],
    renderer: {
        // Task list boxes as characters: the sanitizer drops form controls.
        checkbox: ({ checked }) => (checked ? "☑ " : "☐ "),
        // A code block keeps its language as data (the sanitizer drops classes), for colors and a label.
        code({ text, lang, escaped }) {
            const name = (lang ?? "").trim().split(/\s+/)[0];
            const attribute = FENCE_NAME.test(name) ? ` data-lang="${name}"` : "";

            return `<pre${attribute}><code>${escaped ? text : escapeHtml(text)}</code></pre>\n`;
        },
    },
});

/**
 * Replies are untrusted: a file or page Pi read can steer what it writes. No forms or controls, no media that loads by
 * itself, and no style, class, id, or data hooks that could lay a fake screen over the app: a theme styles
 * `[data-part="approval"]`, and a reply must not wear it. A code block's language is the one data attribute kept.
 */
const PURIFY = {
    FORBID_TAGS: [
        "form",
        "input",
        "button",
        "select",
        "textarea",
        "dialog",
        "style",
        "audio",
        "video",
        "source",
        "track",
        "picture",
    ],
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ["data-lang"],
    // `data-path` is the app's own mark for file paths (`sanitize`): a reply may not set it.
    FORBID_ATTR: [
        "style",
        "class",
        "id",
        "srcset",
        "background",
        "poster",
        "action",
        "formaction",
        "data-path",
    ],
    RETURN_DOM_FRAGMENT: true,
};

/**
 * The app's own sanitizer, with its settings read once (`setConfig`): given them on each call, it reads them again for
 * each reply. Its own instance, so what it is set to and its hooks (below) change nothing for an extension's module that
 * imports `dompurify` too.
 */
const purify = DOMPurify(window);

purify.setConfig(PURIFY);

/** Images the app serves for a conversation (files, stored images, artifacts), or inline data. Nothing else loads. */
const localImage = (src) =>
    /^\/api\/c\/\d+\/(file\?|image\/)/.test(src) ||
    /^\/a\/\d+\//.test(src) ||
    /^data:image\//i.test(src);

/** Code blocks longer than this many lines fold to their first lines, once they are written whole. */
const LONG_CODE = 40;

/**
 * What a code block shows besides its code, if anything: `html` (a page, previewed), `svg` (an image), or `diff`. Its
 * fence names it; a page or an image without a name is known by how it starts.
 */
function richKind(name, source) {
    const lang = name.toLowerCase();

    if (lang === "html" || lang === "htm" || lang === "xhtml") {
        return "html";
    }

    if (lang === "diff" || lang === "patch") {
        return "diff";
    }

    if (
        lang === "svg" ||
        ((lang === "xml" || lang === "") && /^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(source))
    ) {
        return "svg";
    }

    if (lang === "" && /^\s*(<!doctype html|<html[\s>])/i.test(source)) {
        return "html";
    }

    return undefined;
}

/** Count lines in a code block, ignoring one trailing newline. */
const lineCount = (text) => text.replace(/\n$/, "").split("\n").length;

/**
 * A code block as the app draws it: a bar with its language (or "text") and a copy button above it, its code colored,
 * and a long one folded. A block that shows something besides its code is marked with its kind for `markdownParts`.
 */
function codeBlock(pre, fold) {
    const source = pre.textContent ?? "";
    const name = FENCE_NAME.test(pre.dataset.lang ?? "") ? pre.dataset.lang : "";
    const lang = langOf(name);
    const code = pre.querySelector("code") ?? pre;
    const wrap = document.createElement("div");
    const copy = document.createElement("button");
    const kind = fenceFor(name) ? "extension" : richKind(name, source);

    // The highlighter's output is the source, escaped, in spans of its own: nothing from the reply becomes markup.
    if (lang && source.length <= COLOR_LIMIT) {
        code.innerHTML = highlight(source, lang);
    }

    wrap.className = "code";
    wrap.dataset.part = "code-block";
    copy.className = "copy";
    copy.type = "button";
    copy.dataset.copy = "";
    copy.textContent = "Copy";
    pre.replaceWith(wrap);

    if (kind) {
        wrap.dataset.kind = kind;
        wrap.dataset.lang = name;
    }

    const head = document.createElement("div");
    const label = document.createElement("span");

    head.className = "code-head";
    head.dataset.part = "code-head";
    label.className = "code-lang";
    label.textContent = name || "text";
    head.append(label, copy);
    wrap.append(head, pre);

    const lines = lineCount(source);

    if (fold && lines > LONG_CODE) {
        const foldTop = document.createElement("button");
        const more = document.createElement("button");

        wrap.classList.add("long");
        foldTop.className = "code-fold";
        foldTop.type = "button";
        foldTop.dataset.more = "";
        foldTop.textContent = "Fold";
        foldTop.hidden = true;
        head.append(foldTop);
        more.className = "code-more";
        more.type = "button";
        more.dataset.more = "";
        more.textContent = `Show all ${lines} lines`;
        wrap.append(more);
    }
}

/**
 * Sanitized HTML, changed only through the DOM afterwards: editing the sanitized string could turn text inside an
 * attribute into markup. An image from another site becomes a link, since its address could carry data out the moment
 * it loads, and code blocks are drawn by `codeBlock` (folded when long, if `fold`). Returns the element holding it.
 */
function sanitize(html, fold) {
    const fragment = purify.sanitize(html);

    // `src/app.ts` in a reply opens the file: inline code that is a path, not code blocks.
    for (const code of fragment.querySelectorAll("code")) {
        const math = mathMarkers?.get(code.textContent ?? "");

        if (math !== undefined && !code.closest("pre")) {
            code.textContent = math.text;
            code.dataset.part = "inline-math";
            code.dataset.lang = math.display ? "math-display" : "math-inline";
            continue;
        }

        // Code in a line of words, for themes; a code block is `code-block`.
        if (!code.closest("pre")) {
            code.dataset.part = "inline-code";
        }

        if (!code.closest("pre, a") && looksLikePath(code.textContent ?? "")) {
            code.dataset.path = code.textContent;
            // Keys open it too (`openFile` below).
            code.tabIndex = 0;
            code.setAttribute("role", "button");
        }
    }

    // Local Markdown links open the same viewer as inline code paths.
    for (const link of fragment.querySelectorAll("a[href]")) {
        const path = linkedPath(link.getAttribute("href") ?? "");

        if (path !== null) {
            link.dataset.path = fromBase(path);
            link.removeAttribute("target");
        }
    }

    for (const pre of fragment.querySelectorAll("pre")) {
        codeBlock(pre, fold);
    }

    for (const image of fragment.querySelectorAll("img")) {
        const src = image.getAttribute("src") ?? "";

        if (localImage(src)) {
            continue;
        }

        const label = `🖼 ${image.getAttribute("alt") || "image"}`;
        let host;

        try {
            host = /^https?:\/\//i.test(src) ? new URL(src).host : undefined;
        } catch {
            host = undefined;
        }

        // Inside a link already, or not a web address: the label alone.
        if (host === undefined || image.closest("a")) {
            image.replaceWith(label);
            continue;
        }

        const link = document.createElement("a");

        link.href = src;
        link.textContent = label;
        link.title = `Image from ${host}`;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        image.replaceWith(link);
    }

    const holder = document.createElement("div");

    holder.append(fragment);

    return holder;
}

/**
 * The parts of rendered markdown: runs of HTML, and between them the top-level code blocks that show more than code
 * (`{ kind, lang, source, html }`), for `Markdown` to draw with the component `setRichBlock` gave it.
 */
function partsOf(holder) {
    const parts = [];
    let run = "";

    for (const node of holder.childNodes) {
        if (node.nodeType === Node.ELEMENT_NODE && node.matches(".code[data-kind]")) {
            if (run.trim() !== "") {
                parts.push({ html: run });
            }

            run = "";
            parts.push({
                kind: node.dataset.kind,
                lang: node.dataset.lang,
                source: node.querySelector("pre")?.textContent ?? "",
                html: node.outerHTML,
            });
            continue;
        }

        run +=
            node.nodeType === Node.ELEMENT_NODE
                ? node.outerHTML
                : escapeHtml(node.textContent ?? "");
    }

    if (run.trim() !== "" || parts.length === 0) {
        parts.push({ html: run });
    }

    return parts;
}

/** A reply that is a whole HTML page, not in a code block: shown as one, so it can be previewed rather than mangled. */
function fencePage(text) {
    if (!/^\s*(<!doctype html|<html[\s>])/i.test(text)) {
        return text;
    }

    const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
    const fence = "`".repeat(longest + 1);

    return `${fence}html\n${text.trim()}\n${fence}`;
}

/** The conversation whose markdown is being sanitized, for image paths relative to its folder. */
let rendering = null;

/**
 * An element's attribute as the sanitizer reads it next. Before any of its checks (the URL check too), and before the
 * attributes are read: a hook on each attribute would make it copy its lists of allowed names on each call.
 */
function rewrite(node, name, change) {
    const value = node.getAttribute(name);

    if (value !== null) {
        const next = change(value.trim());

        if (next !== value) {
            node.setAttribute(name, next);
        }
    }
}

purify.addHook("beforeSanitizeAttributes", (node) => {
    // Before the URL check, so file:// and plain paths become app URLs instead of being dropped.
    if (node.nodeName === "IMG") {
        rewrite(node, "src", (src) => imageSource(src, rendering));
    } else if (node.nodeName === "A") {
        // `app.ts:42` looks like a URL scheme to the sanitizer; `./app.ts:42` is the same local file.
        rewrite(node, "href", (href) =>
            /^[a-z][a-z0-9+.-]*:/i.test(href) && linkedPath(href) !== null ? `./${href}` : href,
        );
    }
});

purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
    } else if (node.tagName === "IMG") {
        node.setAttribute("loading", "lazy");
        node.setAttribute("decoding", "async");
    }
});

const markdownCache = new Map();

const MARKDOWN_CACHE = 500;

/**
 * Markdown as sanitized parts (`partsOf`). Cached, least recently used out first: a transcript renders its rows in
 * order, and evicting the oldest insert would miss on every row once a thread outgrew the cache. Text still changing
 * (`cache` false) is not kept, and its long code blocks are not folded while they grow. With `breaks`, a single line
 * break is a new line rather than a space.
 */
function markdownParts(
    text,
    conversationId = currentConversation(),
    cache = true,
    base = null,
    breaks = true,
) {
    const key = [
        markdownRevision(),
        conversationId ?? "",
        base ?? "",
        breaks ? "br" : "",
        text,
    ].join("\u0000");
    let out = markdownCache.get(key);

    if (out !== undefined) {
        markdownCache.delete(key);
        markdownCache.set(key, out);

        return out;
    }

    out = renderParts(fencePage(text), conversationId, base, breaks, cache);

    if (cache) {
        if (markdownCache.size >= MARKDOWN_CACHE) {
            markdownCache.delete(markdownCache.keys().next().value);
        }

        markdownCache.set(key, out);
    }

    return out;
}

/** Markdown parsed, sanitized, and split into parts (`partsOf`), for the conversation and folder given. */
function renderParts(text, conversationId, base, breaks, fold) {
    rendering = conversationId ?? null;
    linkBase = base;

    mathMarkers = new Map();

    try {
        return partsOf(sanitize(marked.parse(text, { async: false, breaks }), fold));
    } finally {
        mathMarkers = null;
        rendering = null;
        linkBase = null;
    }
}

/**
 * Markdown still growing, as parts: each top-level block (a paragraph, a list, a code block) drawn on its own, and kept
 * in `kept` from one update to the next, so an update draws again only the blocks that changed, mostly the last. The
 * blocks are found again in the whole text each time (block level only, which is quick), so a block that a later line
 * turns into another (a paragraph into a heading, a list that goes on) is drawn as it is now. A reference link whose
 * definition is in another block shows as written until the text is whole. Returns `{ key, parts }` for each block.
 */
function liveBlocks(text, conversationId, base, breaks, kept) {
    const blocks = new marked.Lexer(marked.defaults)
        .blockTokens(text.replace(/\r\n|\r/g, "\n"), [])
        .filter((token) => token.type !== "space");
    const next = new Map();
    const out = blocks.map((token, index) => {
        const parts =
            next.get(token.raw) ??
            kept.get(token.raw) ??
            renderParts(token.raw, conversationId, base, breaks, false);

        next.set(token.raw, parts);

        return { key: index, parts };
    });

    kept.clear();

    for (const [raw, parts] of next) {
        kept.set(raw, parts);
    }

    return out;
}

/** What draws a code block that shows more than code (`rich.js`), given once at load: ui.js does not import it. */
let RichBlock = null;

export function setRichBlock(component) {
    RichBlock = component;
}

/**
 * Rendered markdown. `cache={false}` for text that is still changing, such as a streaming answer: its pages, images, and
 * diffs show as code until it is whole. A single line break is a new line, as Pi's terminal shows a reply and GitHub a
 * comment; `breaks={false}` for a Markdown file, where it is a space, as GitHub shows the file (hard-wrapped prose
 * stays one paragraph).
 */
export function Markdown({
    text,
    class: className = "",
    cache = true,
    base = null,
    breaks = true,
    conversationId = currentConversation(),
}) {
    const live = useRef(null);
    const root = useRef(null);

    useEffect(() => mountMath(root.current));

    // Growing text, block by block (`liveBlocks`); a whole page is fenced as one block (`fencePage`), as before.
    if (!cache && fencePage(text) === text) {
        const settings = [markdownRevision(), conversationId ?? "", base ?? "", breaks].join(
            "\u0000",
        );

        if (live.current?.settings !== settings) {
            live.current = { settings, kept: new Map() };
        }

        const blocks = liveBlocks(text, conversationId, base, breaks, live.current.kept);

        return html`<div
            key=${markdownRevision()}
            ref=${root}
            class=${`md ${className}`}
        >
            ${blocks.flatMap(({ key, parts }) =>
                parts
                    .filter((part) => part.kind !== undefined || part.html.trim() !== "")
                    .map((part, index) => drawPart(part, `${key}.${index}`, true)),
            )}
        </div>`;
    }

    live.current = null;
    const parts = markdownParts(text, conversationId, cache, base, breaks);

    if (parts.length === 1 && parts[0].kind === undefined) {
        return html`<div
            key=${markdownRevision()}
            ref=${root}
            class=${`md ${className}`}
            dangerouslySetInnerHTML=${{ __html: parts[0].html }}
        ></div>`;
    }

    return html`<div
        key=${markdownRevision()}
        ref=${root}
        class=${`md ${className}`}
    >
        ${parts.map((part, index) => drawPart(part, index, !cache))}
    </div>`;
}

/** One part of rendered markdown (`partsOf`): a run of HTML, or a code block that shows more than code. */
const drawPart = (part, key, streaming) => {
    const extension = part.kind === "extension" ? fenceFor(part.lang) : undefined;

    if (extension !== undefined) {
        return html`<${extension.component}
            key=${key}
            source=${part.source}
            lang=${part.lang}
            streaming=${streaming}
        />`;
    }

    return part.kind === undefined || part.kind === "extension" || RichBlock === null
        ? html`<div
              key=${key}
              class="md-part"
              dangerouslySetInnerHTML=${{ __html: part.html }}
          ></div>`
        : html`<${RichBlock} key=${key} ...${part} streaming=${streaming} />`;
};

/** File types common enough that `name.ext` alone is surely a file, not code like `store.state`. */
const FILE_TYPES = new Set(
    "ts tsx js jsx mjs cjs json jsonc md mdx txt css scss html htm py rs go java kt rb php cs c h cc cpp hpp swift sh bash zsh fish yml yaml toml ini cfg conf env lock sql xml svg png jpg jpeg gif webp pdf vue svelte astro lua zig dart ex exs erl hs ml nix gradle csv log diff patch".split(
        " ",
    ),
);

/**
 * Whether inline code names a file: `src/app.ts`, `./run.sh`, `~/notes.md`, `app.ts:42`, `package.json`. A path with
 * folders needs an extension of some kind; a bare name needs a common one. A folder can end in `/`
 * (`reports/2026/`). A name can hold single spaces (`~/Documents/Q2 review/plan/`, `notes/Site visit.md`), as many
 * folders people make do; then the path needs a `/`, so that a phrase in code (`npm run build`) or a slash command
 * with words after it (`/compact keep the plan`) stays code. In inline code (not `linked`), a command with a path
 * after it (`git diff src/app.ts`, `/model openai/gpt-5`) stays code too: no word is a flag, and the first name holds
 * no space unless the path starts with `~/`, `./`, or `../`. A spaced path at the top (`/`) needs two names.
 */
function looksLikePath(text, linked = false) {
    if (text.length > 300) {
        return false;
    }

    const spaced = text.includes(" ");

    if (spaced && !linked) {
        const first = /^(?:~|\.{1,2})\//.test(text) ? "" : text.replace(/^\//, "").split("/")[0];

        // A path ends with its file's extension or a folder's `/`, and a name with an extension ends its path: so
        // `./run.sh prod`, `/usr/bin/env node`, `src/a.ts and src/b.ts`, and `/etc/hosts (read-only)` stay code.
        if (
            first.includes(" ") ||
            /(?:^| )--?\w/.test(text) ||
            /\.[A-Za-z][A-Za-z0-9]*[,;]? /.test(text) ||
            !/(?:\/|\.[A-Za-z0-9]{1,10}(?::\d+(?:-\d+)?)?)$/.test(text)
        ) {
            return false;
        }
    }

    // A name: no space at its start or end, and never two in a row.
    const name = spaced ? "[\\w@.+&(),-]+(?: [\\w@.+&(),-]+)*" : "[\\w@.+-]+";
    const line = "(?::\\d+(?:-\\d+)?)?";

    // Anchored at home, the top, or here: `~/.bashrc`, `/etc/hosts`, `./run`, `~/Documents/Q2 review/`.
    if (
        new RegExp(`^(?:~|\\.{1,2}|)\\/${name}(?:\\/${name})*(?:\\/|${line})$`).test(text) &&
        text !== "/" &&
        (!spaced || !text.startsWith("/") || text.replace(/\/$/, "").split("/").length > 2)
    ) {
        return true;
    }

    if (/^(?:Makefile|Dockerfile|LICENSE|\.gitignore|\.env(?:\.\w+)?)$/.test(text)) {
        return true;
    }

    // A folder by its ending `/`, with a folder before it: `reports/Q2 review/plan/`.
    if (new RegExp(`^${name}(?:\\/${name})+\\/$`).test(text)) {
        return true;
    }

    const match = new RegExp(
        `^((?:${name}\\/)*)(${spaced ? "[\\w@+&(),-]" : "[\\w@+-]"}${spaced ? "(?:[\\w@.+&(),-]| (?! ))*" : "[\\w@.+-]*"}\\.([A-Za-z0-9]{1,10}))${line}$`,
    ).exec(text);

    return (
        match !== null && (match[1] !== "" || (!spaced && FILE_TYPES.has(match[3].toLowerCase())))
    );
}

/** A local file link, using the same path recognition as inline code. App routes and URL schemes stay links. */
function linkedPath(href) {
    let path;

    try {
        path = decodeURIComponent(href);
    } catch {
        return null;
    }

    const withoutLine = path.replace(/:\d+(?:-\d+)?$/, "");

    if (
        /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(withoutLine) ||
        /^\/(?:api|a|s|login|join|share)(?:\/|[?#]|$)/.test(path)
    ) {
        return null;
    }

    return looksLikePath(path, true) ? path : null;
}

/** The folder of the Markdown file being rendered (`Markdown`'s `base`): its relative links name its neighbors. */
let linkBase = null;

/** A linked path as the viewer opens it: relative to the Markdown file it is in, if any, else as written. */
function fromBase(path) {
    if (linkBase === null || /^[~/]/.test(path)) {
        return path;
    }

    const parts = linkBase.replace(/\/+$/, "").split("/");

    for (const part of path.split("/")) {
        if (part === "..") {
            if (parts.length > 1) {
                parts.pop();
            }
        } else if (part !== ".") {
            parts.push(part);
        }
    }

    return parts.join("/");
}

let fileRequests = 0;

/**
 * Open a file (or folder) of the session in the viewer: in the Files tile while it is open, otherwise in a sheet.
 * `path:42` opens it at line 42.
 */
export function openFile(path) {
    const match = /^(.*?):(\d+)(?:-\d+)?$/.exec(path);
    const target = { path: match ? match[1] : path, line: match ? Number(match[2]) : undefined };

    if (filesShown()) {
        // From the tile's Changes tab, back from the file goes back there (files-panel.js).
        store.set((state) => ({
            sheet: null,
            filesTab: "files",
            filesTarget: { ...target, from: state.filesTab, n: (state.filesTarget?.n ?? 0) + 1 },
        }));

        return;
    }

    // `n` differs for each request, so asking again for the open file reads it again (`FileView`'s `refresh`).
    openSheet({ type: "file", id: target.path, line: target.line, n: ++fileRequests });
}

/**
 * Whether a click or key asks to show a path in the file manager rather than the viewer: Ctrl (⌘ on a Mac) held, by the
 * owner, whose machine the server runs on.
 */
export const revealAsked = (event) =>
    (APPLE ? event.metaKey : event.ctrlKey) && store.state.me != null;

/** Show a file (or folder) of the session in the file manager of the machine the server runs on, selected. */
export function revealFile(path) {
    const match = /^(.*?):(\d+)(?:-\d+)?$/.exec(path);

    actions.reveal(match ? match[1] : path).then(
        () => notify("info", "Shown in the file manager on the server's machine."),
        (error) => notify("error", error.message ?? String(error)),
    );
}

/** File paths in rendered markdown open in the viewer, or with Ctrl (⌘) held, in the file manager. */
document.addEventListener("click", (event) => {
    const target = event.target.closest?.(".md code[data-path], .md a[data-path]");

    if (!target) {
        return;
    }

    if (revealAsked(event)) {
        event.preventDefault();
        event.stopPropagation();
        revealFile(target.dataset.path);

        return;
    }

    // A file link stays in the app even when selecting its text keeps it from opening: its href is a path, not a page.
    event.preventDefault();

    const selection = getSelection();

    // Selecting a link's text does not change the selection elsewhere: only one in it holds the file back.
    if (selection?.toString() && selection.containsNode(target, true)) {
        return;
    }

    event.stopPropagation();
    openFile(target.dataset.path);
});

// Enter or Space on a file path in inline code opens it, as a tap does: it is a button for keys.
document.addEventListener("keydown", (event) => {
    const target = event.target.closest?.(".md code[data-path]");

    if (target && (event.key === "Enter" || event.key === " ") && !event.repeat) {
        event.preventDefault();

        if (revealAsked(event)) {
            revealFile(target.dataset.path);
        } else {
            openFile(target.dataset.path);
        }
    }
});

/** Images in rendered markdown open full screen, unless they are links. */
document.addEventListener("click", (event) => {
    const image = event.target.closest?.(".md img");

    if (!image || image.closest("a") || image.classList.contains("broken")) {
        return;
    }

    openSheet({ type: "image", src: image.currentSrc || image.src, alt: image.alt });
});

// `SvgImage` reports its own failed load.
document.addEventListener(
    "error",
    (event) => {
        const image = event.target;

        if (
            image?.tagName !== "IMG" ||
            !image.closest(".md") ||
            image.classList.contains("broken") ||
            image.classList.contains("rich-svg")
        ) {
            return;
        }

        image.classList.add("broken");
        const note = document.createElement("span");

        note.className = "image-missing";
        note.textContent = `🖼 ${image.alt || "Image"} could not be loaded`;
        image.after(note);
    },
    true,
);

/** Copy buttons inside rendered markdown, handled once for the whole page. */
document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-copy]");

    if (!button) {
        return;
    }

    const pre = button.closest(".code")?.querySelector("pre");

    copyText(pre?.innerText ?? "").then(
        () => {
            button.textContent = "Copied";
            setTimeout(() => (button.textContent = "Copy"), 1200);
        },
        () => notify("error", "Could not copy."),
    );
});

/** A long code block's button shows all of it, and folds it again. */
document.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-more]");
    const block = button?.closest(".code");

    if (!block) {
        return;
    }

    const open = block.classList.toggle("open");
    const lines = lineCount(block.querySelector("pre")?.textContent ?? "");
    const more = block.querySelector(".code-more");
    const fold = block.querySelector(".code-fold");

    if (more) {
        more.textContent = open ? "Fold" : `Show all ${lines} lines`;
    }

    if (fold) {
        fold.hidden = !open;
    }
});
