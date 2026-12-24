export const MAX_TEXT_CHARS = 2000;

const DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const SMALL = [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES = ["", "thousand", "million", "billion", "trillion"];
const ORDINAL_SPECIAL: Record<string, string> = {
    one: "first",
    two: "second",
    three: "third",
    five: "fifth",
    eight: "eighth",
    nine: "ninth",
    twelve: "twelfth",
};

function chunkWords(n: number): string {
    if (n === 0) {
        return "";
    }

    if (n < 20) {
        return SMALL[n]!;
    }

    if (n < 100) {
        const tens = Math.floor(n / 10);
        const ones = n % 10;

        return ones === 0 ? TENS[tens]! : `${TENS[tens]}-${SMALL[ones]}`;
    }

    const hundred = Math.floor(n / 100);
    const rest = n % 100;
    const head = `${SMALL[hundred]} hundred`;

    return rest === 0 ? head : `${head} ${chunkWords(rest)}`;
}

export function cardinalWords(value: number): string {
    if (!Number.isSafeInteger(value)) {
        throw new Error("Number is outside the safe integer range");
    }

    if (value === 0) {
        return "zero";
    }

    const negative = value < 0;
    let n = Math.abs(value);
    const parts: string[] = [];
    let scale = 0;

    while (n > 0) {
        const chunk = n % 1000;

        if (chunk !== 0) {
            const words = chunkWords(chunk);

            parts.unshift(SCALES[scale] === "" ? words : `${words} ${SCALES[scale]}`);
        }

        n = Math.floor(n / 1000);
        scale += 1;
    }

    const result = parts.join(" ");

    return negative ? `minus ${result}` : result;
}

function ordinalWord(word: string): string {
    if (ORDINAL_SPECIAL[word] !== undefined) {
        return ORDINAL_SPECIAL[word]!;
    }

    if (word.endsWith("y")) {
        return `${word.slice(0, -1)}ieth`;
    }

    return `${word}th`;
}

export function ordinalWords(value: number): string {
    const words = cardinalWords(value);
    const split = words.lastIndexOf("-");
    const space = words.lastIndexOf(" ");
    const cut = Math.max(split, space);

    if (cut === -1) {
        return ordinalWord(words);
    }

    return `${words.slice(0, cut + 1)}${ordinalWord(words.slice(cut + 1))}`;
}

const MONTHS = [
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

const spokenInt = (n: number): string => cardinalWords(n).replace(/,/g, "");

function yearToWords(year: number): string {
    const century = Math.floor(year / 100);
    const rem = year % 100;

    if (year >= 2000 && year <= 2009) {
        return rem === 0 ? "two thousand" : `two thousand ${DIGITS[rem]}`;
    }

    const hi = spokenInt(century);

    if (rem === 0) {
        return `${hi} hundred`;
    }

    if (rem < 10) {
        return `${hi} oh ${DIGITS[rem]}`;
    }

    return `${hi} ${spokenInt(rem)}`;
}

function decadeTailToWords(tensDigit: number): string {
    if (tensDigit === 0) {
        return "hundreds";
    }

    if (tensDigit === 1) {
        return "tens";
    }

    return `${spokenInt(tensDigit * 10).slice(0, -1)}ies`;
}

function decadeToWords(century: number, tensDigit: number): string {
    if (century === 20 && tensDigit === 0) {
        return "two thousands";
    }

    return `${spokenInt(century)} ${decadeTailToWords(tensDigit)}`;
}

function timeToWords(hour: number, minute: number, rawMeridiem?: string): string {
    const hourWords = integerToWords(String(hour));
    const meridiem =
        rawMeridiem === undefined ? "" : rawMeridiem.toLowerCase().startsWith("a") ? " AM" : " PM";

    if (minute === 0) {
        if (meridiem !== "") {
            return `${hourWords}${meridiem}`;
        }

        return hour >= 1 && hour <= 12 ? `${hourWords} o'clock` : `${hourWords} hundred`;
    }

    if (minute < 10) {
        return `${hourWords} oh ${DIGITS[minute]}${meridiem}`;
    }

    return `${hourWords} ${integerToWords(String(minute))}${meridiem}`;
}

function isPlainYear(raw: string): boolean {
    if (!/^(?:19|20)\d\d$/.test(raw)) {
        return false;
    }

    const value = Number(raw);

    return value >= 1900 && value <= 2099;
}

function integerToWords(raw: string): string {
    const cleaned = raw.replace(/,/g, "");

    if (!/^\d+$/.test(cleaned)) {
        return raw;
    }

    const value = Number(cleaned);

    if (
        (cleaned.length > 1 && cleaned.startsWith("0")) ||
        !Number.isSafeInteger(value) ||
        value > 999_999_999_999_999
    ) {
        return [...cleaned].map((d) => DIGITS[Number(d)]).join(" ");
    }

    return spokenInt(value);
}

function numberToWords(raw: string): string {
    const negative = raw.startsWith("-");
    const unsigned = negative ? raw.slice(1) : raw;
    const dot = unsigned.indexOf(".");

    let spoken: string;

    if (dot === -1) {
        spoken = integerToWords(unsigned);
    } else {
        const intPart = unsigned.slice(0, dot);
        const fracPart = unsigned.slice(dot + 1);
        const intWords = intPart === "" ? "zero" : integerToWords(intPart);
        const fracWords = [...fracPart].map((d) => DIGITS[Number(d)] ?? d).join(" ");

        spoken = `${intWords} point ${fracWords}`;
    }

    return negative ? `minus ${spoken}` : spoken;
}

function ordinalToWords(raw: string): string {
    const cleaned = raw.replace(/,/g, "");
    const value = Number(cleaned);

    if (
        !/^\d+$/.test(cleaned) ||
        (cleaned.length > 1 && cleaned.startsWith("0")) ||
        !Number.isSafeInteger(value) ||
        value > 999_999_999_999_999
    ) {
        return integerToWords(raw);
    }

    return ordinalWords(value);
}

const UNITS: Readonly<Record<string, [string, string]>> = {
    kb: ["kilobyte", "kilobytes"],
    kib: ["kilobyte", "kilobytes"],
    mb: ["megabyte", "megabytes"],
    mib: ["megabyte", "megabytes"],
    gb: ["gigabyte", "gigabytes"],
    gib: ["gigabyte", "gigabytes"],
    tb: ["terabyte", "terabytes"],
    tib: ["terabyte", "terabytes"],
    ms: ["millisecond", "milliseconds"],
    sec: ["second", "seconds"],
    secs: ["second", "seconds"],
    s: ["second", "seconds"],
    min: ["minute", "minutes"],
    mins: ["minute", "minutes"],
    hr: ["hour", "hours"],
    hrs: ["hour", "hours"],
    hz: ["hertz", "hertz"],
    khz: ["kilohertz", "kilohertz"],
    mhz: ["megahertz", "megahertz"],
    ghz: ["gigahertz", "gigahertz"],
    mm: ["millimeter", "millimeters"],
    cm: ["centimeter", "centimeters"],
    km: ["kilometer", "kilometers"],
    mg: ["milligram", "milligrams"],
    kg: ["kilogram", "kilograms"],
};

const CODE_EXTENSIONS = new Set([
    "ts",
    "tsx",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "json",
    "md",
    "css",
    "html",
    "py",
    "sh",
    "rs",
    "go",
    "yml",
    "yaml",
    "toml",
    "sql",
    "onnx",
    "wav",
    "txt",
]);

function unitLabel(amount: string, unit: string): string {
    const entry = UNITS[unit.toLowerCase()];

    if (entry === undefined) {
        return unit;
    }

    const value = Number(amount.replace(/,/g, ""));

    return value === 1 ? entry[0] : entry[1];
}

function capText(text: string, maxChars: number): string {
    if (text.length <= maxChars) {
        return text;
    }

    const slice = text.slice(0, maxChars);
    const cut = slice.lastIndexOf(" ");

    return (cut > maxChars * 0.7 ? slice.slice(0, cut) : slice).trimEnd();
}

export function normalizeSpeechText(input: string, maxChars = MAX_TEXT_CHARS): string {
    let text = String(input ?? "")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
        .replace(/```[\s\S]*?```/g, "a code block")
        .replace(/`([^`\n]+)`/g, "$1")
        .replace(/\r\n?/g, "\n")
        .replace(/[’‘]/g, "'")
        .replace(/[“”]/g, '"')
        .replace(/\s+/g, " ")
        .trim();

    if (text === "") {
        return "";
    }

    text = capText(text, maxChars);

    text = text.replace(/\bhttps?:\/\/([^\s/]+)[^\s]*/gi, (_match, host: string) =>
        host.replace(/^www\./i, "").replace(/\./g, " dot "),
    );

    text = text.replace(/\b(v)?(\d+\.\d+(?:\.\d+)+)\b/gi, (_match, v: string | undefined, ver) => {
        const parts = String(ver)
            .split(".")
            .map((part) => integerToWords(part))
            .join(" point ");

        return v ? `version ${parts}` : parts;
    });

    text = text.replace(/\b[\w.-]+(?:\/[\w.-]+)+\b/g, (path) =>
        path
            .split("/")
            .map((segment) => {
                const dot = segment.lastIndexOf(".");

                if (dot > 0 && CODE_EXTENSIONS.has(segment.slice(dot + 1).toLowerCase())) {
                    return `${segment.slice(0, dot)} dot ${segment.slice(dot + 1)}`;
                }

                return segment;
            })
            .join(" "),
    );

    text = text.replace(/\b([A-Za-z][\w-]*)\.([A-Za-z]{2,4})\b/g, (match, stem: string, ext) =>
        CODE_EXTENSIONS.has(String(ext).toLowerCase()) ? `${stem} dot ${ext}` : match,
    );

    text = text.replace(
        /\b(1\d{3}|20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b(?![\d-])/g,
        (_match, year: string, month: string, day: string) =>
            `${MONTHS[Number(month)]} ${ordinalToWords(String(Number(day)))}, ${yearToWords(Number(year))}`,
    );

    text = text.replace(/\b(1[89]|20)([0-9])0s\b/g, (_match, century: string, tens: string) =>
        decadeToWords(Number(century), Number(tens)),
    );
    text = text.replace(
        /(^|[\s(])'([2-9])0s\b/g,
        (_match, lead: string, tens: string) => `${lead}${decadeTailToWords(Number(tens))}`,
    );
    text = text.replace(
        /\b(the\s+)([2-9])0s\b/gi,
        (_match, lead: string, tens: string) => `${lead}${decadeTailToWords(Number(tens))}`,
    );

    text = text.replace(
        /(^|[\s(])([01]?\d|2[0-3]):([0-5]\d)(?!:\d|\d)(?:\s*(a\.m\.|p\.m\.|am|pm)(?=$|[\s.,!?;:)\]]))?/gi,
        (_match, lead: string, hh: string, mm: string, meridiem: string | undefined) =>
            `${lead}${timeToWords(Number(hh), Number(mm), meridiem)}`,
    );

    text = text.replace(
        /(^|[\s(])#(\d{1,3}(?:,\d{3})*|\d+)\b/g,
        (_match, lead: string, num: string) => `${lead}number ${integerToWords(num)}`,
    );

    text = text
        .replace(/\s*(?:=>|->)\s*/g, " to ")
        .replace(/\s*!==?\s*/g, " not equal to ")
        .replace(/\s*>=\s*/g, " greater than or equal to ")
        .replace(/\s*<=\s*/g, " less than or equal to ")
        .replace(/\s*===?\s*/g, " equals ")
        .replace(/\s*=\s*/g, " equals ")
        .replace(/(\w)\s*&\s*(\w)/g, "$1 and $2");

    text = text.replace(
        /(^|[\s(])\$(\d{1,3}(?:,\d{3})*|\d+)(?:-|(?:\s*–\s*))\$(\d{1,3}(?:,\d{3})*|\d+)\b/g,
        (_match, lead: string, a: string, b: string) =>
            `${lead}${integerToWords(a)} to ${integerToWords(b)} dollars`,
    );

    text = text.replace(
        /(^|[\s(])(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?:-|(?:\s*–\s*))(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)(?=$|[\s.,!?;:)\/%]|(?:\s*(?:KiB|MiB|GiB|TiB|kHz|MHz|GHz|KB|MB|GB|TB|Hz|ms|secs?|mins?|hrs?|km|cm|mm|kg|mg)\b)|(?:\s+s\b))/g,
        (_match, lead: string, a: string, b: string) => {
            if (isPlainYear(a) && isPlainYear(b)) {
                return `${lead}${yearToWords(Number(a))} to ${yearToWords(Number(b))}`;
            }

            return `${lead}${numberToWords(a)} to ${b}`;
        },
    );

    text = text.replace(/\s*[–—]\s*/g, ", ");

    text = text.replace(
        /(-?)\$(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?\b/g,
        (_match, sign: string, dollars: string, cents: string | undefined) => {
            const prefix = sign ? "minus " : "";
            const dollarVal = Number(dollars.replace(/,/g, ""));
            const dollarText = `${integerToWords(dollars)} ${dollarVal === 1 ? "dollar" : "dollars"}`;

            if (cents === undefined || cents === "00") {
                return `${prefix}${dollarText}`;
            }

            const centVal = Number(cents);
            const centText = `${integerToWords(String(centVal))} ${centVal === 1 ? "cent" : "cents"}`;

            return `${prefix}${dollarText} and ${centText}`;
        },
    );

    text = text.replace(
        /(^|[\s(])(-?\d+(?:\.\d+)?)\s*°\s*([CF])?\b/g,
        (_match, lead: string, num: string, scale: string | undefined) => {
            const label =
                scale === "C"
                    ? "degrees Celsius"
                    : scale === "F"
                      ? "degrees Fahrenheit"
                      : "degrees";

            return `${lead}${numberToWords(num)} ${label}`;
        },
    );

    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)%/g,
        (_match, lead: string, num: string) => `${lead}${numberToWords(num)} percent`,
    );

    text = text.replace(
        /(^|[\s(])(\d+(?:\.\d+)?)[x×]\b/g,
        (_match, lead: string, num: string) => `${lead}${numberToWords(num)} times`,
    );

    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)\s*(KiB|MiB|GiB|TiB|kHz|MHz|GHz|KB|MB|GB|TB|Hz|ms|secs?|mins?|hrs?|km|cm|mm|kg|mg)\b/g,
        (_match, lead: string, num: string, unit: string) =>
            `${lead}${numberToWords(num)} ${unitLabel(num, unit)}`,
    );

    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)\s+s\b/g,
        (_match, lead: string, num: string) =>
            `${lead}${numberToWords(num)} ${unitLabel(num, "s")}`,
    );
    text = text.replace(
        /(^|[\s(])(-?\d+\.\d+)s\b/g,
        (_match, lead: string, num: string) =>
            `${lead}${numberToWords(num)} ${unitLabel(num, "s")}`,
    );

    text = text.replace(/\b(\d{1,3}(?:,\d{3})*|\d+)(?:st|nd|rd|th)\b/gi, (_match, num: string) =>
        ordinalToWords(num),
    );

    text = text.replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g, (id) =>
        id.replace(/_+/g, " "),
    );
    text = text.replace(/\b[A-Za-z][A-Za-z0-9]*\b/g, (word) => {
        if (!/[a-z][A-Z]/.test(word)) {
            return word;
        }

        return word
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .replace(/([a-z])([A-Z])/g, "$1 $2")
            .toLowerCase();
    });

    text = text.replace(
        /(^|[\s(])(19\d\d|20\d\d)(?=$|[\s.,!?;:)\]])(?!\s+(?:bytes|samples|pixels|px|tokens|lines|files|chars|characters|items|tests|rows|entries|commits|warnings|errors|requests)\b)/gi,
        (_match, lead: string, year: string) => `${lead}${yearToWords(Number(year))}`,
    );

    text = text.replace(
        /(^|[\s(])(-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?)(?=$|[\s.,!?;:)\]])/g,
        (_match, lead: string, num: string) => `${lead}${numberToWords(num)}`,
    );

    text = text
        .replace(/\s+([.,!?;:])/g, "$1")
        .replace(/\s+/g, " ")
        .trim();

    return capText(text, maxChars * 2);
}
