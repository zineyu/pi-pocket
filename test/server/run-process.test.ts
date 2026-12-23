import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
    cmdName,
    exeName,
    isWindows,
    pathDelimiter,
    prependPath,
} from "../../src/server/kernel/platform.ts";
import { runProcess } from "../../src/server/infra/run-process.ts";

describe("kernel/platform", () => {
    test("formats platform-specific names, delimiters, and PATH case-insensitively", () => {
        assert.equal(isWindows("win32"), true);
        assert.equal(isWindows("linux"), false);
        assert.equal(pathDelimiter("win32"), ";");
        assert.equal(pathDelimiter("darwin"), ":");
        assert.equal(exeName("rg", "win32"), "rg.exe");
        assert.equal(exeName("rg.exe", "win32"), "rg.exe");
        assert.equal(exeName("rg", "linux"), "rg");
        assert.equal(cmdName("npm", "win32"), "npm.cmd");
        assert.equal(cmdName("npm.cmd", "win32"), "npm.cmd");
        assert.equal(cmdName("npm", "linux"), "npm");

        assert.deepEqual(prependPath({ Path: "C:\\Windows" }, "C:\\Node", "win32"), {
            Path: "C:\\Node;C:\\Windows",
        });
        assert.deepEqual(prependPath({}, "/opt/node/bin", "linux"), {
            PATH: "/opt/node/bin",
        });
    });
});

describe("infra/run-process", () => {
    test("captures stdout, stderr, exit code, and tolerates early-exit stdin", async () => {
        const result = await runProcess(process.execPath, [
            "-e",
            "process.stdout.write('out'); process.stderr.write('err'); process.exit(3);",
        ]);

        assert.equal(result.code, 3);
        assert.equal(result.stdout, "out");
        assert.equal(result.stderr, "err");
        assert.equal(result.clipped, false);
        assert.equal(result.timedOut, false);
        assert.equal(result.aborted, false);

        const stdinEarly = await runProcess(process.execPath, ["-e", "process.exit(0);"], {
            stdin: "x".repeat(64 * 1024),
        });

        assert.equal(stdinEarly.code, 0);
    });

    test("supports head, tail, and kill-on-limit output bounding", async () => {
        const head = await runProcess(
            process.execPath,
            ["-e", "process.stdout.write('0123456789');"],
            { maxBytes: 4, captureMode: "head" },
        );

        assert.equal(head.stdout, "0123");
        assert.equal(head.clipped, true);

        const tail = await runProcess(
            process.execPath,
            ["-e", "process.stdout.write('0123456789');"],
            { maxBytes: 4, captureMode: "tail" },
        );

        assert.equal(tail.stdout, "6789");
        assert.equal(tail.clipped, true);

        const killed = await runProcess(
            process.execPath,
            [
                "-e",
                "process.stdout.write('abcdef'); setTimeout(() => process.stdout.write('never'), 5000);",
            ],
            { maxBytes: 4, captureMode: "kill-on-limit", timeoutMs: 3000 },
        );

        assert.equal(killed.stdout, "abcd");
        assert.equal(killed.clipped, true);
        assert.equal(killed.timedOut, false);
    });

    test("streams lines across chunk boundaries and flushes trailing line", async () => {
        const seen: Array<[string, "stdout" | "stderr"]> = [];

        await runProcess(
            process.execPath,
            [
                "-e",
                "process.stdout.write('he'); setTimeout(() => { process.stdout.write('llo\\nworld'); process.stderr.write('oops\\n'); }, 20);",
            ],
            { onLine: (line, stream) => seen.push([line, stream]) },
        );

        assert.deepEqual(
            seen.filter(([, stream]) => stream === "stdout").map(([line]) => line),
            ["hello", "world"],
        );
        assert.deepEqual(
            seen.filter(([, stream]) => stream === "stderr").map(([line]) => line),
            ["oops"],
        );
    });

    test("handles pre-aborted and in-flight AbortSignal", async () => {
        const pre = new AbortController();

        pre.abort();
        const immediate = await runProcess("does-not-exist-command-xyz", [], {
            signal: pre.signal,
        });

        assert.equal(immediate.aborted, true);
        assert.equal(immediate.code, null);

        const controller = new AbortController();
        const pending = runProcess(process.execPath, ["-e", "setTimeout(() => {}, 10000);"], {
            signal: controller.signal,
            killGraceMs: 100,
        });

        setTimeout(() => controller.abort(), 50);
        const stopped = await pending;

        assert.equal(stopped.aborted, true);
    });

    if (process.platform !== "win32") {
        test("escalates timeout from SIGTERM to SIGKILL", async () => {
            const result = await runProcess(
                "sh",
                ["-c", "trap '' TERM; while :; do sleep 1; done"],
                { timeoutMs: 250, killGraceMs: 80 },
            );

            assert.equal(result.timedOut, true);
            assert.equal(result.signal, "SIGKILL");
        });
    }

    test("rejects on spawn error for missing executable", async () => {
        await assert.rejects(() => runProcess("definitely-missing-binary-pi-pocket-test", []));
    });
});
