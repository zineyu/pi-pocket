// Formatting helpers, clock/countdown hooks, attachment/text splitting, and model label utilities.

import { useEffect, useState } from "preact/hooks";

/** Model lists past this many get a box to find a model by. */
export const MODEL_SEARCH_AT = 8;
/** Code blocks past this size show without colors: coloring them would hold up the conversation. */
export const COLOR_LIMIT = 200_000;

/** Copy text, with a fallback for plain-http addresses, where the clipboard API does not exist. */
export async function copyText(text) {
    if (navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text);
    }

    const area = document.createElement("textarea");

    area.value = text;
    area.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");

    area.remove();

    if (!ok) {
        throw new Error("Could not copy.");
    }
}

/** How full a context is, as Pi's own TUI colors its footer: `warn` above 70%, `err` above 90%. */
export function contextLevel(percent) {
    if (percent > 90) {
        return "err";
    }

    if (percent > 70) {
        return "warn";
    }

    return "";
}

export function formatTokens(count) {
    if (count === undefined || count === null) {
        return "?";
    }

    if (count >= 1_000_000) {
        return `${(count / 1_000_000).toFixed(count % 1_000_000 === 0 ? 0 : 1)}M`;
    }

    if (count >= 1000) {
        return `${Math.round(count / 1000)}k`;
    }

    return String(count);
}

/** How long ago `at` (ms) was, in words: "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function formatAgo(at) {
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));

    if (minutes < 1) {
        return "just now";
    }

    if (minutes < 60) {
        return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    }

    const hours = Math.round(minutes / 60);

    if (hours < 48) {
        return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    }

    return `${Math.round(hours / 24)} days ago`;
}

/** A span of time (ms), short: "18s", "2m 04s", "1h 02m". */
export function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));

    if (seconds < 60) {
        return `${seconds}s`;
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
    }

    return `${Math.floor(seconds / 3600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`;
}

export function formatBytes(bytes) {
    if (bytes < 1024) {
        return `${bytes} B`;
    }

    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }

    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Times as this device writes them, each format made once: making one costs more than using it, and a transcript
// writes a time for each message.
const TIME = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });
const DAY = new Intl.DateTimeFormat([], { month: "short", day: "numeric" });
const WEEKDAY = new Intl.DateTimeFormat([], { weekday: "short" });

/** Whether a date is today, on this device's clock. */
function isToday(date) {
    const now = new Date();

    return (
        date.getDate() === now.getDate() &&
        date.getMonth() === now.getMonth() &&
        date.getFullYear() === now.getFullYear()
    );
}

/** When something happened, on this device's clock: "10:42" today, "Oct 3 10:42" before. */
export function clockTime(date) {
    const time = TIME.format(date);

    return isToday(date) ? time : `${DAY.format(date)} ${time}`;
}

/** A time ahead, on this device's clock: "14:30" today, "Mon 09:00" this week, "Oct 20 09:00" later. */
export function formatWhen(ms) {
    const at = new Date(ms);
    const time = TIME.format(at);

    if (isToday(at)) {
        return time;
    }

    const day = ms - Date.now() < 6 * 86_400_000 ? WEEKDAY.format(at) : DAY.format(at);

    return `${day} ${time}`;
}

export function formatClock(clock) {
    const [hour, minute] = String(clock).split(":").map(Number);

    if (!Number.isInteger(hour) || !Number.isInteger(minute)) {
        return String(clock);
    }

    return TIME.format(new Date(2000, 0, 1, hour, minute));
}

export const WEEKDAYS = [1, 2, 3, 4, 5];
export const WEEKENDS = [0, 6];
const SHORT_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function repeatDays(days) {
    if (days.join() === WEEKDAYS.join()) {
        return "weekdays";
    }

    if (days.join() === WEEKENDS.join()) {
        return "weekends";
    }

    return days.map((day) => SHORT_DAYS[day]).join(", ");
}

function intervalText(minutes) {
    if (minutes % 1440 === 0) {
        return minutes === 1440 ? "every day" : `every ${minutes / 1440} days`;
    }

    if (minutes % 60 === 0) {
        return minutes === 60 ? "every hour" : `every ${minutes / 60} hours`;
    }

    return `every ${minutes} minutes`;
}

/** The server's `describeRepeat` writes 24-hour times: this one uses this device's clock format. */
export function repeatText(schedule) {
    const every = schedule.every;

    if (every === undefined) {
        return schedule.repeat;
    }

    if ("minutes" in every) {
        const window = every.window;

        return window === undefined
            ? intervalText(every.minutes)
            : `${intervalText(every.minutes)}, ${formatClock(window.from)} to ${formatClock(window.to)}${window.days === undefined ? "" : ` on ${repeatDays(window.days)}`}`;
    }

    return every.days === undefined
        ? `every day at ${formatClock(every.at)}`
        : `${repeatDays(every.days)} at ${formatClock(every.at)}`;
}

/**
 * How long until a time ahead, as a countdown: "12:04" under an hour (minutes and seconds), "2h 15m" under a day,
 * "1d 3h" after; "now" once it is due.
 */
