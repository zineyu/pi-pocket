// The one copy of the color math: the server imports it through design/color.ts, and the System view loads it as it is.
// Color parsing and CSS Color 4 space conversions are delegated to `culori`.
// Wide-gamut colors are clipped to sRGB per channel: exact for WCAG contrast, close enough for a swatch.
import { colorsNamed, converter, parse, wcagLuminance } from "culori";

export const NAMED_COLORS = new Map(
    Object.entries(colorsNamed).map(([name, value]) => [
        name,
        `#${value.toString(16).padStart(6, "0")}`,
    ]),
);

const clamp = (value, low = 0, high = 1) => Math.min(high, Math.max(low, value));
const asRgb = converter("rgb");
const asOklab = converter("oklab");
const asOklch = converter("oklch");

const toCuloriRgb = ({ r, g, b, a }) => ({ mode: "rgb", r, g, b, alpha: a });

const toRgba = (parsed) => {
    const rgb = asRgb(parsed);

    if (rgb === undefined) {
        return undefined;
    }

    return {
        r: clamp(rgb.r ?? 0),
        g: clamp(rgb.g ?? 0),
        b: clamp(rgb.b ?? 0),
        a: clamp(rgb.alpha ?? 1),
    };
};

export const decodeSrgb = (v) =>
    Math.sign(v) *
    (Math.abs(v) <= 0.04045 ? Math.abs(v) / 12.92 : ((Math.abs(v) + 0.055) / 1.055) ** 2.4);

export const encodeSrgb = (v) =>
    Math.sign(v) *
    (Math.abs(v) <= 0.0031308 ? 12.92 * Math.abs(v) : 1.055 * Math.abs(v) ** (1 / 2.4) - 0.055);

export function fromOklab(l, a, b, alpha) {
    return toRgba({ mode: "oklab", l, a, b, alpha }) ?? { r: 0, g: 0, b: 0, a: clamp(alpha) };
}

function parseHexStrict(text) {
    return /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(text);
}

// A string in any CSS color syntax, or a DTCG color object. `currentColor`, `var()`, and `color-mix()` have no
// value of their own: undefined.
export function parseColor(input) {
    if (typeof input === "string") {
        const trimmed = input.trim();

        if (trimmed === "") {
            return undefined;
        }

        const parsed = parse(trimmed);

        return parsed === undefined ? undefined : toRgba(parsed);
    }

    const object = colorObjectCss(input);

    return "css" in object ? parseColor(object.css) : undefined;
}

export function num(value, digits = 4) {
    const text = String(Number(value.toFixed(digits)));

    return text === "-0" ? "0" : text;
}

const byte = (value) => Math.round(clamp(value) * 255);

export function toHex(color) {
    const hex = (value) => byte(value).toString(16).padStart(2, "0");
    const base = `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`;

    return color.a < 1 ? `${base}${hex(color.a)}` : base;
}

export function over(color, backdrop) {
    const a = color.a + backdrop.a * (1 - color.a);

    if (a === 0) {
        return { r: 0, g: 0, b: 0, a: 0 };
    }

    const mix = (top, bottom) => (top * color.a + bottom * backdrop.a * (1 - color.a)) / a;

    return {
        r: mix(color.r, backdrop.r),
        g: mix(color.g, backdrop.g),
        b: mix(color.b, backdrop.b),
        a,
    };
}

export function luminance(color) {
    return wcagLuminance(toCuloriRgb(color));
}

// A translucent foreground is composited over the background, a translucent background over `page`.
export function contrastRatio(foreground, background, page = { r: 1, g: 1, b: 1, a: 1 }) {
    const back = over(background, page);
    const front = over(foreground, back);
    const [high, low] = [luminance(front), luminance(back)].sort((a, b) => b - a);

    return (high + 0.05) / (low + 0.05);
}

export function oklabOf(color) {
    const lab = asOklab(toCuloriRgb(color));

    return [lab.l ?? 0, lab.a ?? 0, lab.b ?? 0];
}

export function toOklch(color) {
    const lch = asOklch(toCuloriRgb(color));
    const chroma = lch.c ?? 0;
    const hue = chroma < 0.0004 ? 0 : (((lch.h ?? 0) % 360) + 360) % 360;

    return { l: lch.l ?? 0, c: chroma, h: hue };
}

