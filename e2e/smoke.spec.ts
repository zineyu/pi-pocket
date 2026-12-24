import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";

interface HarnessInfo {
    url: string;
    signInLink: string;
}

let harness: ChildProcessWithoutNullStreams;
let info: HarnessInfo;
let dataDir: string;
let harnessLog = "";

async function startHarness(): Promise<void> {
    dataDir = mkdtempSync(join(tmpdir(), "pi-pocket-e2e-"));

    const child = spawn(process.execPath, [resolve("e2e/server.ts")], {
        cwd: resolve("."),
        env: {
            ...process.env,
            E2E_DATA_DIR: join(dataDir, "data"),
            E2E_PORT: "0",
            E2E_HOST: "127.0.0.1",
        },
    });

    harness = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
        harnessLog += chunk;
    });

    await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => {
            rejectReady(new Error(`E2E server did not start: ${harnessLog}`));
        }, 30_000);

        child.once("exit", (code) => {
            clearTimeout(timer);
            rejectReady(new Error(`E2E server exited early (${code}): ${harnessLog}`));
        });
        child.stdout.on("data", (chunk: string) => {
            const line = chunk.split("\n").find((entry) => entry.startsWith("E2E_READY "));

            if (line === undefined) {
                return;
            }

            clearTimeout(timer);
            info = JSON.parse(line.slice("E2E_READY ".length)) as HarnessInfo;
            resolveReady();
        });
    });
}

async function stopHarness(): Promise<void> {
    const child = harness;

    if (child === undefined || child.exitCode !== null) {
        return;
    }

    await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolveExit();
        }, 5_000);

        child.once("exit", () => {
            clearTimeout(timer);
            resolveExit();
        });
        child.kill("SIGTERM");
    });
    rmSync(dataDir, { recursive: true, force: true });
}

test.beforeAll(async () => {
    await startHarness();
});

test.afterAll(async () => {
    await stopHarness();
});

async function openSession(page: Page, mobile: boolean, title: string): Promise<void> {
    await page.goto(info.url);
    await expect(page.getByRole("heading", { name: "Coding agent workbench" })).toBeVisible();

    if (mobile) {
        await page.getByRole("button", { name: "Open sessions" }).click();
    }

    await page.getByLabel("New session title").fill(title);
    await page.getByRole("button", { name: "New", exact: true }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
}

async function confirmDialogEscape(page: Page, mobile: boolean, title: string): Promise<void> {
    if (mobile) {
        await page.getByRole("button", { name: "Open sessions" }).click();
    }

    await page.getByRole("button", { name: `Actions for ${title}` }).click();
    await page.getByRole("menuitem", { name: "Delete" }).click();
    await expect(page.getByRole("heading", { name: "Delete session?" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "Delete session?" })).toBeHidden();
}

async function checkShell(browser: Browser, mobile: boolean): Promise<void> {
    const context = await browser.newContext({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const title = mobile ? "Mobile smoke" : "Desktop smoke";

    await openSession(page, mobile, title);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await page.getByRole("button", { name: "Done" }).click();

    await page.getByRole("button", { name: "Running board" }).click();
    await expect(page.getByRole("heading", { name: "Running board" })).toBeVisible();
    await page.getByRole("button", { name: "Close running board" }).click();
    await expect(page.getByRole("heading", { name: "Running board" })).toBeHidden();

    if (mobile) {
        await page.getByRole("button", { name: "Workspace" }).click();
    }

    await expect(page.getByRole("tab", { name: "Files" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Worktree" })).toBeVisible();

    if (mobile) {
        await page.getByRole("button", { name: "Close workspace" }).click();
    }

    await confirmDialogEscape(page, mobile, title);
    await context.close();
}

test("first-boot owner sign-in link exchanges once", async ({ browser, request }) => {
    const context = await browser.newContext();

    await context.addCookies([]);
    const page = await context.newPage();

    await page.goto(info.signInLink);
    await expect(page).toHaveURL(`${info.url}/`);
    await expect(page.getByRole("heading", { name: "Coding agent workbench" })).toBeVisible();

    const cookies = await context.cookies();

    expect(cookies.some((cookie) => cookie.name === "pocket_owner")).toBe(true);

    const reused = await request.get(info.signInLink, { maxRedirects: 0 });

    expect(reused.status()).toBe(401);
    await context.close();
});

test("streamed prompt persists across reload and theme survives reload", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const title = "Persistence smoke";

    await page.addInitScript(() => {
        const NativeWebSocket = window.WebSocket;
        const frames: unknown[] = [];
        const urls: string[] = [];

        class RecordingWebSocket extends NativeWebSocket {
            constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols);
                urls.push(String(url));
                this.addEventListener("message", (event) => {
                    if (typeof event.data !== "string") {
                        return;
                    }

                    try {
                        frames.push(JSON.parse(event.data));
                    } catch {
                        // Ignore malformed frames in the test recorder.
                    }
                });
            }
        }

        Object.assign(window, { __pocketE2E: { frames, urls }, WebSocket: RecordingWebSocket });
    });

    await openSession(page, false, title);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "pocket");

    const before = (await page.evaluate(() =>
        fetch("/api/bootstrap", { headers: { "X-Pocket": "1" } }).then((response) =>
            response.json(),
        ),
    )) as { latestSeq: number };

    await page.getByLabel("Prompt").fill("Say hello from the mock provider");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(
        page.getByText("Hello from mock provider: streamed tokens complete."),
    ).toBeVisible();

    const recorded = (await page.evaluate(
        () =>
            (
                window as unknown as {
                    __pocketE2E?: { frames: Array<{ type?: string }>; urls: string[] };
                }
            ).__pocketE2E,
    )) as { frames: Array<{ type?: string }>; urls: string[] };

    expect(recorded.frames.some((event) => event.type === "run.delta")).toBe(true);
    expect(recorded.urls.some((url) => url.includes("/ws?sinceSeq="))).toBe(true);

    const afterRun = (await page.evaluate(() =>
        fetch("/api/bootstrap", { headers: { "X-Pocket": "1" } }).then((response) =>
            response.json(),
        ),
    )) as { latestSeq: number };

    expect(afterRun.latestSeq).toBeGreaterThan(before.latestSeq);

    await page.reload();
    await expect(page.getByText("Connected")).toBeVisible();
    await page.getByRole("button", { name: title }).first().click();
    await expect(
        page.getByText("Hello from mock provider: streamed tokens complete."),
    ).toBeVisible();
    await expect(page.getByText("Say hello from the mock provider")).toBeVisible();

    const afterReload = (await page.evaluate(() =>
        fetch("/api/bootstrap", { headers: { "X-Pocket": "1" } }).then((response) =>
            response.json(),
        ),
    )) as { latestSeq: number };

    expect(afterReload.latestSeq).toBeGreaterThanOrEqual(afterRun.latestSeq);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Lantern" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "lantern");
    await page.getByRole("button", { name: "Done" }).click();

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "lantern");

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Pocket" }).click();
    await page.getByRole("button", { name: "Done" }).click();
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "pocket");
    await context.close();
});

test("desktop shell opens Settings, Running Board, Workspace Files and Escape closes ConfirmDialog", async ({
    browser,
}) => {
    await checkShell(browser, false);
});

test("mobile shell opens Settings, Running Board, Workspace Files and Escape closes ConfirmDialog", async ({
    browser,
}) => {
    await checkShell(browser, true);
});
