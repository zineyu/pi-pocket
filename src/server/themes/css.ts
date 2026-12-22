/**
 * What a theme's CSS asks the browser to load, read as the browser reads it: CSS's own tokens (CSS Syntax Level 3),
 * with comments skipped and escapes resolved, so `\75 rl(…)` is the `url(…)` it is. The app's content security policy
 * already keeps every load on this server; these checks keep a theme's to its own folder, so it reaches no other
 * address here either (`url(/login?token=…)`, an API route).
 */
import { tokenize as cssTokenize, TokenType } from "@csstools/css-tokenizer";

export interface Token {
    type:
        | "ident"
        | "function"
        | "at"
        | "hash"
        | "string"
        | "bad-string"
        | "url"
        | "bad-url"
        | "number"
        | "whitespace"
        | "open"
        | "close"
        | "delim";
    value: string;
    line: number;
    /** Where it is in the text (with line endings made `\n`, as `tokenize` reads it): its first character, and past its last. */
    start: number;
    end: number;
}

/** A load the CSS asks for: what it names, on which line, and where its token is (`Token`'s `start` and `end`). */
export interface Reference {
    url: string;
    line: number;
    start: number;
    end: number;
    /** `url(…)` without quotes is one token; a quoted address is a string token in a function. */
    quoted: boolean;
}

export interface CssReferences {
    /** Stylesheets it imports. */
    imports: Reference[];
    /** Fonts and images it loads. */
    assets: Reference[];
    /** What it may not do, by line. */
    problems: { line: number; message: string }[];
    /** The text the tokens were read from: line endings made `\n`. */
    text: string;
}

/** CSS as `tokenize` reads it: line endings made `\n`, NUL made U+FFFD. */
export const normalizeCss = (source: string) =>
    source.replace(/\r\n?|\f/g, "\n").replace(/\0/g, "\uFFFD");

/** CSS's tokens, as a browser makes them (delegated to `@csstools/css-tokenizer`). */
export function tokenize(source: string): Token[] {
    const css = normalizeCss(source);
    const tokens: Token[] = [];
    let line = 1;
    let cursor = 0;

    const lineAt = (index: number): number => {
        while (cursor < index) {
            if (css[cursor++] === "\n") {
                line++;
            }
        }

        return line;
    };

    for (const token of cssTokenize({ css })) {
        const [kind, raw, start, endInclusive, structured] = token;

        if (kind === TokenType.Comment || kind === TokenType.EOF) {
            continue;
        }

        const end = endInclusive + 1;
        const tokenLine = lineAt(start);
        let type: Token["type"];
        let value: string;

        switch (kind) {
            case TokenType.Ident:
                type = "ident";
                value = structured.value;
                break;
            case TokenType.Function:
                type = "function";
                value = structured.value;
                break;
            case TokenType.AtKeyword:
                type = "at";
                value = structured.value;
                break;
            case TokenType.Hash:
                type = "hash";
                value = structured.value;
                break;
            case TokenType.String:
                type = "string";
                value = structured.value;
                break;
            case TokenType.BadString:
                type = "bad-string";
                value = "";
                break;
            case TokenType.URL:
                type = "url";
                value = structured.value;
                break;
            case TokenType.BadURL:
                type = "bad-url";
                value = "";
                break;
            case TokenType.Number:
            case TokenType.Percentage:
            case TokenType.Dimension:
                type = "number";
                value = raw;
                break;
            case TokenType.Whitespace:
                type = "whitespace";
                value = raw;
                break;
            case TokenType.OpenParen:
            case TokenType.OpenSquare:
            case TokenType.OpenCurly:
                type = "open";
                value = raw;
                break;
            case TokenType.CloseParen:
            case TokenType.CloseSquare:
            case TokenType.CloseCurly:
                type = "close";
                value = raw;
                break;
            default:
                type = "delim";
                value = raw;
                break;
        }

        tokens.push({ type, value, line: tokenLine, start, end });
    }

    return tokens;
}

/** Functions whose strings are images to load (`image-set("a.png" 1x)`), besides `url()` and `src()`. */
const IMAGE_FUNCTIONS = new Set([
    "image-set",
    "-webkit-image-set",
    "image",
    "cross-fade",
    "-webkit-cross-fade",
]);
/** Functions whose strings are files to load, at any depth. */
const loads = (fn: string) => fn === "url" || fn === "src" || IMAGE_FUNCTIONS.has(fn);
/** Functions that put in a value from elsewhere (a variable, an attribute, the browser). */
const SUBSTITUTE = new Set(["var", "attr", "env"]);
/** Old ways for CSS to run code (Firefox's XBL, Internet Explorer's behaviors and expressions): never in a theme. */
const CODE = new Set(["-moz-binding", "behavior"]);

