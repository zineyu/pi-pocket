/** Canonical external/forwarded payload tags and escaping helpers. */
export const KNOWN_FENCED_TAGS = [
    "linked-session-message",
    "subagent-report",
    "relay-message",
    "outside-data",
    "webhook-payload",
    "github-event",
    "ci-log",
    "background-output",
    "session-output",
    "antigravity-response",
    "antigravity-output",
    "sandbox-diff",
] as const;

export type KnownFencedTag = (typeof KNOWN_FENCED_TAGS)[number];

/** Canonical archival envelope tag for transcript recall snippets. */
export const RECALL_ARCHIVE_TAG: KnownFencedTag = "session-output";

/** Canonical tag for linked team-member messages routed through InboxService. */
export const LINKED_SESSION_MESSAGE_TAG: KnownFencedTag = "linked-session-message";

/** Canonical tag for subagent run-end reports and stall alerts. */
export const SUBAGENT_REPORT_TAG: KnownFencedTag = "subagent-report";

export const KNOWN_FENCED_TAGS_PATTERN = KNOWN_FENCED_TAGS.join("|");

export const INVISIBLE_CLASS =
    "\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\uFE00-\\uFE0F\\u{E0100}-\\u{E01EF}\\u034F\\u115F\\u1160\\u17B4\\u17B5\\u180B-\\u180F\\u2800\\u3164\\uFFA0";

const CLOSER = new RegExp(`<(?=[\\s${INVISIBLE_CLASS}]*\\/|[^<>]{0,80}\\/)`, "gu");

/** Prevent any closing tag inside untrusted text from terminating its outer fence. */
export function defang(text: string): string {
    return text.replace(CLOSER, "‹");
}

/** Sanitize an XML-like attribute value onto a single safe line. */
export function attribute(value: string): string {
    return value.replace(/[<>"\r\n]+/g, " ").trim();
}

/** Wrap untrusted external text in a canonical fenced block with sanitized attributes. */
export function wrapFencedBlock(
    tag: KnownFencedTag,
    attrs: Record<string, string | undefined>,
    content: string,
): string {
    const renderedAttrs = Object.entries(attrs)
        .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== "")
        .map(([key, value]) => ` ${key}="${attribute(value)}"`)
        .join("");

    return `<${tag}${renderedAttrs}>\n${defang(content)}\n</${tag}>`;
}
