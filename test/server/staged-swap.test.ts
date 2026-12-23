import assert from "node:assert/strict";
import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { swapDirectory, swapDirectorySync } from "../../src/server/infra/staged-swap.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-staged-swap-"));

    tempDirs.push(dir);

    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();

        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

describe("infra/staged-swap", () => {
    test("installs fresh directories and replaces existing ones cleanly (async and sync)", async () => {
        const dir = makeTempDir();
        const target = join(dir, "nested", "runtime");

        await swapDirectory(target, async (staging) => {
            writeFileSync(join(staging, "version.txt"), "v1");
        });

        assert.equal(readFileSync(join(target, "version.txt"), "utf8"), "v1");
        assert.deepEqual(readdirSync(join(dir, "nested")), ["runtime"]);

        swapDirectorySync(target, (staging) => {
            writeFileSync(join(staging, "version.txt"), "v2");
        });

        assert.equal(readFileSync(join(target, "version.txt"), "utf8"), "v2");
        assert.deepEqual(readdirSync(join(dir, "nested")), ["runtime"]);
    });

    test("preserves existing directory and removes staging when populate fails", async () => {
        const dir = makeTempDir();
        const target = join(dir, "runtime");

        mkdirSync(target);
        writeFileSync(join(target, "version.txt"), "keep");

        await assert.rejects(
            () =>
                swapDirectory(target, async (staging) => {
                    writeFileSync(join(staging, "version.txt"), "broken");

                    throw new Error("download failed");
                }),
            /download failed/,
        );

        assert.equal(readFileSync(join(target, "version.txt"), "utf8"), "keep");
        assert.deepEqual(readdirSync(dir), ["runtime"]);
    });

    test("rolls back to retired directory when afterSwap throws", async () => {
        const dir = makeTempDir();
        const target = join(dir, "runtime");

        mkdirSync(target);
        writeFileSync(join(target, "version.txt"), "good");

        await assert.rejects(
            () =>
                swapDirectory(
                    target,
                    async (staging) => {
                        writeFileSync(join(staging, "version.txt"), "bad");
                    },
                    {
                        afterSwap: () => {
                            assert.equal(readFileSync(join(target, "version.txt"), "utf8"), "bad");

                            throw new Error("post-check failed");
                        },
                    },
                ),
            /post-check failed/,
        );

        assert.equal(readFileSync(join(target, "version.txt"), "utf8"), "good");
        assert.deepEqual(readdirSync(dir), ["runtime"]);
    });

    test("runs swap and afterSwap inside aroundSwap callback", async () => {
        const dir = makeTempDir();
        const target = join(dir, "runtime");
        const events: string[] = [];

        await swapDirectory(
            target,
            async (staging) => {
                events.push("populate");
                writeFileSync(join(staging, "version.txt"), "v1");
            },
            {
                aroundSwap: async (performSwap) => {
                    events.push("lock-enter");
                    performSwap();
                    events.push("lock-exit");
                },
                afterSwap: () => {
                    events.push("after-swap");
                },
            },
        );

        assert.deepEqual(events, ["populate", "lock-enter", "after-swap", "lock-exit"]);
    });

    test("supports stagingParent outside target parent with createStagingDir: false", async () => {
        const dir = makeTempDir();
        const agentsDir = join(dir, "agents");
        const target = join(agentsDir, "worker");

        await swapDirectory(
            target,
            async (staging) => {
                mkdirSync(staging);
                writeFileSync(join(staging, "mark"), "ok");
            },
            { stagingParent: dir, createStagingDir: false, dirMode: null },
        );

        assert.equal(readFileSync(join(target, "mark"), "utf8"), "ok");
        assert.deepEqual(readdirSync(dir), ["agents"]);
        assert.deepEqual(readdirSync(agentsDir), ["worker"]);
    });

    if (process.platform !== "win32") {
        test("rejects symlink target and symlink parent with custom messages", async () => {
            const dir = makeTempDir();
            const real = join(dir, "real");
            const linkTarget = join(dir, "link-target");
            const linkParent = join(dir, "link-parent");

            mkdirSync(real);
            symlinkSync(real, linkTarget);
            symlinkSync(real, linkParent);

            await assert.rejects(
                () => swapDirectory(linkTarget, () => {}, { rejectSymlinkTarget: "target link" }),
                /target link/,
            );

            await assert.rejects(
                () =>
                    swapDirectory(join(linkParent, "child"), () => {}, {
                        rejectSymlinkParent: "parent link",
                    }),
                /parent link/,
            );
        });
    }
});
