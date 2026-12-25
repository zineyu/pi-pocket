import { createHash } from "node:crypto";

export const MAX_SEEN = 1_000;
export const MAX_LOG_CHARS = 4_000;
export const REPO_EVENTS = ["issues", "prs", "ci", "releases", "mentions"] as const;

export interface GhAuthor {
    login?: string;
    type?: string;
}

export interface GhComment {
    id?: string | number;
    body?: string;
    author?: GhAuthor;
    user?: GhAuthor;
    authorAssociation?: string;
    author_association?: string;
    createdAt?: string;
    created_at?: string;
    submittedAt?: string;
    state?: string;
    path?: string;
    line?: number;
    original_line?: number;
    isMinimized?: boolean;
}

export interface GhRollup {
    __typename?: string;
    id?: string | number;
    name?: string;
    context?: string;
    status?: string;
    conclusion?: string | null;
    state?: string;
    detailsUrl?: string;
    targetUrl?: string;
    output?: { title?: string; summary?: string; text?: string };
}

export interface NormalizedCheck {
    key: string;
    name: string;
    state: "failed" | "pending" | "passed";
    url?: string;
    job?: string;
    conclusion?: string;
    detail?: string;
}

export function parseJson(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripAnsi(text: string): string {
    return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
}

export function boundedAdd(list: string[], value: string): void {
    if (!list.includes(value)) {
        list.push(value);
    }

    if (list.length > MAX_SEEN) {
        list.splice(0, list.length - MAX_SEEN);
    }
}

export function checkOf(item: GhRollup, index: number): NormalizedCheck {
    const url = item.detailsUrl ?? item.targetUrl;
    const job = /\/actions\/runs\/\d+\/job(?:s)?\/(\d+)/.exec(url ?? "")?.[1];
    const name = item.name ?? item.context ?? "check";
    let state: NormalizedCheck["state"];

    if (item.__typename === "StatusContext") {
        const value = item.state ?? "";

        state =
            value === "PENDING"
                ? "pending"
                : value === "FAILURE" || value === "ERROR"
                  ? "failed"
                  : "passed";
    } else if (item.status !== undefined && item.status !== "COMPLETED") {
        state = "pending";
    } else {
        const conclusion = item.conclusion ?? item.state ?? "";
        state = ["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ERROR", "FAILED"].includes(
            conclusion.toUpperCase(),
        )
            ? "failed"
            : "passed";
    }

    const conclusion = item.conclusion ?? item.state ?? undefined;
    const detail = item.output?.text ?? item.output?.summary ?? item.output?.title;
    const key = `${name}:${conclusion ?? ""}:${url ?? job ?? index}`;

    return {
        key,
        name,
        state,
        ...(url === undefined || url === "" ? {} : { url }),
        ...(job === undefined ? {} : { job }),
        ...(conclusion === undefined ? {} : { conclusion }),
        ...(detail === undefined || detail === "" ? {} : { detail }),
    };
}

export function ghJson(raw: unknown): unknown {
    if (typeof raw === "string") {
        return parseJson(raw);
    }

    return raw;
}

export function authorOf(comment: GhComment): string {
    return comment.author?.login ?? comment.user?.login ?? "someone";
}

export function commentText(comment: GhComment): string {
    return (comment.body ?? "").trim();
}

export function idOf(item: unknown, fallback: string): string {
    if (isRecord(item)) {
        const id = item.id ?? item.node_id ?? item.number ?? item.name ?? item.tag_name;

        if (typeof id === "string" || typeof id === "number") {
            return String(id);
        }
    }

    return createHash("sha256")
        .update(JSON.stringify(item) ?? fallback)
        .digest("hex")
        .slice(0, 24);
}
