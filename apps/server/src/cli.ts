#!/usr/bin/env node
/**
 * Pi Pocket single-command launcher. Runs the server as a supervised child, forwards graceful shutdown, restarts
 * cleanly when the server exits with code 75 (`POST /api/system/restart`), and optionally opens the browser.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RESTART_EXIT_CODE = 75;
const DEFAULT_PORT = 3100;
const DEFAULT_HOST = "127.0.0.1";

export interface CliOptions {
    readonly port: number;
    readonly host: string;
    readonly dataDir: string;
    readonly open: boolean;
    readonly help: boolean;
}

function invalidArg(message: string): never {
    throw new Error(message);
}

export function parseCliArgs(
    argv: readonly string[],
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
): CliOptions {
    let portRaw: string | undefined = env.PORT;
    let host = env.HOST ?? DEFAULT_HOST;
    let dataDir = env.DATA_DIR ?? resolve(cwd, "data");
    let open = false;
    let help = false;

    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;
        const eq = arg.indexOf("=");
        const name = eq === -1 ? arg : arg.slice(0, eq);
        const inline = eq === -1 ? undefined : arg.slice(eq + 1);
        const value = (): string => {
            if (inline !== undefined) {
                return inline;
            }

            const next = argv[index + 1];

            if (next === undefined) {
                invalidArg(`${name} needs a value`);
            }

            index += 1;

            return next;
        };

        switch (name) {
            case "--port":
                portRaw = value();
                break;
            case "--host":
                host = value();
                break;
            case "--data-dir":
                dataDir = resolve(cwd, value());
                break;
            case "--open":
                if (inline !== undefined && inline !== "") {
                    invalidArg("--open takes no value");
                }
                open = true;
                break;
            case "--help":
            case "-h":
                help = true;
                break;
            default:
                invalidArg(`Unknown option: ${arg}`);
        }
    }

    const port = portRaw === undefined || portRaw === "" ? DEFAULT_PORT : Number(portRaw);

    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        invalidArg("--port must be a port number between 0 and 65535");
    }

    if (host.trim().length === 0) {
        invalidArg("--host must not be empty");
    }

    return { port, host: host.trim(), dataDir, open, help };
}

export function cliUsage(): string {
    return [
        "Usage: pi-pocket [options]",
        "",
        "  --port <port>       Port to listen on (default 3100)",
        "  --host <host>       Address to bind (default 127.0.0.1)",
        "  --data-dir <dir>    SQLite and runtime data directory",
        "  --open              Open the app in the default browser",
        "  --help              Show this help",
    ].join("\n");
}

function browserUrl(host: string, port: number): string {
    const target = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
    const formatted = target.includes(":") && !target.startsWith("[") ? `[${target}]` : target;

    return `http://${formatted}:${port}`;
}

async function waitForHealth(port: number, host: string, timeoutMs = 15000): Promise<boolean> {
    if (port === 0) {
        return false;
    }

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        try {
            const response = await fetch(`${browserUrl(host, port)}/api/health`);

            if (response.ok) {
                return true;
            }
        } catch {
            // Server is still starting.
        }

        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
    }

    return false;
}

function openInBrowser(url: string): void {
    const command =
        process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];

    try {
        const child = spawn(command, args, { detached: true, stdio: "ignore" });

        child.on("error", () => {
            console.error(`Could not open a browser. Open this: ${url}`);
        });
        child.unref();
    } catch {
        console.error(`Could not open a browser. Open this: ${url}`);
    }
}

function serverEntry(): string {
    const current = fileURLToPath(import.meta.url);
    const extension = current.endsWith(".ts") ? ".ts" : ".js";

    return fileURLToPath(new URL(`./index${extension}`, import.meta.url));
}

function main(): void {
    let options: CliOptions;

    try {
        options = parseCliArgs(process.argv.slice(2));
    } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
    }

    if (options.help) {
        console.log(cliUsage());

        return;
    }

    const entry = serverEntry();
    let child: ChildProcess | null = null;
    let stopping = false;
    let opened = false;

    const launch = (): void => {
        child = spawn(process.execPath, [entry], {
            stdio: "inherit",
            windowsHide: true,
            env: {
                ...process.env,
                PORT: String(options.port),
                HOST: options.host,
                DATA_DIR: options.dataDir,
            },
        });
        child.on("error", (error) => {
            console.error(error.message);
            process.exit(1);
        });
        child.on("exit", (code) => {
            child = null;

            if (stopping) {
                process.exit(0);
            }

            if (code === RESTART_EXIT_CODE) {
                launch();

                return;
            }

            process.exit(code ?? 1);
        });

        if (options.open && !opened) {
            opened = true;
            void waitForHealth(options.port, options.host).then((ready) => {
                if (ready) {
                    openInBrowser(browserUrl(options.host, options.port));
                }
            });
        }
    };

    const forwardSignal = (signal: NodeJS.Signals): void => {
        stopping = true;

        if (child !== null) {
            child.kill(signal);
        } else {
            process.exit(0);
        }
    };

    process.once("SIGINT", () => forwardSignal("SIGINT"));
    process.once("SIGTERM", () => forwardSignal("SIGTERM"));
    launch();
}

function isDirectInvocation(): boolean {
    const entry = process.argv[1];

    if (entry === undefined) {
        return false;
    }

    const modulePath = fileURLToPath(import.meta.url);

    try {
        return realpathSync(entry) === realpathSync(modulePath);
    } catch {
        return resolve(entry) === resolve(modulePath);
    }
}

if (isDirectInvocation()) {
    main();
}
