import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export type CaptureMode = "head" | "tail" | "kill-on-limit";

export interface RunProcessOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdin?: string | Uint8Array;
    shell?: boolean | string;
    windowsHide?: boolean;
    timeoutMs?: number;
    killGraceMs?: number;
    signal?: AbortSignal;
    maxBytes?: number;
    captureMode?: CaptureMode;
    captureStderr?: boolean;
    onLine?: (line: string, stream: "stdout" | "stderr") => void;
    onOutput?: (stream: "stdout" | "stderr", chunk: Buffer) => void;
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

export interface ManagedProcess {
    readonly pid: number | undefined;
    readonly done: Promise<RunProcessResult>;
    stop(immediate?: boolean): void;
}

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 3_000;

function utf8ExpectedLength(byte: number): number {
    if (byte < 0x80) {
        return 1;
    }

    if ((byte & 0xe0) === 0xc0) {
        return 2;
    }

    if ((byte & 0xf0) === 0xe0) {
        return 3;
    }

    return (byte & 0xf8) === 0xf0 ? 4 : 1;
}

function trimUtf8End(buffer: Buffer): Buffer {
    let end = buffer.length;

    for (let index = end - 1; index >= Math.max(0, end - 4); index -= 1) {
        const byte = buffer[index]!;

        if ((byte & 0xc0) !== 0x80) {
            if (index + utf8ExpectedLength(byte) > end) {
                end = index;
            }

            break;
        }
    }

    return buffer.subarray(0, end);
}

/** Decode a byte tail without exposing split UTF-8 code points at either edge. */
export function decodeUtf8Tail(buffer: Buffer): string {
    let start = 0;

    while (start < buffer.length && start < 3 && (buffer[start]! & 0xc0) === 0x80) {
        start += 1;
    }

    return trimUtf8End(buffer.subarray(start)).toString("utf8");
}

function decodeUtf8Head(buffer: Buffer): string {
    return trimUtf8End(buffer).toString("utf8");
}

/** Bounded stream capture supporting head, tail, and kill-on-limit modes. */
export class StreamCollector {
    readonly #parts: Buffer[] = [];
    readonly #decoder = new StringDecoder("utf8");
    readonly #maxBytes: number;
    readonly #mode: CaptureMode;
    readonly #stream: "stdout" | "stderr";
    readonly #onLine?: (line: string, stream: "stdout" | "stderr") => void;
    readonly #onLimit: () => void;
    #bytes = 0;
    #remainder = "";
    clipped = false;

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

    get totalBytes(): number {
        return this.#bytes;
    }

    push(chunk: Buffer): void {
        if (this.#onLine !== undefined && chunk.length > 0) {
            const text = this.#remainder + this.#decoder.write(chunk);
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
        const trailing = `${this.#remainder}${this.#decoder.end()}`;

        this.#remainder = "";

        if (this.#onLine !== undefined && trailing !== "") {
            this.#onLine(trailing, this.#stream);
        }
    }

    text(): string {
        if (this.#parts.length === 0) {
            return "";
        }

        const buffer = Buffer.concat(this.#parts);

        if (!this.clipped) {
            return buffer.toString("utf8");
        }

        return this.#mode === "tail" ? decodeUtf8Tail(buffer) : decodeUtf8Head(buffer);
    }
}

function abortedResult(): RunProcessResult {
    return {
        code: null,
        signal: null,
        stdout: "",
        stderr: "",
        clipped: false,
        timedOut: false,
        aborted: true,
    };
}

/** Start a bounded child process with process-group termination escalation. */
export function startProcess(
    command: string,
    args: readonly string[],
    options: RunProcessOptions = {},
): ManagedProcess {
    if (options.signal?.aborted) {
        return {
            pid: undefined,
            done: Promise.resolve(abortedResult()),
            stop: () => {},
        };
    }

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    const captureMode = options.captureMode ?? "head";
    const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    const captureStderr = options.captureStderr !== false;
    const useProcessGroup = process.platform !== "win32";
    let stopControl: (immediate?: boolean) => void = () => {};
    let childPid: number | undefined;

    const done = new Promise<RunProcessResult>((resolve, reject) => {
        const child = spawn(command, [...args], {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            ...(options.env === undefined ? {} : { env: options.env }),
            ...(options.shell === undefined ? {} : { shell: options.shell }),
            windowsHide: options.windowsHide ?? true,
            detached: useProcessGroup,
            stdio: [
                options.stdin === undefined ? "ignore" : "pipe",
                "pipe",
                captureStderr ? "pipe" : "ignore",
            ],
        });

        childPid = child.pid;
        stopControl = (immediate = false) => {
            aborted = true;
            terminate(immediate);
        };

        let settled = false;
        let timedOut = false;
        let aborted = false;
        let killSent = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

        const safeKill = (signal: NodeJS.Signals): void => {
            if (child.pid === undefined) {
                return;
            }

            if (useProcessGroup) {
                try {
                    process.kill(-child.pid, signal);

                    return;
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
                        return;
                    }
                }
            }

            try {
                child.kill(signal);
            } catch {
                // Process already exited.
            }
        };

        const terminate = (immediate = false): void => {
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

        const cleanup = (): void => {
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

        const onAbort = (): void => {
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

        child.stdout?.on("data", (chunk: Buffer) => {
            options.onOutput?.("stdout", chunk);
            stdout.push(chunk);
        });
        child.stderr?.on("data", (chunk: Buffer) => {
            options.onOutput?.("stderr", chunk);
            stderr.push(chunk);
        });

        if (options.stdin !== undefined && child.stdin !== null) {
            child.stdin.on("error", () => {
                // Ignore EPIPE when the child exits before reading all stdin.
            });

            try {
                child.stdin.end(options.stdin);
            } catch {
                // The child may already be gone.
            }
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

    return {
        get pid() {
            return childPid;
        },
        done,
        stop: (immediate = false) => stopControl(immediate),
    };
}

export async function runProcess(
    command: string,
    args: readonly string[],
    options: RunProcessOptions = {},
): Promise<RunProcessResult> {
    return startProcess(command, args, options).done;
}