const PERCENT_SPACES = new Set(["hsl", "hwb"]);
const FUNCTION_SPACES = new Set(["hsl", "hwb", "lab", "lch", "oklab", "oklch"]);
const COLOR_SPACES = [
    "srgb",
    "srgb-linear",
    "hsl",
    "hwb",
    "lab",
    "lch",
    "oklab",
    "oklch",
    "display-p3",
    "a98-rgb",
    "rec2020",
    "xyz-d65",
    "xyz-d50",
];

export function colorObjectCss(value) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return { error: "a color object must be { colorSpace, components, alpha? }" };
    }

    const { colorSpace, components, alpha, hex } = value;

    if (typeof colorSpace !== "string" || !COLOR_SPACES.includes(colorSpace)) {
        return {
            error: `colorSpace must be one of ${COLOR_SPACES.join(", ")}${typeof colorSpace === "string" ? ` (got "${colorSpace.slice(0, 30)}")` : ""}`,
        };
    }

    if (
        !Array.isArray(components) ||
        components.length !== 3 ||
        !components.every((c) => c === "none" || (typeof c === "number" && Number.isFinite(c)))
    ) {
        return { error: `components must be an array of 3 numbers (or "none") for ${colorSpace}` };
    }

    if (alpha !== undefined && (typeof alpha !== "number" || !(alpha >= 0 && alpha <= 1))) {
        return { error: "alpha must be a number from 0 to 1" };
    }

    if (hex !== undefined && (typeof hex !== "string" || !parseHexStrict(hex.toLowerCase()))) {
        return { error: "hex must be a color such as #7aa2f7" };
    }

    const unit = PERCENT_SPACES.has(colorSpace) ? ["", "%", "%"] : ["", "", ""];
    const parts = components.map((c, at) => (c === "none" ? "none" : `${num(c)}${unit[at]}`));
    const tail = alpha === undefined || alpha === 1 ? "" : ` / ${num(alpha)}`;

    if (colorSpace === "srgb") {
        const [r, g, b] = components.map((c) => (c === "none" ? 0 : c));

        return {
            css:
                tail === ""
                    ? toHex({ r, g, b, a: 1 })
                    : `rgb(${byte(r)} ${byte(g)} ${byte(b)}${tail})`,
        };
    }

    if (FUNCTION_SPACES.has(colorSpace)) {
        return { css: `${colorSpace}(${parts.join(" ")}${tail})` };
    }

    return { css: `color(${colorSpace} ${parts.join(" ")}${tail})` };
}

export function toOklchText(color) {
    const { l, c, h } = toOklch(color);
    const round = (value, digits) => String(Math.round(value * 10 ** digits) / 10 ** digits);
    const alpha = color.a < 1 ? ` / ${round(color.a, 2)}` : "";

    return `oklch(${round(l, 3)} ${round(c, 3)} ${round(h, 1)}${alpha})`;
}

export const toRgbText = ({ r, g, b, a }) =>
    `rgb(${byte(r)} ${byte(g)} ${byte(b)}${a < 1 ? ` / ${Math.round(a * 100) / 100}` : ""})`;

export function swatchCss(value) {
    const color = parseColor(value);

    return color === undefined ? "" : toRgbText(color);
}

// The DTCG value for `color` in the same dialect as `like`: an object (2025.10) when `like` is one, else a hex string.
export function writeColor(color, like) {
    if (typeof like === "object" && like !== null && !Array.isArray(like)) {
        const next = {
            colorSpace: "srgb",
            components: [color.r, color.g, color.b].map(
                (each) => Math.round((byte(each) / 255) * 10000) / 10000,
            ),
            hex: toHex({ ...color, a: 1 }),
        };

        return color.a < 1 ? { ...next, alpha: Math.round(color.a * 1000) / 1000 } : next;
    }

    return toHex(color);
}

export function grade(ratio, min = 4.5) {
    return {
        ratio,
        min,
        pass: ratio >= min,
        level: ratio >= 7 ? "AAA" : ratio >= 4.5 ? "AA" : ratio >= 3 ? "AA large" : "Fail",
    };
}

// Rounded down, so a 4.49 never reads as 4.5.
export const ratioText = (ratio) => `${Math.floor(ratio * 10) / 10}:1`;
