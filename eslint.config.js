import prettier from "eslint-config-prettier/flat";
import tseslint from "typescript-eslint";

const BANNED_PACKAGES = [
    {
        name: "@mariozechner/pi-coding-agent",
        message:
            "Do not re-introduce @mariozechner/pi-coding-agent; use the SQLite-backed runtime in apps/server/src/agent/pi-runtime.ts.",
    },
    {
        name: "@hono/node-ws",
        message:
            "Do not add @hono/node-ws (targets Hono 4); attach ws directly to the HTTP Server.",
    },
    {
        name: "jiti",
        message:
            "Do not re-introduce jiti or dynamic plugin loading; all capabilities must be native.",
    },
];

const BANNED_IMPORT_PATTERNS = [
    {
        group: ["**/extension-host*", "**/features/registry*"],
        message:
            "Do not re-introduce extension-host or features/registry; all capabilities must be native.",
    },
];

const WEB_SYNTAX_RULES = [
    {
        selector: 'Property[key.name="refetchInterval"][value.type="Literal"]',
        message:
            "Do not poll with static refetchInterval literals; broadcast a WebSocket event in packages/shared/src/protocol.ts and handle it in apps/web/src/lib/sync.ts or App.tsx.",
    },
    {
        selector:
            "Literal[value=/focus:border-accent/], TemplateElement[value.raw=/focus:border-accent/]",
        message:
            'Do not override input focus with focus:border-accent; rely on global input focus tokens (--input-focus-border / --input-focus-ring) in apps/web/src/styles/app.css (or data-bare-input="true" + .pp-focus-shell for composite cards).',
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
];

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
            "no-restricted-imports": [
                "error",
                {
                    paths: BANNED_PACKAGES,
                    patterns: BANNED_IMPORT_PATTERNS,
                },
            ],
        },
    },
    prettier,
    {
        files: ["packages/shared/src/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    paths: BANNED_PACKAGES,
                    patterns: [
                        ...BANNED_IMPORT_PATTERNS,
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
        files: ["apps/server/src/**/*.ts"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector: "ClassDeclaration[id.name=/^(HttpError|BrowserError)$/]",
                    message:
                        "Do not define HttpError or BrowserError; throw AppError from @pi-pocket/shared and let apps/server/src/http/errors.ts map it.",
                },
            ],
        },
    },
    {
        files: ["apps/server/src/**/*.ts"],
        ignores: ["apps/server/src/agent/pi-runtime.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    paths: [
                        ...BANNED_PACKAGES,
                        {
                            name: "@earendil-works/pi-durable",
                            importNames: ["defineExtension"],
                            message:
                                "Do not call defineExtension outside apps/server/src/agent/pi-runtime.ts; use PiRuntime.registerTask.",
                        },
                    ],
                    patterns: BANNED_IMPORT_PATTERNS,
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
                    paths: BANNED_PACKAGES,
                    patterns: [
                        ...BANNED_IMPORT_PATTERNS,
                        {
                            group: ["node:*", "**/apps/server/**"],
                            message:
                                "apps/web must not import Node builtins or server implementation files.",
                        },
                    ],
                },
            ],
            "no-restricted-globals": [
                "error",
                {
                    name: "confirm",
                    message:
                        "Do not call confirm(); use ConfirmDialog from apps/web/src/components/ui/ConfirmDialog.tsx.",
                },
                {
                    name: "alert",
                    message: "Do not call alert(); show inline UI feedback or a Kobalte Dialog.",
                },
                {
                    name: "prompt",
                    message: "Do not call prompt(); use a Kobalte Dialog form.",
                },
            ],
            "no-restricted-properties": [
                "error",
                {
                    object: "window",
                    property: "confirm",
                    message:
                        "Do not call window.confirm(); use ConfirmDialog from apps/web/src/components/ui/ConfirmDialog.tsx.",
                },
                {
                    object: "window",
                    property: "alert",
                    message:
                        "Do not call window.alert(); show inline UI feedback or a Kobalte Dialog.",
                },
                {
                    object: "window",
                    property: "prompt",
                    message: "Do not call window.prompt(); use a Kobalte Dialog form.",
                },
            ],
            "no-restricted-syntax": ["error", ...WEB_SYNTAX_RULES],
        },
    },
    {
        files: ["apps/web/src/components/**/*.{ts,tsx}"],
        rules: {
            "no-restricted-syntax": [
                "error",
                ...WEB_SYNTAX_RULES,
                {
                    selector:
                        'CallExpression[callee.name="setInterval"], CallExpression[callee.property.name="setInterval"]',
                    message:
                        "Do not call setInterval inside components; reuse sharedClock from apps/web/src/lib/clock.ts.",
                },
            ],
        },
    },
    {
        files: ["**/test/**/*.ts", "e2e/**/*.ts"],
        rules: {
            "no-restricted-syntax": [
                "error",
                {
                    selector:
                        "Literal[value=/data\\/pocket\\.db/], TemplateElement[value.raw=/data\\/pocket\\.db/]",
                    message:
                        "Do not test against live data/pocket.db; use :memory: or a temporary directory via mkdtempSync.",
                },
            ],
        },
    },
];