/** Every load a stylesheet asks for, and what it may not do. */
export function cssReferences(source: string): CssReferences {
    const found: CssReferences = {
        imports: [],
        assets: [],
        problems: [],
        text: normalizeCss(source),
    };
    /** The functions (or plain brackets, as "") open around the current token, innermost last. */
    const open: string[] = [];
    // How many of them load a file, and how many are attr(), kept as they open and close: a scan of `open` for each
    // token would take time that grows with the square of the nesting, which a theme's CSS chooses.
    let loading = 0;
    let attrs = 0;
    let importing: number | undefined;

    const push = (fn: string) => {
        open.push(fn);
        loading += loads(fn) ? 1 : 0;
        attrs += fn === "attr" ? 1 : 0;
    };

    const pop = () => {
        const fn = open.pop();

        loading -= fn !== undefined && loads(fn) ? 1 : 0;
        attrs -= fn === "attr" ? 1 : 0;
    };

    const take = (token: Token) => {
        const reference = {
            url: token.value,
            line: token.line,
            start: token.start,
            end: token.end,
            quoted: token.type === "string",
        };

        if (importing !== undefined) {
            found.imports.push(reference);
            importing = undefined;
        } else {
            found.assets.push(reference);
        }
    };

    for (const token of tokenize(found.text)) {
        switch (token.type) {
            case "at":
                if (token.value.toLowerCase() === "import") {
                    importing = token.line;
                }

                break;
            case "url":
                take(token);
                break;
            case "bad-url":
                found.problems.push({ line: token.line, message: "a url() that cannot be read" });
                break;

            case "string": {
                const inner = open.at(-1);

                // A string anywhere in a function that loads is a load (`image-set(fn("x") 1x)` too), except a type's
                // or a format's, which names a kind of file.
                if (
                    (importing !== undefined && open.length === 0) ||
                    (inner !== "type" && inner !== "format" && loading > 0)
                ) {
                    take(token);
                }

                break;
            }

            case "function": {
                const fn = token.value.toLowerCase();

                if (fn === "expression") {
                    found.problems.push({ line: token.line, message: "expression() runs code" });
                }

                // An address made where the CSS is used, not written: it could name any address here.
                if (SUBSTITUTE.has(fn) && loading > 0) {
                    found.problems.push({
                        line: token.line,
                        message: `${fn}() inside a function that loads a file: name the file itself`,
                    });
                }

                push(fn);
                break;
            }

            case "open":
                if (token.value === "{" && importing !== undefined) {
                    found.problems.push({
                        line: importing,
                        message: "an @import names no stylesheet",
                    });
                    importing = undefined;
                }

                push("");
                break;
            case "close":
                // A block's end ends whatever was left open in it: functions never span blocks.
                if (token.value === "}") {
                    open.length = 0;
                    loading = 0;
                    attrs = 0;
                } else {
                    pop();
                }

                break;
            case "ident":
                // `attr(data-x url)`, `attr(data-x type(<url>))`: an address from the page.
                if (token.value.toLowerCase() === "url" && attrs > 0) {
                    found.problems.push({
                        line: token.line,
                        message: "attr() as an address: name the file itself",
                    });
                }

                if (CODE.has(token.value.toLowerCase())) {
                    found.problems.push({ line: token.line, message: `${token.value} runs code` });
                }

                break;
            case "delim":
                if (token.value === ";" && importing !== undefined) {
                    found.problems.push({
                        line: importing,
                        message: "an @import names no stylesheet",
                    });
                    importing = undefined;
                }

                break;
            default:
                break;
        }
    }

    if (importing !== undefined) {
        found.problems.push({ line: importing, message: "an @import names no stylesheet" });
    }

    return found;
}

/**
 * What `url`, written in the stylesheet `from` (a path in a theme's folder), names: a file in the folder (`{ file }`),
 * `"fragment"` for a reference within the page (`url(#shadow)`), `"data"` for an image written into the CSS, or
 * undefined for anything else (another site, another address on this one, a path that leaves the folder, a query).
 * Resolved as the browser resolves it, `..` and `%2e%2e` and backslashes alike.
 */
export function themeFile(
    url: string,
    from: string,
): { file: string } | "fragment" | "data" | undefined {
    const value = url.trim();

    if (value.startsWith("#")) {
        return "fragment";
    }

    if (/^data:/i.test(value)) {
        return /^data:image\//i.test(value) ? "data" : undefined;
    }

    const base = "https://theme.invalid";
    let resolved: URL;

    try {
        resolved = new URL(value, `${base}/t/${from.split("/").map(encodeURIComponent).join("/")}`);
    } catch {
        return undefined;
    }

    if (
        resolved.origin !== base ||
        resolved.search !== "" ||
        !resolved.pathname.startsWith("/t/")
    ) {
        return undefined;
    }

    const parts: string[] = [];

    for (const part of resolved.pathname.slice(3).split("/")) {
        let decoded: string;

        try {
            decoded = decodeURIComponent(part);
        } catch {
            return undefined;
        }

        if (
            decoded === "" ||
            decoded.startsWith(".") ||
            decoded.includes("\\") ||
            decoded.includes("/") ||
            decoded.includes("\0")
        ) {
            return undefined;
        }

        parts.push(decoded);
    }

    return { file: parts.join("/") };
}
