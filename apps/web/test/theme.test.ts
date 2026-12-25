import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "vitest";

const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
const css = readFileSync(join(srcRoot, "styles", "app.css"), "utf8");

function themeVars(theme: string): Record<string, string> {
    const match = css.match(new RegExp(`\\[data-theme="${theme}"\\]\\s*\\{([^}]*)\\}`));

    assert.ok(match, `missing ${theme} theme block`);

    const vars: Record<string, string> = {};

    for (const declaration of match[1].split(";")) {
        const [name, value] = declaration.split(":");

        if (name?.trim().startsWith("--") && value) {
            vars[name.trim()] = value.trim();
        }
    }

    return vars;
}

function luminance(hex: string): number {
    const value = hex.replace("#", "");
    const channels = [0, 2, 4].map((offset) => {
        const channel = Number.parseInt(value.slice(offset, offset + 2), 16) / 255;

        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });

    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground: string, background: string): number {
    const left = luminance(foreground);
    const right = luminance(background);
    const lighter = Math.max(left, right);
    const darker = Math.min(left, right);

    return (lighter + 0.05) / (darker + 0.05);
}

function blend(foreground: string, background: string, alpha: number): string {
    const front = foreground.replace("#", "");
    const back = background.replace("#", "");
    const channels = [0, 2, 4].map((offset) => {
        const value = Math.round(
            Number.parseInt(front.slice(offset, offset + 2), 16) * alpha +
                Number.parseInt(back.slice(offset, offset + 2), 16) * (1 - alpha),
        );

        return value.toString(16).padStart(2, "0");
    });

    return `#${channels.join("")}`;
}

function sourceFiles(dir: string): string[] {
    const files: string[] = [];

    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);

        if (entry.isDirectory()) {
            files.push(...sourceFiles(path));
        } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
            files.push(path);
        }
    }

    return files;
}

describe("theme tokens and layout sanity", () => {
    for (const theme of ["pocket", "lantern"]) {
        test(`${theme} theme meets WCAG contrast checks`, () => {
            const vars = themeVars(theme);
            const pairs: [string, string][] = [
                ["--text", "--bg"],
                ["--text", "--surface"],
                ["--text", "--surface-subtle"],
                ["--muted", "--surface"],
                ["--muted", "--bg"],
                ["--accent-text", "--accent"],
                ["--accent", "--surface-subtle"],
                ["--focus-ring", "--bg"],
                ["--focus-ring", "--surface"],
                ["--focus-ring", "--surface-subtle"],
                ["--danger", "--surface"],
                ["--danger-text", "--danger"],
                ["--success", "--surface"],
                ["--success", "--surface-subtle"],
                ["--warning", "--surface"],
                ["--warning", "--surface-subtle"],
                ["--code-text", "--code-bg"],
            ];

            for (const [foreground, background] of pairs) {
                assert.ok(vars[foreground], `${theme} missing ${foreground}`);
                assert.ok(vars[background], `${theme} missing ${background}`);
                assert.ok(
                    contrast(vars[foreground], vars[background]) >= 4.5,
                    `${theme} ${foreground} on ${background} has low contrast`,
                );
            }

            const successBadge = blend(vars["--success"], vars["--surface-subtle"], 0.1);
            const warningBadge = blend(vars["--warning"], vars["--surface-subtle"], 0.1);
            const dangerHover = blend(vars["--danger"], vars["--surface"], 0.9);
            const accentHover = blend(vars["--accent"], vars["--surface"], 0.9);

            assert.ok(
                contrast(vars["--success"], successBadge) >= 4.5,
                `${theme} success badge has low contrast`,
            );
            assert.ok(
                contrast(vars["--warning"], warningBadge) >= 4.5,
                `${theme} warning badge has low contrast`,
            );
            assert.ok(
                contrast(vars["--danger-text"], dangerHover) >= 4.5,
                `${theme} danger button hover has low contrast`,
            );
            assert.ok(
                contrast(vars["--accent-text"], accentHover) >= 4.5,
                `${theme} primary button hover has low contrast`,
            );
            assert.notEqual(
                vars["--focus-ring"],
                vars["--accent"],
                `${theme} focus ring must differ from accent color`,
            );
            assert.notEqual(
                vars["--focus-ring"],
                vars["--surface-subtle"],
                `${theme} focus ring must differ from hover surface color`,
            );
        });
    }

    test("uses only the md breakpoint and provides mobile drawer plus desktop rail", () => {
        assert.equal(/@media/.test(css), false);

        for (const file of sourceFiles(srcRoot)) {
            const content = readFileSync(file, "utf8");

            assert.equal(
                /\b(?:sm|lg|xl|2xl):/.test(content),
                false,
                `${file} uses a non-md responsive breakpoint`,
            );
        }

        const app = readFileSync(join(srcRoot, "App.tsx"), "utf8");

        assert.match(app, /md:flex-row/);
        assert.match(app, /w-72/);
        assert.match(app, /fixed inset-0/);
        assert.match(app, /md:flex/);
    });

    test("uses fluid layout tokens and avoids uncapped wide widths", () => {
        assert.match(css, /--sidebar-width:\s*clamp\(/);
        assert.match(css, /--panel-width:\s*clamp\(/);
        assert.match(css, /max-width:\s*100%/);

        for (const file of sourceFiles(srcRoot)) {
            const content = readFileSync(file, "utf8");

            assert.equal(
                /\b(?:md:)?w-(?:80|96)\b/.test(content),
                false,
                `${file} uses an uncapped fixed width (w-80/w-96); use w-[min(...,calc(100vw-...))] or fluid Flex/Grid`,
            );
            assert.equal(
                /\b(?:md:)?w-\[\d+(?:\.\d+)?(?:rem|px)\]/.test(content),
                false,
                `${file} uses a hardcoded rem/px width; wrap with min(..., calc(100vw - ...)) or clamp(...)`,
            );
        }
    });
});
