import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import {
    RelayError,
    type RelayConnector,
    type RelayContext,
    type RelayEvent,
    type RelayValues,
} from "../types.ts";

const SEEN_LIMIT = 2000;
const MAX_ITEMS = 500;
const MAX_BODY = 5_000_000;
const SUMMARY_LIMIT = 1500;

const XML = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    cdataPropName: "__cdata",
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    processEntities: { enabled: true, maxTotalExpansions: 50_000 },
    isArray: (name) => name === "item" || name === "entry" || name === "link",
});

const ENTITIES: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
};

function decodeEntities(value: string): string {
    return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (match, dec, hex, name) => {
        if (name !== undefined) {
            return ENTITIES[name as string] ?? match;
        }

        const code = dec !== undefined ? Number(dec) : parseInt(hex as string, 16);

        try {
            return String.fromCodePoint(code);
        } catch {
            return match;
        }
    });
}

const BREAKS = /(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b/iy;

function stripTags(value: string): string {
    let out = "";
    let from = 0;

    for (let open = value.indexOf("<"); open !== -1; open = value.indexOf("<", from)) {
        const close = value.indexOf(">", open);

        if (close === -1) {
            break;
        }

        BREAKS.lastIndex = open + 1;
        out += value.slice(from, open) + (BREAKS.test(value) ? "\n" : "");
        from = close + 1;
    }

    return out + value.slice(from);
}

function readNode(node: unknown): { text: string; cdata: boolean } {
    if (typeof node === "string") {
        return { text: node, cdata: false };
    }

    if (typeof node === "number" || typeof node === "boolean") {
        return { text: String(node), cdata: false };
    }

    if (Array.isArray(node)) {
        return readNode(node[0]);
    }

    if (node !== null && typeof node === "object") {
        const record = node as Record<string, unknown>;

        if (record.__cdata !== undefined) {
            return { text: readNode(record.__cdata).text, cdata: true };
        }

        if (record["#text"] !== undefined) {
            return { text: String(record["#text"]), cdata: false };
        }
    }

    return { text: "", cdata: false };
}

function nonEmpty(value: string | undefined): string | undefined {
    return value === undefined || value.trim() === "" ? undefined : value.trim();
}

function heading(node: unknown): string {
    const { text, cdata } = readNode(node);

    return (cdata ? stripTags(text) : decodeEntities(text)).replace(/\s+/g, " ").trim();
}

function html(node: unknown): string {
    const { text } = readNode(node);

    return decodeEntities(stripTags(text))
        .replace(/[ \t\u00a0]+/g, " ")
        .replace(/ ?\n ?/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function pickLink(raw: unknown): string | undefined {
    const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    const found: { rel: string; value: string }[] = [];

    for (const entry of list) {
        if (typeof entry === "string") {
            const value = nonEmpty(entry);

            if (value !== undefined) {
                found.push({ rel: "alternate", value });
            }
        } else if (entry !== null && typeof entry === "object") {
            const record = entry as Record<string, unknown>;
            const href = typeof record["@_href"] === "string" ? record["@_href"] : undefined;
            const value = nonEmpty(href ?? readNode(record).text);

            if (value !== undefined) {
                found.push({
                    rel: typeof record["@_rel"] === "string" ? record["@_rel"] : "alternate",
                    value,
                });
            }
        }
    }

    return (found.find((entry) => entry.rel === "alternate") ?? found[0])?.value;
}

interface FeedItem {
    id: string;
    title: string;
    summary: string;
    link: string | undefined;
    author: string | undefined;
    at: number | undefined;
}

function fieldOf(record: Record<string, unknown>, names: readonly string[]): unknown {
    for (const name of names) {
        if (record[name] !== undefined) {
            return record[name];
        }
    }

    return undefined;
}

function parseItem(raw: Record<string, unknown>): FeedItem {
    const title = heading(raw.title);
    const authorRaw = raw.author;
    const author = nonEmpty(
        authorRaw !== undefined && typeof authorRaw === "object" && authorRaw !== null
            ? readNode((authorRaw as Record<string, unknown>).name ?? authorRaw).text
            : readNode(authorRaw ?? raw["dc:creator"]).text,
    );
    const date = nonEmpty(
        readNode(fieldOf(raw, ["pubDate", "pubdate", "published", "updated", "dc:date"])).text,
    );
    const summary = html(fieldOf(raw, ["description", "summary", "content:encoded", "content"]));
    const href = pickLink(raw.link);
    const id =
        nonEmpty(readNode(raw.guid).text) ??
        nonEmpty(readNode(raw.id).text) ??
        href ??
        createHash("sha1")
            .update(`${title}\n${date ?? ""}`)
            .digest("hex")
            .slice(0, 20);
    const parsed = date === undefined ? NaN : Date.parse(date);

    return {
        id,
        title,
        summary,
        link: href,
        author,
        at: Number.isFinite(parsed) ? parsed : undefined,
    };
}

export function parseFeed(xml: string): { title: string | undefined; items: FeedItem[] } {
    if (!/<(?:rss|feed|rdf:RDF)\b/i.test(xml)) {
        throw new Error("The answer is not an RSS or Atom feed.");
    }

    let doc: Record<string, unknown>;

    try {
        doc = XML.parse(xml) as Record<string, unknown>;
    } catch {
        return { title: undefined, items: [] };
    }

    const rss = (doc.rss ?? doc.RSS) as Record<string, unknown> | undefined;
    const rdf = (doc["rdf:RDF"] ?? doc["rdf:rdf"]) as Record<string, unknown> | undefined;
    const feed = (doc.feed ?? doc.FEED) as Record<string, unknown> | undefined;
    const channel = (rss?.channel ?? rdf?.channel) as Record<string, unknown> | undefined;
    const root = channel ?? rss ?? rdf ?? feed;

    if (root === undefined || typeof root !== "object") {
        return { title: undefined, items: [] };
    }

    const rawItems = (root.item ?? rdf?.item ?? root.entry ?? []) as unknown[];
    const list = Array.isArray(rawItems) ? rawItems : [rawItems];

    return {
        title: nonEmpty(heading(root.title)),
        items: list
            .slice(0, MAX_ITEMS)
            .filter(
                (item): item is Record<string, unknown> =>
                    item !== null && typeof item === "object",
            )
            .map(parseItem),
    };
}

// Refuse an answer over `max` bytes: one answer cannot fill the memory.
export async function readCapped(response: Response, max = MAX_BODY): Promise<string> {
    const declared = Number(response.headers.get("content-length"));

    if (Number.isFinite(declared) && declared > max) {
        throw new Error("The answer is too large.");
    }

    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;

    try {
        while (reader !== undefined) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            size += value.byteLength;

            if (size > max) {
                throw new Error("The answer is too large.");
            }

            chunks.push(value);
        }
    } catch (error) {
        // The rest is not read: the connection ends now, and a cancel that fails changes nothing.
        reader?.cancel().catch(() => {});

        throw error;
    } finally {
        reader?.releaseLock();
    }

    return Buffer.concat(chunks).toString("utf8");
}

/** An id is kept as a short hash: 2,000 URLs would pass the 64 KB the relay keeps for a connector. */
export const keyOf = (id: string): string =>
    createHash("sha1").update(id).digest("base64url").slice(0, 16);

/** How long a 429's `Retry-After` asks to wait, in seconds or as a date, in ms: a minute when it says nothing usable. */
export function retryAfterOf(response: Response): number {
    const header = response.headers.get("retry-after");
    const seconds = header === null ? NaN : Number(header);

    if (Number.isFinite(seconds)) {
        return Math.max(1, seconds) * 1000;
    }

    const date = header === null ? NaN : Date.parse(header);

    return Number.isFinite(date) ? Math.max(1000, date - Date.now()) : 60_000;
}

function check(values: RelayValues): string | undefined {
    const value = typeof values.url === "string" ? values.url.trim() : "";

    if (value === "") {
        return "Address is required.";
    }

    try {
        const url = new URL(value);

        if (url.protocol !== "http:" && url.protocol !== "https:") {
            return "Address must start with http:// or https://.";
        }
    } catch {
        return "Address is not a valid address.";
    }

    return undefined;
}

function cut(value: string): string {
    return value.length > SUMMARY_LIMIT ? `${value.slice(0, SUMMARY_LIMIT).trimEnd()}…` : value;
}

async function poll(context: RelayContext): Promise<void> {
    context.signal.throwIfAborted();

    const address = String(context.values.url ?? "").trim();
    const state = context.state;
    const headers: Record<string, string> = {
        accept: "application/atom+xml, application/rss+xml, application/xml, text/xml, */*;q=0.5",
        "user-agent": "PiPocket-Relay",
    };

    if (typeof state.etag === "string") {
        headers["if-none-match"] = state.etag;
    }

    if (typeof state.lastModified === "string") {
        headers["if-modified-since"] = state.lastModified;
    }

    let response: Response;

    try {
        response = await fetch(address, {
            headers,
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(20_000)]),
        });
    } catch (error) {
        if (context.signal.aborted) {
            throw error;
        }

        throw new Error(
            error instanceof Error && error.name === "TimeoutError"
                ? "The feed request timed out."
                : "The feed could not be reached. Check the address.",
        );
    }

    if (response.status === 304) {
        return;
    }

    if (response.status === 401 || response.status === 403) {
        throw new RelayError(`The feed refused the request (${response.status}).`, {
            fatal: true,
        });
    }

    if (response.status === 429) {
        throw new RelayError("The feed rate limited the request (429).", {
            retryAfter: retryAfterOf(response),
        });
    }

    if (!response.ok) {
        throw new Error(`The feed failed with status ${response.status}.`);
    }

    const raw = await readCapped(response);

    context.signal.throwIfAborted();

    const feed = parseFeed(raw);
    const host = new URL(address).host;
    const seen = Array.isArray(state.seen) ? (state.seen as string[]) : undefined;
    const known = new Set(seen ?? []);
    const keys = new Set<string>();
    const ids = new Set<string>();
    const fresh: FeedItem[] = [];

    for (const item of feed.items) {
        if (!ids.has(item.id) && !known.has(keyOf(item.id)) && !known.has(item.id)) {
            fresh.push(item);
        }

        ids.add(item.id);
        keys.add(keyOf(item.id));
    }

    fresh.reverse();

    if (fresh.every((item) => item.at !== undefined)) {
        fresh.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    }

    if (seen !== undefined && fresh.length > 0) {
        const events: RelayEvent[] = fresh.map((item) => ({
            id: item.id,
            text: [item.title, cut(item.summary), item.link]
                .filter((part): part is string => part !== undefined && part !== "")
                .join("\n\n"),
            author: { id: host, name: item.author ?? feed.title ?? host },
            ...(item.link === undefined ? {} : { url: item.link }),
            ...(item.at === undefined ? {} : { at: item.at }),
        }));

        await context.emit(events);
    }

    const etag = response.headers.get("etag");
    const lastModified = response.headers.get("last-modified");

    context.signal.throwIfAborted();
    context.save({
        seen: [...keys, ...(seen ?? []).filter((key) => !keys.has(key))].slice(0, SEEN_LIMIT),
        ...(etag === null ? {} : { etag }),
        ...(lastModified === null ? {} : { lastModified }),
    });
}

const connector: RelayConnector = {
    kind: "rss",
    label: "RSS / Atom feed",
    description: "Delivers the new items of an RSS or Atom feed.",
    shape: "poll",
    authorLimit: false,
    interval: 900,
    fields: [
        {
            name: "url",
            label: "Feed address",
            type: "text",
            required: true,
            placeholder: "https://example.com/feed.xml",
        },
        {
            name: "interval",
            label: "Seconds between polls",
            type: "number",
            default: 900,
            min: 60,
            max: 86400,
        },
    ],
    check,
    poll,
};

export default connector;
