/**
 * Heavy-task turn lock inspection (`heavy.<n>.holder` / `.lock`) and queue status for `BackgroundTasks`.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BackgroundTask } from "../docs.ts";
import type { User } from "../kernel/config.ts";
import type { ManagedStorage } from "../infra/managed-storage.ts";
import { wait } from "./background-core.ts";

export interface BackgroundTurnsDeps {
    readonly dataDir: string;
    readonly managedStorage: Pick<ManagedStorage, "root">;
    hasRunningBackground(id: ConversationId): boolean;
    steeringUser(id: ConversationId, personId: string | undefined): User | undefined;
    conversationTitle(id: ConversationId): Promise<string>;
}

export class BackgroundTurns {
    readonly #app: BackgroundTurnsDeps;
    readonly #dir: (conversationId: ConversationId, create?: boolean) => string;
    readonly #exitCodes: (
        conversationId: ConversationId,
        id: string,
    ) => { code: number; log: number; at: number } | undefined;
    readonly #stored: (
        conversationId: ConversationId,
        id: string,
    ) => Promise<BackgroundTask | undefined>;
    #flock: boolean | undefined;

    constructor(
        app: BackgroundTurnsDeps,
        dir: (conversationId: ConversationId, create?: boolean) => string,
        exitCodes: (
            conversationId: ConversationId,
            id: string,
        ) => { code: number; log: number; at: number } | undefined,
        stored: (conversationId: ConversationId, id: string) => Promise<BackgroundTask | undefined>,
    ) {
        this.#app = app;
        this.#dir = dir;
        this.#exitCodes = exitCodes;
        this.#stored = stored;
    }

    queued(conversationId: ConversationId, item: BackgroundTask): boolean {
        if (item.status !== "running" && item.status !== "starting") {
            return false;
        }

        try {
            return existsSync(join(this.#dir(conversationId), `${item.id}.queued`));
        } catch {
            return false;
        }
    }

    queuedCount(conversationId: ConversationId): number {
        try {
            return readdirSync(this.#dir(conversationId)).filter((name) => name.endsWith(".queued"))
                .length;
        } catch {
            return 0;
        }
    }

    activeHeavyTurns(): number {
        let active = 0;

        for (const turn of this.turns()) {
            if (
                this.#app.hasRunningBackground(turn.conversationId) &&
                this.#exitCodes(turn.conversationId, turn.id) === undefined &&
                !existsSync(join(this.#dir(turn.conversationId), `${turn.id}.queued`))
            ) {
                active += 1;
            }
        }

        return active;
    }

    turns(): { marker: string; conversationId: ConversationId; id: string; since: number }[] {
        const turns: {
            marker: string;
            conversationId: ConversationId;
            id: string;
            since: number;
        }[] = [];

        try {
            const folder = this.#app.managedStorage.root("background");
            const bySlot = new Map<
                string,
                {
                    marker: string;
                    conversationId: ConversationId;
                    id: string;
                    since: number;
                    isHolder: boolean;
                }
            >();

            for (const name of readdirSync(folder)) {
                const match = /^heavy\.(\d+)\.(holder|lock)$/.exec(name);

                if (match === null) {
                    continue;
                }

                const slot = match[1]!;
                const isHolder = match[2] === "holder";
                const path = join(folder, name);
                const marker = readFileSync(path, "utf8");
                const held = /#([1-9]\d*)\/(\w+)$/.exec(marker);

                if (held !== null && marker.startsWith(`${this.#app.dataDir}#`)) {
                    const since = statSync(path).mtimeMs;
                    const prev = bySlot.get(slot);

                    if (
                        prev === undefined ||
                        since > prev.since ||
                        (since === prev.since && isHolder && !prev.isHolder)
                    ) {
                        bySlot.set(slot, {
                            marker,
                            conversationId: Number(held[1]) as unknown as ConversationId,
                            id: held[2]!,
                            since,
                            isHolder,
                        });
                    }
                }
            }

            for (const { marker, conversationId, id, since } of bySlot.values()) {
                turns.push({ marker, conversationId, id, since });
            }
        } catch {
            // No lock files yet, or one went while it was read.
        }

        return turns;
    }

    holdsTurn(conversationId: ConversationId, item: BackgroundTask): boolean {
        return (
            item.status === "running" &&
            !this.queued(conversationId, item) &&
            this.turns().some(
                (turn) => turn.conversationId === conversationId && turn.id === item.id,
            )
        );
    }

    async heavyTurns(
        _source: ConversationId,
        viewer: string | undefined,
    ): Promise<{ title?: string; since: number }[]> {
        const app = this.#app;
        const turns: { title?: string; since: number }[] = [];

        for (const turn of this.turns()) {
            const target = turn.conversationId;
            const item = await this.#stored(target, turn.id).catch(() => undefined);

            if (item?.status !== "running" || this.queued(target, item)) {
                continue;
            }

            const shown = app.steeringUser(target, viewer) !== undefined;

            turns.push({
                ...(shown ? { title: await app.conversationTitle(target) } : {}),
                since: turn.since,
            });
        }

        return turns.sort((a, b) => a.since - b.since);
    }

    takesTurns(): boolean {
        this.#flock ??=
            process.platform === "linux" &&
            spawnSync("flock", ["-n", "-E", "75", "/dev/null", "true"], { stdio: "ignore" })
                .status === 0;

        return this.#flock;
    }

    async turnTaken(
        conversationId: ConversationId,
        item: BackgroundTask,
        marker: string,
    ): Promise<void> {
        const until = Date.now() + 2000;

        while (
            Date.now() < until &&
            !this.queued(conversationId, item) &&
            !this.turns().some((turn) => turn.marker === marker) &&
            this.#exitCodes(conversationId, item.id) === undefined
        ) {
            await wait(20);
        }
    }
}
