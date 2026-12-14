// Syntax colors from highlight.js. Output is escaped by the library; nothing in the source becomes markup.
import hljs from "highlight.js";
import dockerfile from "highlight-dockerfile";

hljs.registerLanguage("dockerfile", dockerfile);
hljs.configure({ classPrefix: "hl-" });

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escape = (text) => text.replace(/[&<>"']/g, (char) => ESCAPES[char]);
const words = (text) => new Set(text.split(" "));
const ALIASES = {
    javascript: "js",
    mjs: "js",
    cjs: "js",
    node: "js",
    typescript: "ts",
    mts: "ts",
    cts: "ts",
    jsonc: "json",
    json5: "json",
    htm: "html",
    xhtml: "html",
    vue: "html",
    svelte: "html",
    md: "markdown",
    mdx: "markdown",
    py: "python",
    python3: "python",
    rs: "rust",
    golang: "go",
    kt: "kotlin",
    kts: "kotlin",
    h: "c",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    hh: "cpp",
    csharp: "cs",
    "c#": "cs",
    "c++": "cpp",
    rb: "ruby",
    sh: "shell",
    bash: "shell",
    zsh: "shell",
    fish: "shell",
    yml: "yaml",
    conf: "ini",
    cfg: "ini",
    env: "ini",
    patch: "diff",
    docker: "dockerfile",
    psql: "sql",
    mysql: "sql",
    sqlite: "sql",
};
const LANGUAGES = words(
    "js ts jsx tsx json css scss html xml svg markdown python rust go java kotlin c cpp cs swift ruby php shell yaml toml ini sql lua dockerfile diff",
);

/** The normalized language of a path or a fence name, or undefined when it is not recognized. */
export function langOf(name) {
    if (typeof name !== "string") {
        return undefined;
    }

    const value = name.trim().toLowerCase();
    const base = value.split(/[\\/]/).pop();

    if (/^dockerfile(?:\.|$)/.test(base)) {
        return "dockerfile";
    }

    if (/^\.(?:bashrc|zshrc|profile|bash_profile)$/.test(base)) {
        return "shell";
    }

    if (/^\.env(?:\.|$)/.test(base)) {
        return "ini";
    }

    const extension = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : base;
    const language = ALIASES[extension] ?? extension;

    return LANGUAGES.has(language) ? language : undefined;
}

const MAX_SOURCE = 500_000;
const MAX_LINE = 20_000;

/** Code as escaped HTML with highlight.js spans. Unknown languages are plain escaped text. */
export function highlight(code, lang) {
    const language = langOf(lang);

    if (
        !language ||
        code.length > MAX_SOURCE ||
        code.split("\n").some((line) => line.length > MAX_LINE)
    ) {
        return escape(code);
    }

    return hljs.highlight(code, { language, ignoreIllegals: true }).value;
}

/** One escaped HTML string per input line. */
export function highlightLines(lines, lang) {
    const language = langOf(lang);

    if (!language) {
        return lines.map(escape);
    }

    let remaining = MAX_SOURCE;

    return lines.map((line) => {
        remaining -= line.length;

        if (remaining < 0 || line.length > MAX_LINE) {
            return escape(line);
        }

        return hljs.highlight(line, { language, ignoreIllegals: true }).value;
    });
}
