import { AppError } from "@pi-pocket/shared";

interface Duration {
    readonly ms: number;
}

function parseDurationUnit(unit: string): number | undefined {
    switch (unit.toLowerCase()) {
        case "ms":
            return 1;
        case "s":
        case "sec":
        case "second":
        case "seconds":
            return 1_000;
        case "m":
        case "min":
        case "minute":
        case "minutes":
            return 60_000;
        case "h":
        case "hr":
        case "hour":
        case "hours":
            return 3_600_000;
        case "d":
        case "day":
        case "days":
            return 86_400_000;
        default:
            return undefined;
    }
}

function parseDuration(text: string): Duration | undefined {
    const match = /^(\d+(?:\.\d+)?)\s*([a-zA-Z]+)$/.exec(text.trim());

    if (match === null) {
        return undefined;
    }

    const unit = parseDurationUnit(match[2]!);
    const amount = Number(match[1]);

    if (unit === undefined || !Number.isFinite(amount) || amount <= 0) {
        return undefined;
    }

    return { ms: Math.round(amount * unit) };
}

type CronMatcher = (date: Date) => boolean;

function parseCronField(field: string, min: number, max: number, sundaySeven = false): Set<number> {
    const values = new Set<number>();
    const tokens = field.split(",");

    for (const token of tokens) {
        const [rangePart, stepPart] = token.split("/");
        const step = stepPart === undefined ? 1 : Number(stepPart);

        if (!Number.isInteger(step) || step <= 0 || rangePart === undefined) {
            throw new AppError("invalid", `Invalid cron field: ${field}`);
        }

        let start: number;
        let end: number;

        if (rangePart === "*") {
            start = min;
            end = max;
        } else if (rangePart.includes("-")) {
            const [a, b] = rangePart.split("-");
            start = Number(a);
            end = Number(b);
        } else {
            start = Number(rangePart);
            end = stepPart === undefined ? start : max;
        }

        if (
            !Number.isInteger(start) ||
            !Number.isInteger(end) ||
            start < min ||
            end > max ||
            start > end
        ) {
            throw new AppError("invalid", `Invalid cron field: ${field}`);
        }

        for (let value = start; value <= end; value += step) {
            values.add(sundaySeven && value === 7 ? 0 : value);
        }
    }

    if (values.size === 0) {
        throw new AppError("invalid", `Invalid cron field: ${field}`);
    }

    return values;
}

function cronMatcher(expression: string): { match: CronMatcher; stepMs: number } {
    const fields = expression.trim().split(/\s+/);

    if (fields.length !== 5 && fields.length !== 6) {
        throw new AppError("invalid", "Cron schedules need 5 or 6 fields");
    }

    const withSeconds = fields.length === 6;
    const offset = withSeconds ? 1 : 0;
    const seconds = withSeconds ? parseCronField(fields[0]!, 0, 59) : new Set([0]);
    const minutes = parseCronField(fields[offset]!, 0, 59);
    const hours = parseCronField(fields[offset + 1]!, 0, 23);
    const days = parseCronField(fields[offset + 2]!, 1, 31);
    const months = parseCronField(fields[offset + 3]!, 1, 12);
    const weekdays = parseCronField(fields[offset + 4]!, 0, 7, true);
    const anyDay = fields[offset + 2] === "*";
    const anyWeekday = fields[offset + 4] === "*";

    const match = (date: Date): boolean => {
        const dayMatches = days.has(date.getUTCDate());
        const weekdayMatches = weekdays.has(date.getUTCDay());

        return (
            seconds.has(date.getUTCSeconds()) &&
            minutes.has(date.getUTCMinutes()) &&
            hours.has(date.getUTCHours()) &&
            months.has(date.getUTCMonth() + 1) &&
            (anyDay || anyWeekday ? dayMatches && weekdayMatches : dayMatches || weekdayMatches)
        );
    };

    return { match, stepMs: withSeconds ? 1_000 : 60_000 };
}

function nextCronTime(expression: string, after: number): number {
    const { match, stepMs } = cronMatcher(expression);
    const start = Math.floor(after / stepMs) * stepMs + stepMs;
    const maxIterations = stepMs === 1_000 ? 7 * 24 * 60 * 60 : 370 * 24 * 60;

    for (let index = 0; index < maxIterations; index += 1) {
        const candidate = start + index * stepMs;

        if (match(new Date(candidate))) {
            return candidate;
        }
    }

    throw new AppError("invalid", "Cron schedule has no matching time in the search window");
}

export type ScheduleSpec =
    | { kind: "once"; at: number }
    | { kind: "interval"; everyMs: number }
    | { kind: "cron"; expression: string };

export function parseScheduleSpec(cronOrAt: string, now: number): ScheduleSpec {
    const text = cronOrAt.trim();

    if (text.length === 0) {
        throw new AppError("invalid", "A schedule time is required");
    }

    if (/^\d{10,17}$/.test(text)) {
        const numeric = Number(text);
        const at = text.length <= 10 ? numeric * 1_000 : numeric;

        if (!Number.isFinite(at)) {
            throw new AppError("invalid", "Invalid schedule timestamp");
        }

        return { kind: "once", at };
    }

    if (/^\d{4}-\d{2}-\d{2}(?:[T\s].*)?$/.test(text)) {
        const at = Date.parse(text);

        if (!Number.isFinite(at)) {
            throw new AppError("invalid", `Invalid schedule time: ${text}`);
        }

        return { kind: "once", at };
    }

    if (text.toLowerCase().startsWith("in ")) {
        const duration = parseDuration(text.slice(3));

        if (duration === undefined) {
            throw new AppError("invalid", `Invalid schedule delay: ${text}`);
        }

        return { kind: "once", at: now + duration.ms };
    }

    if (text.toLowerCase().startsWith("every ")) {
        const duration = parseDuration(text.slice(6));

        if (duration === undefined) {
            throw new AppError("invalid", `Invalid schedule interval: ${text}`);
        }

        return { kind: "interval", everyMs: duration.ms };
    }

    const fields = text.split(/\s+/);

    if (fields.length === 5 || fields.length === 6) {
        // Validate fields eagerly so bad cron expressions fail at creation.
        cronMatcher(text);

        return { kind: "cron", expression: text };
    }

    throw new AppError("invalid", `Invalid schedule time: ${text}`);
}

export function nextScheduleTime(spec: ScheduleSpec, after: number): number | null {
    switch (spec.kind) {
        case "once":
            return spec.at;
        case "interval":
            return after + spec.everyMs;
        case "cron":
            return nextCronTime(spec.expression, after);
    }
}
