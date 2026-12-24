import type {
    BrowserConsoleEntry,
    BrowserOpen,
    BrowserState,
    ServerEvent,
} from "@pi-pocket/shared";
import { AppError, BrowserOpenSchema, CHANNEL_BROWSER_FRAME } from "@pi-pocket/shared";
import type { WsHub } from "../http/ws.ts";
import type { SessionsService } from "../services/sessions.ts";
import { Chromium, type Json } from "./cdp.ts";
import { findBrowser, profileFolder } from "./discovery.ts";
import { localServers as detectLocalServers } from "./local-servers.ts";
import { normalizeUrl } from "./urls.ts";
import { VIEWPORTS, type Viewport, viewportFrom } from "./viewport.ts";

const DEFAULT_FRAME_INTERVAL_MS = 250;
const MAX_CONSOLE_ENTRIES = 200;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export interface BrowserKeyInput {
    key?: string;
    text?: string;
}

export interface BrowserPointerInput {
    action?: "click" | "move" | "down" | "up";
    x: number;
    y: number;
    button?: string;
}

export interface BrowserCdp {
    navigate(url: string): Promise<void>;
    setViewport?(viewport: Viewport): Promise<void>;
    captureScreenshot?(): Promise<Uint8Array>;
    click?(x: number, y: number, button?: string): Promise<void>;
    pointer?(action: string, x: number, y: number, button?: string): Promise<void>;
    key?(input: BrowserKeyInput): Promise<void>;
    onConsole?(listener: (entry: { level: string; text: string }) => void): void;
    onFrame?(listener: (jpeg: Uint8Array) => void): void;
    close?(): void | Promise<void>;
    readonly title?: string;
}

export type BrowserCdpFactory = (
    sessionId: string,
    viewport: Viewport,
) => BrowserCdp | Promise<BrowserCdp>;

export interface BrowserServiceOptions {
    readonly sessions: SessionsService;
    readonly ws?: WsHub;
    readonly cdp?: BrowserCdp | BrowserCdpFactory;
    readonly cdpFactory?: BrowserCdpFactory;
    readonly findExecutable?: () => string | undefined;
    readonly profileRoot?: string;
    readonly frameIntervalMs?: number;
    readonly now?: () => number;
    readonly trustedUrls?: boolean;
}

interface BrowserSession {
    readonly cdp: BrowserCdp;
    readonly streamId: number;
    readonly state: BrowserState;
    readonly console: BrowserConsoleEntry[];
    readonly cwd: string;
    frameTimer: ReturnType<typeof setInterval> | null;
    framePending: boolean;
}

function cloneState(state: BrowserState): BrowserState {
    return {
        ...state,
        viewport: state.viewport === null ? null : { ...state.viewport },
        console: state.console.map((entry) => ({ ...entry })),
    };
}

class RealCdp implements BrowserCdp {
    readonly #chromium: Chromium;
    #sessionId = "";
    readonly #consoleListeners = new Set<(entry: { level: string; text: string }) => void>();
    readonly #frameListeners = new Set<(jpeg: Uint8Array) => void>();
    title = "";

    constructor(chromium: Chromium) {
        this.#chromium = chromium;
    }

    static async create(executable: string, profile: string, viewport: Viewport): Promise<RealCdp> {
        const chromium = await Chromium.launch(executable, profile, [
            `--window-size=${viewport.width},${viewport.height}`,
        ]);
        const cdp = new RealCdp(chromium);

        cdp.#sessionId = await cdp.#attach();
        await cdp.#start(viewport);

        return cdp;
    }

