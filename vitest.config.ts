import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
    resolve: {
        alias: {
            "@pocket/shared": fileURLToPath(new URL("./src/shared", import.meta.url)),
        },
    },
    test: {
        include: ["test/**/*.test.ts"],
        testTimeout: 600_000,
        hookTimeout: 600_000,
        restoreMocks: true,
        setupFiles: ["test/setup.ts"],
    },
});
