// @vitest-environment jsdom
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { renderMarkdown } from "../src/lib/markdown";

describe("markdown rendering", () => {
    test("sanitizes XSS payloads with DOMPurify", () => {
        const html = renderMarkdown(
            [
                'Hello <img src=x onerror="alert(1)">',
                "<script>alert(1)</script>",
                "[link](javascript:alert(1))",
                '<a href="javascript:alert(1)">bad</a>',
                "![image](javascript:alert(1))",
            ].join("\n\n"),
        );

        assert.equal(html.includes("onerror"), false);
        assert.equal(html.includes("<script"), false);
        assert.equal(html.toLowerCase().includes("javascript:"), false);
        assert.match(html, /Hello/);
    });

    test("highlights fenced code and keeps the copy button", () => {
        const html = renderMarkdown("```ts\nconst answer: number = 42;\n```");

        assert.match(html, /class="code-block"/);
        assert.match(html, /data-copy-code="true"/);
        assert.match(html, /class="hljs-keyword"/);
        assert.match(html, /answer/);
    });
});
