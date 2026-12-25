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
            ],
        },
    },
];
