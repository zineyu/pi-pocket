import prettier from "eslint-config-prettier/flat";
import tseslint from "typescript-eslint";

export default [
    {
        ignores: ["**/node_modules/**", "**/dist/**", "data/**"],
    },
    {
        files: ["**/*.{ts,tsx}"],
        languageOptions: {
            parser: tseslint.parser,
        },
        rules: {
            curly: ["error", "all"],
        },
    },
    prettier,
    {
        files: ["packages/shared/src/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: ["@pi-pocket/server", "@pi-pocket/web", "**/apps/**"],
                            message: "packages/shared must not import from apps/.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["apps/web/src/**/*.{ts,tsx}"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: ["node:*", "**/apps/server/**"],
                            message:
                                "apps/web must not import Node builtins or server implementation files.",
                        },
                    ],
                },
            ],
            "no-restricted-syntax": [
                "error",
                {
                    selector: 'Property[key.name="refetchInterval"][value.type="Literal"]',
                    message:
                        "Do not poll with static refetchInterval literals; broadcast a WebSocket event in packages/shared/src/protocol.ts and handle it in apps/web/src/lib/sync.ts or App.tsx.",
                },
                {
                    selector:
                        'Literal[value=/focus:border-accent/], TemplateElement[value.raw=/focus:border-accent/]',
                    message:
                        "Do not override input focus with focus:border-accent; rely on global input focus tokens (--input-focus-border / --input-focus-ring) in apps/web/src/styles/app.css (or data-bare-input=\"true\" + .pp-focus-shell for composite cards).",
                },
                {
                    selector:
                        'JSXOpeningElement[name.name=/^(input|textarea|select)$/] JSXAttribute[name.name="class"] Literal[value=/focus-visible:outline-/], JSXOpeningElement[name.name=/^(input|textarea|select)$/] JSXAttribute[name.name="class"] TemplateElement[value.raw=/focus-visible:outline-/]',
                    message:
                        "Do not add focus-visible:outline-* directly on input/textarea/select; rely on global input focus tokens in apps/web/src/styles/app.css.",
                },
                {
                    selector:
                        'JSXOpeningElement[name.name="Button"] JSXAttribute[name.name="class"] Literal[value=/\\b(?:p|px|py)-0\\b/], JSXOpeningElement[name.name="Button"] JSXAttribute[name.name="class"] TemplateElement[value.raw=/\\b(?:p|px|py)-0\\b/]',
                    message:
                        'Do not override Button padding with p-0/px-0/py-0 (Tailwind v4 directional utilities beat shorthand); use size="icon" or size="icon-sm" from apps/web/src/components/ui/Button.tsx.',
                },
            ],
        },
    },
    {
        files: ["apps/web/src/components/**/*.{ts,tsx}"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector: 'Property[key.name="refetchInterval"][value.type="Literal"]',
                    message:
                        "Do not poll with static refetchInterval literals; broadcast a WebSocket event in packages/shared/src/protocol.ts and handle it in apps/web/src/lib/sync.ts or App.tsx.",
                },
                {
                    selector:
                        'CallExpression[callee.name="setInterval"], CallExpression[callee.property.name="setInterval"]',
                    message:
                        "Do not call setInterval inside components; reuse sharedClock from apps/web/src/lib/clock.ts.",
                },
                {
                    selector:
                        'Literal[value=/focus:border-accent/], TemplateElement[value.raw=/focus:border-accent/]',
                    message:
                        "Do not override input focus with focus:border-accent; rely on global input focus tokens (--input-focus-border / --input-focus-ring) in apps/web/src/styles/app.css (or data-bare-input=\"true\" + .pp-focus-shell for composite cards).",
                },
                {
                    selector:
                        'JSXOpeningElement[name.name=/^(input|textarea|select)$/] JSXAttribute[name.name="class"] Literal[value=/focus-visible:outline-/], JSXOpeningElement[name.name=/^(input|textarea|select)$/] JSXAttribute[name.name="class"] TemplateElement[value.raw=/focus-visible:outline-/]',
                    message:
                        "Do not add focus-visible:outline-* directly on input/textarea/select; rely on global input focus tokens in apps/web/src/styles/app.css.",
                },
                {
                    selector:
                        'JSXOpeningElement[name.name="Button"] JSXAttribute[name.name="class"] Literal[value=/\\b(?:p|px|py)-0\\b/], JSXOpeningElement[name.name="Button"] JSXAttribute[name.name="class"] TemplateElement[value.raw=/\\b(?:p|px|py)-0\\b/]',
                    message:
                        'Do not override Button padding with p-0/px-0/py-0 (Tailwind v4 directional utilities beat shorthand); use size="icon" or size="icon-sm" from apps/web/src/components/ui/Button.tsx.',
                },
            ],
        },
    },
];
