import { defineConfig } from "@playwright/test";

const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
    process.env.CHROMIUM_PATH ??
    process.env.CHROMIUM_EXECUTABLE_PATH;

export default defineConfig({
    testDir: "./e2e",
    testMatch: "smoke.spec.ts",
    timeout: 90_000,
    expect: { timeout: 15_000 },
    fullyParallel: false,
    workers: 1,
    reporter: "list",
    use: {
        headless: true,
        ...(executablePath !== undefined && executablePath !== ""
            ? { launchOptions: { executablePath } }
            : {}),
    },
});
