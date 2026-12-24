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
        },
    },
];
