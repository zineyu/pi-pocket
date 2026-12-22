/** The launcher's command line: its options, from arguments and the environment, and its help. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs as parseCliArgs } from "node:util";
import { parseSocketPath, socketArgument } from "../server/infra/socket-path.ts";
import { ACCESS_MODES, type AccessMode, isAccessMode } from "./access.ts";
import { restoreTerminal } from "./term.ts";

const HELP = `Pi Pocket: a durable, multiplayer, mobile-first web app for Pi agents.

Usage: pi-pocket [options]

  -a, --access MODE   How other devices reach this server:
                        local            this device only
                        lan              devices on the same network (http)
                        cloudflare       anywhere, through a Cloudflare quick tunnel (https)
                        tailscale        devices on your tailnet
                        tailscale-serve  your tailnet over https (tailscale 1.52+, tailscale serve)
                      Without it, a menu asks (in a terminal) or the last choice is used.
  -y, --yes           Use the last choice without asking
  -p, --port N        Port (default 8787)
      --cwd DIR       Folder for new sessions (default: the current folder)
      --data DIR      Data folder (default ~/.pi-pocket)
      --host HOST     Listen on this address instead of choosing an access mode; it overrides the
                      address a named mode would pick, except with --access tailscale-serve, which
                      always listens on 127.0.0.1
      --socket PATH   Listen on this Unix socket, for a reverse proxy on this machine, instead of an
                      address and an access mode. Its folder must be owned by you or root and writable
                      by no one else (see Remote access in the README)
      --rotate-token  Replace the owner sign-in link, signing out the devices that used it
      --desktop       For the desktop app: this device only (unless --access says otherwise), no menu,
                      no keys, no sign-in link or QR code, and it stops when its input closes. The
                      access choice is not saved
  -h, --help          Show this help

Environment: PI_POCKET_ACCESS, PI_POCKET_PORT, PI_POCKET_DIR, PI_POCKET_HOST, PI_POCKET_SOCKET,
PI_POCKET_GUARD=off`;

export interface Options {
    access: AccessMode | undefined;
    yes: boolean;
    host: string | undefined;
    port: number;
    socket: string | undefined;
    cwd: string;
    data: string;
    rotateToken: boolean;
    desktop: boolean;
}

const CLI_OPTIONS = {
    access: { type: "string", short: "a" },
    yes: { type: "boolean", short: "y" },
    host: { type: "string" },
    port: { type: "string", short: "p" },
    socket: { type: "string" },
    cwd: { type: "string" },
    data: { type: "string" },
    "rotate-token": { type: "boolean" },
    desktop: { type: "boolean" },
    help: { type: "boolean", short: "h" },
} as const;

export function parseArgs(argv: string[]): Options {
    const parsed = (() => {
        try {
            return parseCliArgs({
                args: argv,
                options: CLI_OPTIONS,
                strict: true,
                allowPositionals: false,
                tokens: true,
            });
        } catch (error) {
            fail(`${(error as Error).message}\n\n${HELP}`);
        }
    })();

    const { values, tokens } = parsed;

    if (values.help) {
        console.log(HELP);
        process.exit(0);
    }

    const envAccess = process.env.PI_POCKET_ACCESS;
    const options: Options = {
        access: isAccessMode(envAccess) ? envAccess : undefined,
        yes: values.yes === true,
        host: values.host ?? (process.env.PI_POCKET_HOST || undefined),
        port: Number(values.port ?? process.env.PI_POCKET_PORT ?? 8787),
        socket: process.env.PI_POCKET_SOCKET,
        cwd: resolve(values.cwd ?? process.cwd()),
        data: resolve(values.data ?? process.env.PI_POCKET_DIR ?? join(homedir(), ".pi-pocket")),
        rotateToken: values["rotate-token"] === true,
        desktop: values.desktop === true,
    };

    if (values.access !== undefined) {
        if (!isAccessMode(values.access)) {
            fail(`--access must be one of: ${ACCESS_MODES.join(", ")}`);
        }

        options.access = values.access;
    }

    if (values.socket !== undefined) {
        try {
            options.socket = socketArgument(values.socket);
        } catch (error) {
            fail((error as Error).message);
        }
    }

    const tcpFlag = tokens.find(
        (token) =>
            token.kind === "option" &&
            (token.name === "access" || token.name === "host" || token.name === "port"),
    );

    if (options.desktop) {
        if (values.socket !== undefined) {
            fail("--desktop cannot be combined with --socket: the app window needs an address");
        }

        // The app window is on this machine: it shares nothing with other devices unless its own arguments say so. The
        // environment of a login shell (PI_POCKET_ACCESS, PI_POCKET_HOST, PI_POCKET_SOCKET) does not count.
        options.yes = true;
        options.access = values.access !== undefined ? options.access : "local";
        options.host = values.host !== undefined ? options.host : undefined;
        options.socket = undefined;
    }

    try {
        options.socket = parseSocketPath(options.socket);
    } catch (error) {
        fail((error as Error).message);
    }

    if (options.socket !== undefined && tcpFlag !== undefined && tcpFlag.kind === "option") {
        fail(`--socket cannot be combined with ${tcpFlag.rawName}`);
    }

    if (
        options.socket === undefined &&
        (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535)
    ) {
        fail("--port must be a port number");
    }

    return options;
}

export function fail(message: string): never {
    restoreTerminal();
    console.error(message);
    process.exit(1);
}