    async #attach(): Promise<string> {
        const target = await this.#chromium.connection.send("Target.createTarget", {
            url: "about:blank",
        });
        const attached = await this.#chromium.connection.send("Target.attachToTarget", {
            targetId: target.targetId,
            flatten: true,
        });
        const sessionId = String(attached.sessionId);

        this.#chromium.connection.listen(sessionId, (method, params) => {
            this.#onEvent(method, params);
        });

        return sessionId;
    }

    #onEvent(method: string, params: Json): void {
        if (method === "Runtime.consoleAPICalled") {
            const args = Array.isArray(params.args) ? params.args : [];
            const text = args.map((arg: Json) => arg?.value ?? arg?.description ?? "").join(" ");

            this.#emitConsole(String(params.type ?? "log"), text);
        } else if (method === "Log.entryAdded") {
            const entry = params.entry ?? {};

            this.#emitConsole(String(entry.level ?? "log"), String(entry.text ?? ""));
        }
    }

    #emitConsole(level: string, text: string): void {
        for (const listener of this.#consoleListeners) {
            listener({ level, text });
        }
    }

    async #start(viewport: Viewport): Promise<void> {
        const send = (method: string, params: Record<string, unknown> = {}) =>
            this.#chromium.connection.send(method, params, this.#sessionId);

        await send("Page.enable");
        await send("Runtime.enable");
        await send("Log.enable");
        await this.setViewport(viewport);
    }

    async navigate(url: string): Promise<void> {
        await this.#chromium.connection.send("Page.navigate", { url }, this.#sessionId);
    }

    async setViewport(viewport: Viewport): Promise<void> {
        await this.#chromium.connection.send(
            "Emulation.setDeviceMetricsOverride",
            {
                width: viewport.width,
                height: viewport.height,
                deviceScaleFactor: viewport.scale,
                mobile: viewport.mobile,
            },
            this.#sessionId,
        );
    }

    async captureScreenshot(): Promise<Uint8Array> {
        const result = await this.#chromium.connection.send(
            "Page.captureScreenshot",
            { format: "jpeg", quality: 70 },
            this.#sessionId,
        );

        return new Uint8Array(Buffer.from(String(result.data ?? ""), "base64"));
    }

    async click(x: number, y: number, button = "left"): Promise<void> {
        await this.pointer("click", x, y, button);
    }

    async pointer(action: string, x: number, y: number, button = "left"): Promise<void> {
        const type =
            action === "move"
                ? "mouseMoved"
                : action === "down"
                  ? "mousePressed"
                  : action === "up"
                    ? "mouseReleased"
                    : undefined;

        if (action === "click") {
            await this.pointer("down", x, y, button);
            await this.pointer("up", x, y, button);
            return;
        }

        if (type === undefined) {
            return;
        }

        await this.#chromium.connection.send(
            "Input.dispatchMouseEvent",
            {
                type,
                x,
                y,
                button: type === "mouseMoved" ? "none" : button,
                clickCount: type === "mouseMoved" ? 0 : 1,
            },
            this.#sessionId,
        );
    }

    async key(input: BrowserKeyInput): Promise<void> {
        if (input.text !== undefined && input.text.length > 0) {
            await this.#chromium.connection.send(
                "Input.insertText",
                { text: input.text },
                this.#sessionId,
            );
        }

        if (input.key !== undefined && input.key.length > 0) {
            await this.#chromium.connection.send(
                "Input.dispatchKeyEvent",
                { type: "keyDown", key: input.key },
                this.#sessionId,
            );
            await this.#chromium.connection.send(
                "Input.dispatchKeyEvent",
                { type: "keyUp", key: input.key },
                this.#sessionId,
            );
        }
    }

    onConsole(listener: (entry: { level: string; text: string }) => void): void {
        this.#consoleListeners.add(listener);
    }

    onFrame(listener: (jpeg: Uint8Array) => void): void {
        this.#frameListeners.add(listener);
    }

    close(): void {
        this.#consoleListeners.clear();
        this.#frameListeners.clear();
        this.#chromium.kill();
    }
}

/** Browser session manager streaming CDP JPEG frames onto the binary WebSocket channel. */
export class BrowserService {
    readonly #sessions: SessionsService;
    readonly #ws?: WsHub;
    readonly #cdp?: BrowserCdp | BrowserCdpFactory;
    readonly #cdpFactory?: BrowserCdpFactory;
    readonly #findExecutable: () => string | undefined;
    readonly #profileRoot: string;
    readonly #frameIntervalMs: number;
    readonly #now: () => number;
    readonly #trustedUrls: boolean;
    readonly #active = new Map<string, BrowserSession>();
    #nextStreamId = 1;

    constructor(options: BrowserServiceOptions) {
        this.#sessions = options.sessions;
        this.#ws = options.ws;
        this.#cdp = options.cdp;
        this.#cdpFactory = options.cdpFactory;
        this.#findExecutable = options.findExecutable ?? (() => findBrowser());
        this.#profileRoot = options.profileRoot ?? process.cwd();
        this.#frameIntervalMs = Math.max(0, options.frameIntervalMs ?? DEFAULT_FRAME_INTERVAL_MS);
        this.#now = options.now ?? Date.now;
        this.#trustedUrls = options.trustedUrls ?? true;
    }

    #publish(sessionId: string): void {
        if (this.#ws === undefined) {
            return;
        }

