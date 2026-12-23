/**
 * Bounded child-process runner with `SIGTERM -> SIGKILL` escalation, abort handling,
 * `head`/`tail`/`kill-on-limit` output caps, and optional line streaming.
 */
import { spawn } from "node:child_process";

export type CaptureMode = "head" | "tail" | "kill-on-limit";

export interface RunProcessOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: string | Uint8Array;
    shell?: boolean;
    windowsHide?: boolean;
    /** Kill child after this duration (ms) using `SIGTERM` then `SIGKILL` after `killGraceMs`. */
    timeoutMs?: number;
    /** Grace period (ms) between `SIGTERM` and `SIGKILL`; defaults to 3000. Pass `0` for immediate `SIGKILL`. */
    killGraceMs?: number;
    signal?: AbortSignal;
    /** Maximum bytes captured per stream (`stdout` / `stderr`); defaults to 1 MiB. */
    maxBytes?: number;
    /** How output beyond `maxBytes` is handled; defaults to `"head"`. */
    captureMode?: CaptureMode;
    /** Capture stderr (`true`, default) or ignore it (`false`). */
    captureStderr?: boolean;
    /** Optional per-line callback across chunk boundaries for stdout and stderr. */
    onLine?: (line: string, stream: "stdout" | "stderr") => void;
}

export interface RunProcessResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    clipped: boolean;
    timedOut: boolean;
    aborted: boolean;
}

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 3_000;

class StreamCollector {
    readonly #parts: Buffer[] = [];
    #bytes = 0;
    #remainder = "";
    clipped = false;

    readonly #maxBytes: number;
    readonly #mode: CaptureMode;
    readonly #stream: "stdout" | "stderr";
    readonly #onLine?: (line: string, stream: "stdout" | "stderr") => void;
    readonly #onLimit: () => void;

    constructor(
        stream: "stdout" | "stderr",
        maxBytes: number,
        mode: CaptureMode,
        onLine: ((line: string, stream: "stdout" | "stderr") => void) | undefined,
        onLimit: () => void,
    ) {
        this.#stream = stream;
        this.#maxBytes = Math.max(0, maxBytes);
        this.#mode = mode;
        this.#onLine = onLine;
        this.#onLimit = onLimit;
    }

    push(chunk: Buffer): void {
        if (this.#onLine !== undefined) {
            const text = this.#remainder + chunk.toString("utf8");
            const lines = text.split(/\r?\n/);

            this.#remainder = lines.pop() ?? "";

            for (const line of lines) {
                this.#onLine(line, this.#stream);
            }
        }

        if (this.#mode === "tail") {
            if (chunk.length === 0) {
                return;
            }

            if (this.#maxBytes === 0) {
                this.clipped = true;

                return;
            }

            this.#parts.push(chunk);
            this.#bytes += chunk.length;

            while (this.#bytes > this.#maxBytes && this.#parts.length > 0) {
                this.clipped = true;
                const overflow = this.#bytes - this.#maxBytes;
                const first = this.#parts[0]!;

                if (first.length <= overflow) {
                    this.#parts.shift();
                    this.#bytes -= first.length;
                } else {
                    this.#parts[0] = first.subarray(overflow);
                    this.#bytes -= overflow;
                }
            }

            return;
        }

        if (this.#bytes >= this.#maxBytes) {
            if (chunk.length > 0) {
                this.clipped = true;

                if (this.#mode === "kill-on-limit") {
                    this.#onLimit();
                }
            }

            return;
        }

        const room = this.#maxBytes - this.#bytes;

        if (chunk.length > room) {
            this.#parts.push(chunk.subarray(0, room));
            this.#bytes = this.#maxBytes;
            this.clipped = true;

            if (this.#mode === "kill-on-limit") {
                this.#onLimit();
            }

            return;
        }

        this.#parts.push(chunk);
        this.#bytes += chunk.length;
    }

    flushLines(): void {
        if (this.#onLine !== undefined && this.#remainder !== "") {
            const line = this.#remainder;

            this.#remainder = "";
            this.#onLine(line, this.#stream);
        }
    }

    text(): string {
        return this.#parts.length === 0 ? "" : Buffer.concat(this.#parts).toString("utf8");
    }
}

/** Run a child process with bounded output capture, timeout escalation, and cooperative abort. */
export function runProcess(
    command: string,
    args: readonly string[],
    options: RunProcessOptions = {},
): Promise<RunProcessResult> {
    if (options.signal?.aborted) {
        return Promise.resolve({
            code: null,
            signal: null,
            stdout: "",
            stderr: "",
            clipped: false,
            timedOut: false,
            aborted: true,
        });
    }

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const captureMode = options.captureMode ?? "head";
    const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const captureStderr = options.captureStderr !== false;

    return new Promise<RunProcessResult>((resolve, reject) => {
        const child = spawn(command, [...args], {
            cwd: options.cwd,
            env: options.env,
            shell: options.shell,
            windowsHide: options.windowsHide ?? true,
            stdio: [
                options.stdin === undefined ? "ignore" : "pipe",
                "pipe",
                captureStderr ? "pipe" : "ignore",
            ],
        });

        let settled = false;
        let timedOut = false;
        let aborted = false;
        let killSent = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

        const safeKill = (sig: NodeJS.Signals) => {
            try {
                child.kill(sig);
            } catch {
                // Process already exited.
            }
        };

        const terminate = (immediate = false) => {
            if (settled) {
                return;
            }

            if (immediate || killGraceMs <= 0) {
                safeKill("SIGKILL");

                return;
            }

            if (killSent) {
                return;
            }

            killSent = true;
            safeKill("SIGTERM");
            killTimer = setTimeout(() => safeKill("SIGKILL"), killGraceMs);
            killTimer.unref?.();
        };

        const cleanup = () => {
            if (timeoutTimer !== undefined) {
                clearTimeout(timeoutTimer);
                timeoutTimer = undefined;
            }

            if (killTimer !== undefined) {
                clearTimeout(killTimer);
                killTimer = undefined;
            }

            options.signal?.removeEventListener("abort", onAbort);
        };

        const onAbort = () => {
            aborted = true;
            terminate();
        };

        options.signal?.addEventListener("abort", onAbort, { once: true });

        if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                timedOut = true;
                terminate();
            }, options.timeoutMs);
            timeoutTimer.unref?.();
        }

        const onLimit = () => terminate(true);
        const stdout = new StreamCollector(
            "stdout",
            maxBytes,
            captureMode,
            options.onLine,
            onLimit,
        );
        const stderr = new StreamCollector(
            "stderr",
            maxBytes,
            captureMode,
            options.onLine,
            onLimit,
        );

        child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
        child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));

        if (options.stdin !== undefined && child.stdin !== null) {
            child.stdin.on("error", () => {
                // Ignore EPIPE if the child exits before reading all stdin.
            });
            child.stdin.end(options.stdin);
        }

        child.once("error", (error) => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            reject(error);
        });

        child.once("close", (code, signal) => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            stdout.flushLines();
            stderr.flushLines();

            resolve({
                code,
                signal,
                stdout: stdout.text(),
                stderr: stderr.text(),
                clipped: stdout.clipped || stderr.clipped,
                timedOut,
                aborted,
            });
        });
    });
}
