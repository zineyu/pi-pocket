/** Favorite working folders: private to each person, saved in SQLite, and sent to all their connected devices. */
import { isAbsolute, normalize } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import type { User } from "../kernel/config.ts";
import { FolderFavoritesDoc } from "../docs.ts";
import { AppError } from "../kernel/errors.ts";

export interface FolderFavoritesDeps {
    readonly harness: Pick<Harness, "snapshot" | "commit">;
    readonly clients: ReadonlySet<{ user: User; send(event: string, data: unknown): void }>;
}

const MAX_FAVORITES = 100;

export class FolderFavorites {
    readonly #app: FolderFavoritesDeps;

    constructor(app: FolderFavoritesDeps) {
        this.#app = app;
    }

    async list(user: User): Promise<string[]> {
        const doc = await this.#app.harness.snapshot(FolderFavoritesDoc, BACKGROUND_CONTEXT);

        return [...(doc?.users[user.id] ?? [])];
    }

    /** Explicit star/unstar, not toggle: retries and two devices cannot undo one another's request. */
    async set(user: User, request: { path?: unknown; starred?: unknown }): Promise<void> {
        const app = this.#app;

        if (
            typeof request.path !== "string" ||
            !isAbsolute(request.path) ||
            request.path.length > 4096 ||
            /[\u0000-\u001f\u007f]/.test(request.path) ||
            typeof request.starred !== "boolean"
        ) {
            throw new AppError(
                "invalid",
                "A favorite needs an absolute folder path and a starred boolean.",
            );
        }

        const path = normalize(request.path).replace(/\/$/, "") || "/";

        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(FolderFavoritesDoc);
            const folders = [...(doc.users[user.id] ?? [])];

            if (request.starred) {
                if (folders.includes(path)) {
                    return;
                }

                if (folders.length >= MAX_FAVORITES) {
                    throw new AppError("conflict", "You can keep up to 100 favorite folders.");
                }

                folders.push(path);
                doc.users[user.id] = folders;
            } else {
                doc.users[user.id] = folders.filter((folder) => folder !== path);
            }
        }, BACKGROUND_CONTEXT);
    }

    /** Only committed lists reach browsers, and only the list belonging to the signed-in person. */
    committed(value: { users: Record<string, string[]> } | null): void {
        for (const client of this.#app.clients) {
            client.send("folder-favorites", [...(value?.users[client.user.id] ?? [])]);
        }
    }
}