        this.#ws.broadcast({
            seq: this.#ws.latestSeq(),
            type: "browser.updated",
            state: this.state(sessionId),
        } as ServerEvent);
    }

    async open(sessionId: string, input?: BrowserOpen | string): Promise<BrowserState> {
        const session = this.#sessions.get(sessionId);
        const raw =
            typeof input === "string"
                ? { url: input }
                : input !== undefined && typeof input === "object"
                  ? input
                  : {};
        const parsed = BrowserOpenSchema.safeParse(raw);

        if (!parsed.success) {
            throw new AppError(
                "invalid",
                parsed.error.issues.map((issue) => issue.message).join("; ") ||
                    "Invalid browser options",
            );
        }

        const existing = this.#active.get(sessionId);

        if (existing !== undefined) {
            if (parsed.data.url !== undefined) {
                await this.navigate(sessionId, parsed.data.url);
            }

            return this.state(sessionId);
        }

        const viewport = (parsed.data.viewport !== undefined
            ? viewportFrom(parsed.data.viewport)
            : undefined) ??
            (parsed.data.width !== undefined && parsed.data.height !== undefined
                ? viewportFrom({ width: parsed.data.width, height: parsed.data.height })
                : undefined) ?? { ...VIEWPORTS.desktop };
        const requestedUrl = parsed.data.url ?? "about:blank";
        const url =
            requestedUrl === "about:blank"
                ? "about:blank"
                : normalizeUrl(requestedUrl, { trusted: this.#trustedUrls, cwd: session.cwd });

        if (url === undefined) {
            throw new AppError("invalid", `Invalid browser URL: ${requestedUrl}`);
        }

        let injected: BrowserCdp | undefined;

        if (this.#cdp !== undefined) {
            injected =
                typeof this.#cdp === "function" ? await this.#cdp(sessionId, viewport) : this.#cdp;
        }

        const cdp = await this.#createCdp(sessionId, injected, viewport);
        const consoleEntries: BrowserConsoleEntry[] = [];
        const state: BrowserState = {
            sessionId,
            active: true,
            streamId: this.#allocateStreamId(),
            url,
            title: "",
            viewport: { ...viewport },
            console: consoleEntries,
        };
        const active: BrowserSession = {
            cdp,
            streamId: state.streamId!,
            state,
            console: consoleEntries,
            cwd: session.cwd,
            frameTimer: null,
            framePending: false,
        };

        this.#active.set(sessionId, active);
        cdp.onConsole?.((entry) => {
            if (this.#active.get(sessionId) !== active) {
                return;
            }

            const item: BrowserConsoleEntry = {
                level: String(entry.level ?? "log"),
                text: String(entry.text ?? ""),
                at: this.#now(),
            };

            consoleEntries.push(item);

            if (consoleEntries.length > MAX_CONSOLE_ENTRIES) {
                consoleEntries.splice(0, consoleEntries.length - MAX_CONSOLE_ENTRIES);
            }

            this.#publish(sessionId);
        });
        cdp.onFrame?.((jpeg) => {
            if (this.#active.get(sessionId) === active) {
                this.publishFrame(sessionId, jpeg);
            }
        });

        try {
            await cdp.navigate(url);
        } catch (error) {
            await this.close(sessionId);
            throw error;
        }

        state.title = cdp.title ?? "";
        this.#startFrameLoop(sessionId, active);
        this.#publish(sessionId);

        return this.state(sessionId);
    }

    async navigate(sessionId: string, rawUrl: string): Promise<BrowserState> {
        const active = this.#require(sessionId);
        const url = normalizeUrl(rawUrl, { trusted: this.#trustedUrls, cwd: active.cwd });

        if (url === undefined) {
            throw new AppError("invalid", `Invalid browser URL: ${rawUrl}`);
        }

        await active.cdp.navigate(url);
        active.state.url = url;
        active.state.title = active.cdp.title ?? active.state.title;
        this.#publish(sessionId);

        return this.state(sessionId);
    }

    async pointer(sessionId: string, input: BrowserPointerInput): Promise<BrowserState> {
        const active = this.#require(sessionId);

        if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.y < 0) {
            throw new AppError("invalid", "Pointer coordinates must be non-negative numbers");
        }

        const action = input.action ?? "click";

        if (typeof active.cdp.pointer === "function") {
            await active.cdp.pointer(action, input.x, input.y, input.button ?? "left");
        } else if (action === "click" && typeof active.cdp.click === "function") {
            await active.cdp.click(input.x, input.y, input.button ?? "left");
        }

        return this.state(sessionId);
    }

    async click(sessionId: string, x: number, y: number, button?: string): Promise<BrowserState> {
        return this.pointer(sessionId, {
            action: "click",
            x,
            y,
            ...(button === undefined ? {} : { button }),
        });
    }

    async key(sessionId: string, input: BrowserKeyInput): Promise<BrowserState> {
        const active = this.#require(sessionId);

        if (typeof active.cdp.key === "function") {
            await active.cdp.key(input);
        }

        return this.state(sessionId);
    }

    async captureFrame(sessionId: string): Promise<Uint8Array | null> {
        const active = this.#require(sessionId);

        if (typeof active.cdp.captureScreenshot !== "function") {
            return null;
        }

        const jpeg = await active.cdp.captureScreenshot();

        this.publishFrame(sessionId, jpeg);

        return jpeg;
    }

    publishFrame(sessionId: string, jpeg: Uint8Array): number {
        const active = this.#require(sessionId);

        if (jpeg.byteLength === 0 || jpeg.byteLength > MAX_FRAME_BYTES) {
            throw new AppError("invalid", "JPEG frame is empty or too large");
        }

        return this.#ws?.broadcastBinary(CHANNEL_BROWSER_FRAME, active.streamId, jpeg) ?? 0;
    }

    state(sessionId: string): BrowserState {
        this.#sessions.get(sessionId);
        const active = this.#active.get(sessionId);

        if (active === undefined) {
            return {
                sessionId,
                active: false,
                streamId: null,
                url: "",
                title: "",
                viewport: null,
                console: [],
            };
        }

        active.state.title = active.cdp.title ?? active.state.title;

        return cloneState(active.state);
    }

    console(sessionId: string): BrowserConsoleEntry[] {
        const active = this.#active.get(sessionId);

        return active === undefined ? [] : active.console.map((entry) => ({ ...entry }));
    }

    async localServers(
        exclude: readonly number[] = [],
    ): Promise<Array<{ port: number; url: string; title: string }>> {
        return detectLocalServers(exclude);
    }

    async close(sessionId: string): Promise<BrowserState> {
        const active = this.#active.get(sessionId);

        if (active === undefined) {
            return this.state(sessionId);
        }

        if (active.frameTimer !== null) {
            clearInterval(active.frameTimer);
            active.frameTimer = null;
        }

        this.#active.delete(sessionId);

        try {
            await active.cdp.close?.();
        } catch {
            // Closing the browser is best-effort.
        }

        this.#publish(sessionId);

        return this.state(sessionId);
    }

    async closeAll(): Promise<void> {
        await Promise.all([...this.#active.keys()].map((sessionId) => this.close(sessionId)));
    }

    #require(sessionId: string): BrowserSession {
        this.#sessions.get(sessionId);
        const active = this.#active.get(sessionId);

        if (active === undefined) {
            throw new AppError("not_found", "The browser is not open for this session");
        }

        return active;
    }

    async #createCdp(
        sessionId: string,
        injected: BrowserCdp | undefined,
        viewport: Viewport,
    ): Promise<BrowserCdp> {
        if (injected !== undefined) {
            await injected.setViewport?.(viewport);

            return injected;
        }

        if (this.#cdpFactory !== undefined) {
            return this.#cdpFactory(sessionId, viewport);
        }

        const executable = this.#findExecutable();

        if (executable === undefined) {
            throw new AppError(
                "unavailable",
                "No Chromium-based browser was found on this machine",
            );
        }

        const profile = profileFolder(executable, this.#profileRoot);

        return RealCdp.create(executable, profile, viewport);
    }

    #allocateStreamId(): number {
        const id = this.#nextStreamId;

        this.#nextStreamId = this.#nextStreamId >= 0xffffffff ? 1 : this.#nextStreamId + 1;

        return id;
    }

    #startFrameLoop(sessionId: string, active: BrowserSession): void {
        if (typeof active.cdp.captureScreenshot !== "function" || this.#frameIntervalMs <= 0) {
            return;
        }

        active.frameTimer = setInterval(() => {
            if (active.framePending || this.#active.get(sessionId) !== active) {
                return;
            }

            active.framePending = true;
            active.cdp
                .captureScreenshot?.()
                .then((jpeg) => {
                    if (this.#active.get(sessionId) === active) {
                        this.publishFrame(sessionId, jpeg);
                    }
                })
                .catch(() => {
                    // A frame that cannot be read is skipped; the next tick tries again.
                })
                .finally(() => {
                    active.framePending = false;
                });
        }, this.#frameIntervalMs);
        active.frameTimer.unref?.();
    }
}
