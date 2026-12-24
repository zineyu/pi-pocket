import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { pathToFileURL } from "node:url";

function localHost(host: string): boolean {
    const name = host.toLowerCase().replace(/^\[|\]$/g, "");

    return (
        name === "localhost" ||
        name.endsWith(".localhost") ||
        name.endsWith(".local") ||
        name.endsWith(".lan") ||
        name.endsWith(".internal") ||
        name.endsWith(".home.arpa") ||
        name === "::1" ||
        name === "0.0.0.0" ||
        /^127\./.test(name) ||
        /^10\./.test(name) ||
        /^192\.168\./.test(name) ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(name) ||
        /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(name) ||
        !name.includes(".")
    );
}

const POSIX_PATH = /^(\/|~\/|~$|\.\.?\/)/;
const WINDOWS_PATH = /^(\/|\\|[a-z]:[\\/]|~[\\/]|~$|\.\.?[\\/])/i;

export function normalizeUrl(
    input: string,
    options: { trusted?: boolean; cwd?: string; windows?: boolean } = {},
): string | undefined {
    const text = input.trim();

    if (text === "") {
        return undefined;
    }

    if (text === "about:blank") {
        return text;
    }

    const windows = options.windows ?? process.platform === "win32";

    if ((windows ? WINDOWS_PATH : POSIX_PATH).test(text)) {
        if (options.trusted !== true) {
            return undefined;
        }

        const paths = windows ? win32 : posix;
        const home = text === "~" || /^~[\\/]/.test(text);
        const path = paths.resolve(
            options.cwd ?? process.cwd(),
            home ? homedir() + text.slice(1) : text,
        );

        return pathToFileURL(path, { windows }).href;
    }

    if (/^[^:]*\\/.test(text)) {
        return undefined;
    }

    const hostPort = /^([^\s/:?#]+|\[[0-9a-f:]+\]):(\d{1,5})(?=$|[/?#])/i.exec(text);
    const scheme =
        hostPort === null ? /^([a-z][a-z0-9+.-]*):/i.exec(text)?.[1]?.toLowerCase() : undefined;
    let candidate: string;

    if (scheme === undefined) {
        if (/\s/.test(text)) {
            return undefined;
        }

        const host = hostPort?.[1] ?? /^[^/?#]+/.exec(text)?.[0] ?? "";
        const bare = host.replace(/:\d+$/, "");

        if (
            hostPort === null &&
            !bare.includes(".") &&
            bare !== "localhost" &&
            !bare.startsWith("[")
        ) {
            return undefined;
        }

        candidate = `${localHost(bare) ? "http" : "https"}://${text}`;
    } else if (scheme === "http" || scheme === "https") {
        candidate = text;
    } else if ((scheme === "file" || scheme === "data") && options.trusted === true) {
        candidate = text;
    } else {
        return undefined;
    }

    try {
        const url = new URL(candidate);

        if (url.protocol === "http:" || url.protocol === "https:") {
            const host = url.hostname;

            if (
                !host.startsWith("[") &&
                !/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*\.?$/i.test(
                    host,
                )
            ) {
                return undefined;
            }
        }

        return url.href;
    } catch {
        return undefined;
    }
}

export const REMOTE_FILES = "A remote session's files are not on this machine: open a web address.";

export function displayUrl(url: string): string {
    if (url === "" || url === "about:blank") {
        return "";
    }

    return url.replace(/^https?:\/\//, "").replace(/^([^/?#]+)\/$/, "$1");
}
