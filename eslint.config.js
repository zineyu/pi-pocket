import stylistic from "@stylistic/eslint-plugin";
import prettier from "eslint-config-prettier/flat";
import tseslint from "typescript-eslint";

// Layout only: Prettier formats, and these rules give the code room to breathe.
export default [
    {
        ignores: [
            "**/node_modules/**",
            "**/.venv/**",
            "data/**",
            "dist/**",
            "docs-site/dist/**",
            "docs-site/.astro/**",
            "v2/**",
        ],
    },
    {
        files: ["**/*.ts"],
        languageOptions: {
            parser: tseslint.parser,
        },
    },
    prettier,
    {
        files: ["**/*.{js,mjs,cjs,ts}"],
        plugins: {
            "@stylistic": stylistic,
        },
        rules: {
            curly: ["error", "all"],
            "@stylistic/padding-line-between-statements": [
                "error",
                { blankLine: "always", prev: "directive", next: "*" },
                { blankLine: "any", prev: "directive", next: "directive" },
                { blankLine: "always", prev: ["const", "let", "var"], next: "*" },
                {
                    blankLine: "any",
                    prev: ["const", "let", "var"],
                    next: ["const", "let", "var"],
                },
                {
                    blankLine: "always",
                    prev: "*",
                    next: ["block-like", "return", "throw"],
                },
                { blankLine: "always", prev: "block-like", next: "*" },
            ],
        },
    },
    {
        files: ["src/server/infra/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            regex: "^\\.\\./(?!kernel/[^/]+$)",
                            message:
                                "src/server/infra/ may import only from infra/ and ../kernel/.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/workspace/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                                "../extension-host/*",
                                "../../extension-host/*",
                                "../host.ts",
                                "../../host.ts",
                                "../reload.ts",
                                "../../reload.ts",
                            ],
                            message:
                                "src/server/workspace/ must not import HTTP, PocketApp, or extension-host layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/artifacts/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                                "../extension-host/*",
                                "../../extension-host/*",
                                "../host.ts",
                                "../../host.ts",
                                "../reload.ts",
                                "../../reload.ts",
                                "../workspace/*",
                                "../../workspace/*",
                            ],
                            message:
                                "src/server/artifacts/ must not import HTTP, PocketApp, extension-host, or workspace layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/models/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                                "../extension-host/*",
                                "../../extension-host/*",
                                "../host.ts",
                                "../../host.ts",
                                "../reload.ts",
                                "../../reload.ts",
                                "../workspace/*",
                                "../../workspace/*",
                                "../execution/*",
                                "../../execution/*",
                                "../assistant/*",
                                "../../assistant/*",
                                "../orchestration/*",
                                "../../orchestration/*",
                            ],
                            message:
                                "src/server/models/ must not import HTTP, PocketApp, extension-host, workspace, execution, assistant, or orchestration layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/execution/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                                "../reload.ts",
                                "../../reload.ts",
                                "../assistant/*",
                                "../../assistant/*",
                                "../orchestration/*",
                                "../../orchestration/*",
                            ],
                            message:
                                "src/server/execution/ must not import HTTP, PocketApp, extensions, reload, assistant, or orchestration layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/assistant/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                                "../extension-host/*",
                                "../../extension-host/*",
                                "../host.ts",
                                "../../host.ts",
                                "../reload.ts",
                                "../../reload.ts",
                                "../orchestration/*",
                                "../../orchestration/*",
                            ],
                            message:
                                "src/server/assistant/ must not import HTTP, PocketApp, extension-host, or orchestration layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/orchestration/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                                "../reload.ts",
                                "../../reload.ts",
                                "../execution/*",
                                "../../execution/*",
                                "../assistant/*",
                                "../../assistant/*",
                            ],
                            message:
                                "src/server/orchestration/ must not import HTTP, PocketApp, extensions, reload, execution, or assistant layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/conversation/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                                "../reload.ts",
                                "../../reload.ts",
                            ],
                            message:
                                "src/server/conversation/ must not import HTTP, PocketApp, extensions, or reload layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/extension-host/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "../http/*",
                                "../../http/*",
                                "../http.ts",
                                "../../http.ts",
                                "../app.ts",
                                "../../app.ts",
                                "../app/*",
                                "../../app/*",
                                "../kernel/app.ts",
                                "../../kernel/app.ts",
                                "../kernel/app/*",
                                "../../kernel/app/*",
                                "../extensions/*",
                                "../../extensions/*",
                            ],
                            message:
                                "src/server/extension-host/ must not import HTTP, PocketApp, or extensions layers.",
                        },
                    ],
                },
            ],
        },
    },
    {
        files: ["src/server/kernel/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: ["../*", "../../*"],
                            message:
                                "src/server/kernel/ may import only kernel modules and packages.",
                        },
                    ],
                },
            ],
        },
    },
];
