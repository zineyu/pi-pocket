/** Request-lifetime document access and conversation authorization for extension routes. */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type {
    AgentState,
    ConversationId,
    DocumentReader,
    Harness,
    Tx,
} from "@earendil-works/pi-durable";
import type { ConfigStore, User } from "../kernel/config.ts";
import type { SessionMeta } from "../docs.ts";
import { AppError } from "../kernel/errors.ts";
import type { WebRequest } from "./host.ts";

export interface ExtensionRequestDeps {
    readonly defaultCwd: string;
    readonly harness: Pick<Harness, "snapshot" | "commit">;
    readonly config: Pick<ConfigStore, "userById">;
    readonly folderFavorites: { list(user: User): Promise<string[]> };
    readonly commands: {
        createSession(
            user: User,
            request: { cwd?: string; title?: string },
        ): Promise<{ id: number }>;
        updateSession(
            id: ConversationId,
            user: User,
            patch: { archived?: boolean },
        ): Promise<unknown>;
    };
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    requireActiveSession(id: ConversationId): void;
    cwdOf(id: ConversationId): string;
    refreshViews(): void;
}

/** Internal only: no extension can select an actor through the public host. */
export interface RequestActor {
    readonly context: Context;
    current(): User;
    checkSource(agent: AgentState): void;
    authorize(tx: Tx, mutation: boolean): Promise<User>;
}

export class ExtensionRequest implements RequestActor {
    readonly context: Context;
    readonly #stopped = new AbortController();
    readonly #app: ExtensionRequestDeps;
    readonly #by: string;
    readonly #source?: ConversationId;
    #settings: string | undefined;

    constructor(app: ExtensionRequestDeps, by: string, source?: ConversationId) {
        this.#app = app;
        this.#by = by;
        this.#source = source;
        this.context = withAbortSignal(this.#stopped.signal, BACKGROUND_CONTEXT);
    }

    get signal(): AbortSignal {
        return this.#stopped.signal;
    }

    async createSession(request: { cwd: string; title?: string }): Promise<{ id: number }> {
        if (typeof request?.cwd !== "string" || request.cwd.trim() === "") {
            throw new AppError("invalid", "A workspace URI or folder path is required.");
        }

        return this.#app.commands.createSession(this.current(), {
            cwd: request.cwd,
            ...(request.title === undefined ? {} : { title: request.title }),
        });
    }

    async archiveSession(id: number, archived = true): Promise<void> {
        if (!Number.isSafeInteger(id) || id <= 0) {
            throw new AppError("invalid", "Invalid session id.");
        }

        await this.#app.commands.updateSession(id as unknown as ConversationId, this.current(), {
            archived: Boolean(archived),
        });
        this.#app.refreshViews();
    }

    async folders(): Promise<{ defaultCwd: string; favorites: string[] }> {
        const favorites = await this.#app.folderFavorites.list(this.current());

        return { defaultCwd: this.#app.defaultCwd, favorites };
    }

    close = (): void => {
        this.#stopped.abort(new AppError("conflict", "This extension request has ended."));
    };

    current(): User {
        this.signal.throwIfAborted();

        const user = this.#app.config.userById(this.#by);

        if (user === undefined) {
            throw new AppError("forbidden", "You no longer have access to this extension route.");
        }

        if (this.#source !== undefined) {
            const meta = this.#app.sessionMeta(this.#source);

            if (meta === undefined || meta.pip !== undefined) {
                throw new AppError("not_found", "No such source conversation.");
            }

            this.#app.requireActiveSession(this.#source);
        }

        return user;
    }

    bindSource(agent: AgentState): void {
        this.#settings = this.#sourceSettings(agent);
    }

    #sourceSettings(agent: AgentState): string {
        return JSON.stringify({
            cwd: agent.cwd ?? this.#app.cwdOf(this.#source!),
            model: agent.model,
            thinkingLevel: agent.thinkingLevel ?? "off",
        });
    }

    checkSource(agent: AgentState): void {
        this.current();

        if (this.#settings !== this.#sourceSettings(agent)) {
            throw new AppError(
                "conflict",
                "The source settings changed. Review them and try again.",
            );
        }
    }

    async authorize(tx: Tx, mutation: boolean): Promise<User> {
        this.current();

        const user = this.current();

        if (mutation) {
        }

        return user;
    }

    readonly snapshot: DocumentReader["snapshot"] = (async (...args: unknown[]) => {
        this.current();
        args[args.length - 1] = this.context;

        const answer = await Reflect.apply(this.#app.harness.snapshot, this.#app.harness, args);

        this.current();

        return answer;
    }) as DocumentReader["snapshot"];

    readonly commit: WebRequest["commit"] = async (change) => {
        this.current();

        return this.#app.harness.commit(async (tx) => {
            await this.authorize(tx, true);

            const result = await change(tx);

            // A handler may have returned or the person may have lost access while its callback waited.
            await this.authorize(tx, true);

            return result;
        }, this.context);
    };
}
