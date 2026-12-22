/**
 * Client SSE lifecycle, room entry/switching, peeks, PiP view, board, usage snapshots, and broadcast scheduling.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { describe } from "../errors.ts";
import type { BrowserState } from "../../browser/page.ts";
import type { EmbedderMessage } from "../../infra/push.ts";
import type { Client, Room } from "../../conversation/room.ts";
import {
    canRefreshUsage,
    type UsageProvider,
    type UsageRefresher,
    type UsageRefreshResult,
    type UsageSnapshot,
    type UsageStore,
} from "../../models/usage.ts";
import type { LimitGate } from "../../models/limit-gate.ts";
import type { Providers } from "../../models/providers.ts";
import { type AppState, MAX_PEEKS, type SubagentEntry } from "./types.ts";

export interface AppClientsDeps {
    readonly browsers: { state(id: number): BrowserState };
    readonly config: { userById(id: string): User | undefined };
    readonly limits: Pick<LimitGate, "gates" | "waits">;
    readonly models: Pick<ModelRuntime, "isUsingOAuth" | "getProvider">;
    readonly pip: {
        ensure(user: User): Promise<ConversationId>;
        state(user: User): unknown;
    };
    readonly providers: Pick<Providers, "list">;
    readonly seen: { attached(client: Client): void };
    readonly themes: { readonly failure: string | undefined };
    readonly usage: Pick<UsageStore, "seen" | "view">;
    readonly usageRefresher: Pick<UsageRefresher, "refresh">;
    canSee(user: User, id: ConversationId): boolean;
    hello(user: User): Promise<Record<string, unknown>>;
    log(line: string): void;
    releaseRoom(room: Room): void;
    room(id: ConversationId): Promise<Room>;
    rootOf(id: ConversationId): ConversationId;
    sessions(): unknown[];
    subagents(user?: User): SubagentEntry[];
}

export function helloFor(client: Client, hello: Record<string, unknown>) {
    return { ...hello, connection: client.connection };
}

export function browserEvent(conversationId: ConversationId, state: BrowserState) {
    return { conversationId: Number(conversationId), ...state };
}

export async function attachClient(
    state: AppState,
    deps: AppClientsDeps,
    client: Client,
): Promise<void> {
    state.clients.add(client);
    const hello = await deps.hello(client.user);

    if (!state.clients.has(client)) {
        return;
    }

    client.send("hello", helloFor(client, hello));
    sendSessions(client, deps.sessions());
    deps.seen.attached(client);
    sendPip(deps, client);
    sendUsage(state, deps, client);

    if (deps.themes.failure !== undefined) {
        client.send("notice", { level: "warning", message: deps.themes.failure });
    }

    await enterRoom(state, deps, client);
}

export function switchClientTo(
    state: AppState,
    deps: AppClientsDeps,
    user: User,
    connection: string,
    id: ConversationId | undefined,
    have: Client["have"],
    seq: number,
): boolean {
    let found = false;

    for (const client of state.clients) {
        if (client.user.id !== user.id || client.connection !== connection) {
            continue;
        }

        found = true;

        if (seq <= (client.switchSeq ?? -Infinity)) {
            continue;
        }

        client.switchSeq = seq;
        const previous = client.conversationId;

        if (previous !== undefined) {
            leaveRoom(state, deps, client, previous);
        }

        client.conversationId = id;

        if (have === undefined) {
            delete client.have;
        } else {
            client.have = have;
        }

        client.send("switched", { seq, conversationId: id ?? null });
        void enterRoom(state, deps, client);

        if (id === undefined) {
            scheduleSessions(state, deps);
        }
    }

    return found;
}

async function enterRoom(state: AppState, deps: AppClientsDeps, client: Client): Promise<void> {
    const visit = (client.visit = (client.visit ?? 0) + 1);
    const id = client.conversationId;

    if (id === undefined) {
        return;
    }

    if (!deps.canSee(client.user, id)) {
        client.send("missing", {
            conversationId: id,
            message: "This session is not shared with you.",
        });
        client.conversationId = undefined;

        return;
    }

    try {
        const room = await deps.room(id);

        if (!state.clients.has(client) || client.visit !== visit) {
            deps.releaseRoom(room);

            return;
        }

        if (!deps.canSee(client.user, id)) {
            deps.releaseRoom(room);
            client.conversationId = undefined;
            client.send("missing", {
                conversationId: id,
                message: "This session is no longer shared with you.",
            });

            return;
        }

        room.keepOpen();
        room.clients.add(client);
        room.push(client, true);
        client.send("browser", browserEvent(room.id, deps.browsers.state(Number(room.id))));

        for (const other of room.clients) {
            if (other !== client) {
                room.push(other, false);
            }
        }

        scheduleSessions(state, deps);
    } catch (error) {
        if (client.visit === visit) {
            client.send("missing", { conversationId: id, message: describe(error) });
        }
    }
}

export function detachClient(state: AppState, deps: AppClientsDeps, client: Client): void {
    if (!state.clients.delete(client)) {
        return;
    }

    for (const id of client.peeks ?? []) {
        unpeek(state, deps, client, id);
    }

    client.peeks = undefined;
    closePip(state, deps, client);

    if (client.conversationId === undefined) {
        return;
    }

    leaveRoom(state, deps, client, client.conversationId);
}

export function leaveRoom(
    state: AppState,
    deps: Pick<AppClientsDeps, "releaseRoom" | "sessions" | "subagents" | "pip">,
    client: Client,
    id: ConversationId,
): void {
    void state.rooms.get(id)?.then(
        (room) => {
            if (!room.clients.delete(client)) {
                return;
            }

            room.schedule();
            scheduleSessions(state, deps);
            deps.releaseRoom(room);
        },
        () => {},
    );
}

export function setClientPeeks(
    state: AppState,
    deps: AppClientsDeps,
    user: User,
    connection: string,
    ids: readonly ConversationId[],
    seq?: number,
): void {
    const wanted = new Set(
        ids
            .filter(
                (id) =>
                    state.sessions[String(deps.rootOf(id))] !== undefined && deps.canSee(user, id),
            )
            .slice(0, MAX_PEEKS),
    );

    for (const client of state.clients) {
        if (client.user.id !== user.id || client.connection !== connection) {
            continue;
        }

        if (seq !== undefined) {
            if (seq <= (client.peekSeq ?? -Infinity)) {
                continue;
            }

            client.peekSeq = seq;
        }

        const had = client.peeks ?? new Set<ConversationId>();

        client.peeks = new Set(wanted);

        for (const id of had) {
            if (!wanted.has(id)) {
                unpeek(state, deps, client, id);
            }
        }

        for (const id of wanted) {
            if (!had.has(id)) {
                void peek(state, deps, client, id);
            }
        }
    }
}

async function peek(
    state: AppState,
    deps: Pick<AppClientsDeps, "room" | "releaseRoom">,
    client: Client,
    id: ConversationId,
): Promise<void> {
    let room: Room;

    try {
        room = await deps.room(id);
    } catch {
        return;
    }

    if (!state.clients.has(client) || client.peeks?.has(id) !== true) {
        deps.releaseRoom(room);

        return;
    }

    if (room.peekers.has(client)) {
        return;
    }

    room.keepOpen();
    room.peekers.add(client);
    room.pushPeek(client);
}

export function unpeek(
    state: AppState,
    deps: Pick<AppClientsDeps, "releaseRoom">,
    client: Client,
    id: ConversationId,
): void {
    void state.rooms.get(id)?.then(
        (room) => {
            if (room.peekers.delete(client)) {
                deps.releaseRoom(room);
            }
        },
        () => {},
    );
}

export async function setClientPip(
    state: AppState,
    deps: AppClientsDeps,
    user: User,
    connection: string,
    on: boolean,
    seq?: number,
): Promise<void> {
    const id = on ? await deps.pip.ensure(user) : undefined;

    for (const client of state.clients) {
        if (client.user.id !== user.id || client.connection !== connection) {
            continue;
        }

        if (seq !== undefined) {
            if (seq <= (client.pipSeq ?? -Infinity)) {
                continue;
            }

            client.pipSeq = seq;
        }

        if (client.pip !== undefined && client.pip.conversationId !== id) {
            closePip(state, deps, client);
        }

        if (id !== undefined && client.pip === undefined) {
            void openPip(state, deps, client, id);
        }
    }

    scheduleSessions(state, deps);
}

async function openPip(
    state: AppState,
    deps: Pick<AppClientsDeps, "room" | "releaseRoom" | "log">,
    tab: Client,
    id: ConversationId,
): Promise<void> {
    const panel: Client = {
        id: tab.id,
        user: tab.user,
        connection: tab.connection,
        conversationId: id,
        get visible() {
            return tab.visible;
        },
        sentEntries: new Set<number>(),
        orderKey: "",
        send: (event, data) => {
            if (event === "view") {
                tab.send("pipview", data);
            }
        },
    };

    tab.pip = panel;
    let room: Room;

    try {
        room = await deps.room(id);
    } catch (error) {
        if (tab.pip === panel) {
            tab.pip = undefined;
        }

        deps.log(`PiP's view did not open: ${describe(error)}`);

        return;
    }

    if (!state.clients.has(tab) || tab.pip !== panel) {
        deps.releaseRoom(room);

        return;
    }

    room.keepOpen();
    room.clients.add(panel);
    room.push(panel, true);
}

function closePip(
    state: AppState,
    deps: Pick<AppClientsDeps, "releaseRoom" | "sessions" | "subagents" | "pip">,
    tab: Client,
): void {
    const panel = tab.pip;

    tab.pip = undefined;

    if (panel?.conversationId !== undefined) {
        leaveRoom(state, deps, panel, panel.conversationId);
    }
}

export function buildUsageSnapshot(deps: AppClientsDeps): UsageSnapshot {
    const now = Date.now();
    const known = new Map<
        string,
        { id: string; name: string; kind: UsageProvider["kind"]; refreshable?: true }
    >();
    const kindOf = (id: string): UsageProvider["kind"] =>
        deps.models.isUsingOAuth(id) ? "subscription" : "key";

    const entryOf = (id: string, name: string) => {
        const kind = kindOf(id);

        return {
            id,
            name,
            kind,
            ...(canRefreshUsage(id, kind) ? { refreshable: true as const } : {}),
        };
    };

    for (const provider of deps.providers.list(true)) {
        if (provider.configured) {
            known.set(provider.id, entryOf(provider.id, provider.name));
        }
    }

    for (const id of deps.usage.seen()) {
        if (!known.has(id)) {
            known.set(id, entryOf(id, deps.models.getProvider(id)?.name ?? id));
        }
    }

    const gates = deps.limits.gates().filter((gate) => gate.scope !== "request");

    return {
        at: now,
        providers: [...known.values()].map((provider) => {
            const mine = gates.filter((gate) => gate.provider === provider.id);
            const reach = (gate: (typeof mine)[number]) => gate.resetAt ?? gate.until;
            const whole = mine
                .filter((gate) => gate.scope !== "model" || gate.modelId === undefined)
                .sort((a, b) => b.until - a.until)[0];
            const single = new Map<string, { modelId: string; until: number; reason: string }>();

            for (const gate of mine) {
                if (gate.scope === "model" && gate.modelId !== undefined) {
                    const before = single.get(gate.modelId);

                    if (before === undefined || reach(gate) > before.until) {
                        single.set(gate.modelId, {
                            modelId: gate.modelId,
                            until: reach(gate),
                            reason: gate.reason,
                        });
                    }
                }
            }

            return deps.usage.view(
                provider,
                whole === undefined ? undefined : { until: reach(whole), reason: whole.reason },
                [...single.values()],
            );
        }),
    };
}

export async function refreshUsageSnapshot(
    deps: AppClientsDeps,
    providerId?: string,
    signal?: AbortSignal,
): Promise<UsageRefreshResult> {
    const refreshable = buildUsageSnapshot(deps)
        .providers.filter((provider) => provider.refreshable === true)
        .map((provider) => provider.id);
    const targets =
        providerId === undefined ? refreshable : refreshable.filter((id) => id === providerId);
    const outcome = await deps.usageRefresher.refresh(targets, signal);

    return { ...buildUsageSnapshot(deps), ...outcome };
}

export function scheduleUsageChanged(state: AppState, deps: AppClientsDeps): void {
    if (state.usageTimer !== undefined || state.closing !== undefined) {
        return;
    }

    state.usageTimer = setTimeout(() => {
        state.usageTimer = undefined;
        const snapshot = buildUsageSnapshot(deps);

        for (const client of state.clients) {
            sendUsage(state, deps, client, snapshot);
        }
    }, 1_500);
    state.usageTimer.unref();
}

function sendUsage(
    _state: AppState,
    deps: AppClientsDeps,
    client: Client,
    snapshot: UsageSnapshot = buildUsageSnapshot(deps),
): void {
    const json = JSON.stringify(snapshot.providers);

    if (json !== client.usageSent) {
        client.usageSent = json;
        client.send("usage", snapshot);
    }
}

export function sendPip(deps: Pick<AppClientsDeps, "pip">, client: Client): void {
    const json = JSON.stringify(deps.pip.state(client.user));

    if (json !== client.pipSent) {
        client.pipSent = json;
        client.send("pip", JSON.parse(json) as unknown);
    }
}

export function setClientVisible(state: AppState, user: User, tab: string, visible: boolean): void {
    for (const client of state.clients) {
        if (client.user.id !== user.id || client.id !== tab || client.visible === visible) {
            continue;
        }

        client.visible = visible;
    }
}

export function notifyEmbedders(state: AppState, userId: string, message: EmbedderMessage): number {
    message = {
        ...message,
        title: message.title.slice(0, 200),
        body: message.body.slice(0, 1000),
    };
    let sent = 0;

    for (const client of state.clients) {
        if (client.user.id === userId && client.embedder !== undefined) {
            client.send(client.embedder, message);
            sent += 1;
        }
    }

    return sent;
}

export function hasEmbedders(state: AppState, userId?: string): boolean {
    for (const client of state.clients) {
        if (client.embedder !== undefined && (userId === undefined || client.user.id === userId)) {
            return true;
        }
    }

    return false;
}

export function setClientBoard(
    state: AppState,
    deps: Pick<AppClientsDeps, "subagents">,
    user: User,
    connection: string,
    on: boolean,
    seq?: number,
): void {
    for (const client of state.clients) {
        if (client.user.id !== user.id || client.connection !== connection) {
            continue;
        }

        if (seq !== undefined) {
            if (seq <= (client.boardSeq ?? -Infinity)) {
                continue;
            }

            client.boardSeq = seq;
        }

        client.board = on;
        client.boardSent = undefined;

        if (on) {
            sendBoard(client, deps.subagents());
        }
    }
}

function sendBoard(client: Client, entries: SubagentEntry[]): void {
    const json = JSON.stringify(entries);

    if (json !== client.boardSent) {
        client.boardSent = json;
        client.send("subagents", entries);
    }
}

export function scheduleSessions(
    state: AppState,
    deps: Pick<AppClientsDeps, "sessions" | "subagents" | "pip">,
): void {
    if (state.closing !== undefined || state.sessionsTimer !== undefined) {
        return;
    }

    state.sessionsTimer = setTimeout(() => {
        state.sessionsTimer = undefined;

        if (state.closing !== undefined) {
            return;
        }

        const all = deps.sessions();
        const allJson = JSON.stringify(all);
        let board: SubagentEntry[] | undefined;

        for (const client of state.clients) {
            sendSessions(client, all, allJson);
            sendPip(deps, client);

            if (client.board === true) {
                board ??= deps.subagents();
                sendBoard(client, board);
            }
        }
    }, 400);
}

export function sendSessions(
    client: Client,
    sessions: unknown[],
    json = JSON.stringify(sessions),
): void {
    if (json !== client.sessionsSent) {
        client.sessionsSent = json;
        client.send("sessions", sessions);
    }
}

export function evictClient(
    state: AppState,
    deps: Pick<AppClientsDeps, "releaseRoom" | "sessions" | "subagents" | "pip">,
    client: Client,
    message: string,
): void {
    const id = client.conversationId;

    if (id === undefined) {
        return;
    }

    client.conversationId = undefined;
    client.send("missing", { conversationId: id, message });
    leaveRoom(state, deps, client, id);
}

export async function refreshClients(
    state: AppState,
    deps: Pick<AppClientsDeps, "hello">,
    to: (user: User) => boolean = () => true,
): Promise<void> {
    for (const client of state.clients) {
        if (to(client.user)) {
            client.send("hello", helloFor(client, await deps.hello(client.user)));
        }
    }
}

export async function refreshUserClients(
    state: AppState,
    deps: Pick<AppClientsDeps, "config" | "hello" | "sessions" | "subagents">,
    userId: string,
): Promise<void> {
    const user = deps.config.userById(userId);

    if (user === undefined) {
        return;
    }

    for (const client of state.clients) {
        if (client.user.id !== userId) {
            continue;
        }

        client.send("hello", helloFor(client, await deps.hello(user)));
        sendSessions(client, deps.sessions());

        if (client.board === true) {
            client.boardSent = undefined;
            sendBoard(client, deps.subagents());
        }
    }
}

export function sendNotice(
    state: AppState,
    deps: Pick<AppClientsDeps, "canSee" | "log">,
    level: "info" | "warning" | "error",
    message: string,
    conversationId?: ConversationId,
): void {
    deps.log(`[${level}] ${message}`);

    for (const client of state.clients) {
        const reaches =
            conversationId === undefined
                ? true
                : (client.conversationId === conversationId ||
                      client.pip?.conversationId === conversationId) &&
                  deps.canSee(client.user, conversationId);

        if (reaches) {
            client.send("notice", { level, message });
        }
    }
}

export function sendOwnerNotice(
    state: AppState,
    deps: Pick<AppClientsDeps, "log">,
    level: "info" | "warning" | "error",
    message: string,
): void {
    deps.log(`[${level}] ${message}`);

    for (const client of state.clients) {
        client.send("notice", { level, message });
    }
}

export function isWatchingClient(
    state: AppState,
    assistantTurns: { following(userId: string, id: ConversationId): boolean },
    userId: string,
    id: ConversationId,
): boolean {
    for (const client of state.clients) {
        if (
            client.user.id === userId &&
            (client.conversationId === id || client.pip?.conversationId === id) &&
            client.visible !== false
        ) {
            return true;
        }
    }

    return assistantTurns.following(userId, id);
}

export function handleLimitsChanged(
    state: AppState,
    deps: Pick<AppClientsDeps, "limits" | "rootOf"> & {
        scheduleSessions(): void;
        usageChanged(): void;
    },
    limitWaiting: Set<number>,
): Set<number> {
    deps.usageChanged();
    const now = new Set(deps.limits.waits().map((wait) => wait.conversationId));
    const changed = new Set([...limitWaiting, ...now]);

    for (const id of changed) {
        const conversation = id as unknown as ConversationId;

        for (const room of new Set([conversation, deps.rootOf(conversation)])) {
            void state.rooms.get(room)?.then(
                (open) => open.schedule(),
                () => {},
            );
        }
    }

    if (changed.size > 0) {
        deps.scheduleSessions();
    }

    return now;
}
