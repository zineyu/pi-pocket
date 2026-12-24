import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const solidClientEntry = fileURLToPath(
    new URL("./apps/web/node_modules/solid-js/dist/solid.js", import.meta.url),
);

export default defineConfig({
    resolve: {
        alias: {
            "solid-js": solidClientEntry,
        },
    },
    test: {
        include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
        environment: "node",
    },
});