export function countdown(ms, now = Date.now()) {
    const seconds = Math.max(0, Math.floor((ms - now) / 1000));

    if (seconds === 0) {
        return "now";
    }

    if (seconds < 3600) {
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    }

    const days = Math.floor(seconds / 86_400);
    const hours = Math.floor((seconds % 86_400) / 3600);

    return days > 0 ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3600) / 60)}m`;
}

/** The time now, which draws the component again each second while `on`: for a countdown that shows. */
export function useSecond(on = true) {
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
        if (!on) {
            return undefined;
        }

        let timer = 0;

        const tick = () => {
            setNow(Date.now());
            timer = setTimeout(tick, 1000 - (Date.now() % 1000));
        };

        tick();

        return () => clearTimeout(timer);
    }, [on]);

    return now;
}

/** The minute now, for what shows a time ago: a memo that keys on it draws again as the minute turns (`useMinute`). */
const minuteNow = () => Math.floor(Date.now() / 60_000);

/** Listeners to the minute's turn, and its timer while any listen. */
const minuteListeners = new Set();
let minuteTimer = 0;

function tickMinute() {
    minuteTimer = setTimeout(tickMinute, 60_000 - (Date.now() % 60_000));

    for (const listener of minuteListeners) {
        listener(minuteNow());
    }
}

/**
 * The minute now, which draws the component again as it turns: memoized rows that show "5m" would otherwise keep it.
 * One timer for every component that uses it.
 */
export function useMinute() {
    const [minute, setMinute] = useState(minuteNow);

    useEffect(() => {
        minuteListeners.add(setMinute);

        if (minuteListeners.size === 1) {
            minuteTimer = setTimeout(tickMinute, 60_000 - (Date.now() % 60_000));
        }

        // A minute that turned before this effect ran.
        setMinute(minuteNow());

        return () => {
            minuteListeners.delete(setMinute);

            if (minuteListeners.size === 0) {
                clearTimeout(minuteTimer);
            }
        };
    }, []);

    return minute;
}

export function timeAgo(ms) {
    const seconds = Math.max(0, (Date.now() - ms) / 1000);

    if (seconds < 45) {
        return "now";
    }

    if (seconds < 3600) {
        return `${Math.round(seconds / 60)}m`;
    }

    if (seconds < 86400) {
        return `${Math.round(seconds / 3600)}h`;
    }

    if (seconds < 86400 * 30) {
        return `${Math.round(seconds / 86400)}d`;
    }

    return new Date(ms).toLocaleDateString();
}

/** Markdown as plain text, for one-line previews such as a quote: no emphasis, code ticks, or markers. */
export function plainText(markdown) {
    return String(markdown ?? "")
        .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
        .replace(/`([^`]*)`/g, "$1")
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/(\*\*|__)(.+?)\1/g, "$2")
        .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,!?:;]|$)/gm, "$1$2")
        .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d+\.[ \t]+)/gm, "");
}

/** What separates a message to Pi from the list of files attached to it, which the server adds. */
export const ATTACHMENTS_HEADING = "\n\nAttached files (saved on the server):\n";

/**
 * A message to Pi in two: what the person wrote, and the list of attached files if any. One with files alone, sent
 * before 0.14.0, has the heading without the blank line before it.
 */
export function splitAttachments(text) {
    const whole = text.startsWith(ATTACHMENTS_HEADING.trimStart()) ? `\n\n${text}` : text;
    // The server puts the list last, so only the last heading counts, and never one inside a linked session's fenced
    // message: an answer that quotes the heading keeps all its words.
    const at = whole.lastIndexOf(ATTACHMENTS_HEADING);

    return at === -1 || at < whole.lastIndexOf("\n</linked-session-message>")
        ? [whole]
        : [whole.slice(0, at), whole.slice(at + ATTACHMENTS_HEADING.length)];
}

/** What a person wrote in a message to Pi, without the list of attached files. */
export function writtenText(entry) {
    return splitAttachments(entry.text)[0];
}

/** What Pi wrote in a reply: its text blocks, without thinking or tool calls. */
export function replyText(entry) {
    return entry.blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** `~/x` for paths under home, and friendly labels for Gondolin sandbox URIs. */
export function shortPath(path, home) {
    if (!path) {
        return "";
    }

    const sandbox = String(path).match(/^gondolin:\/\/([^/]+)(?:\/(.*))?$/);

    if (sandbox) {
        const sub = sandbox[2] && sandbox[2] !== "workspace" ? `/${sandbox[2]}` : "";

        return `sandbox:${sandbox[1]}${sub}`;
    }

    if (home && (path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`))) {
        return `~${path.slice(home.length)}`;
    }

    return path;
}

/** The short name of a model for chips: "Claude Opus 5.5" stays, long ids lose their date suffix. */
export function modelLabel(agent) {
    if (!agent?.model) {
        return "No model";
    }

    return agent.modelName ?? agent.model.modelId.replace(/-\d{8}$/, "");
}

/** A model's name as the composer's chip says it: "opus 5.5" for "Anthropic: Claude Opus 5.5". */
export const shortModelName = (name) =>
    name
        // A provider's own prefix ("Anthropic: Claude Opus 4.5"), then the family's name.
        .replace(/^[^:]{1,24}:\s*/, "")
        .replace(/^(?:anthropic\s+)?claude\s+/i, "")
        .toLowerCase();

/** Posted JSON laid out for people (Pi gets it compact); anything else as it came. */
export function readable(text) {
    try {
        return JSON.stringify(JSON.parse(text), null, 2);
    } catch {
        return text;
    }
}
