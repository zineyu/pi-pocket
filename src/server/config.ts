import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root: `web/` and `src/` live here, and `node_modules/` too, except in an npx or local install. */
export const APP_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/**
 * The node_modules folder with the package `name`, as Node looks for it from `from`: Pi Pocket's own, or one above
 * it, where npm puts Pi Pocket's packages in an npx or local install. Pi Pocket's own when none has it.
 */
export function modulesWith(name: string, from = APP_ROOT): string {
    for (let folder = from; ;) {
        const modules = basename(folder) === "node_modules" ? folder : join(folder, "node_modules");

        if (existsSync(join(modules, name, "package.json"))) {
            return modules;
        }

        const parent = dirname(folder);

        if (parent === folder) {
            return join(from, "node_modules");
        }

        folder = parent;
    }
}

/** Where Pi Pocket keeps its database, users, uploads, and logs. */
export function dataDir(): string {
    return process.env.PI_POCKET_DIR ?? join(homedir(), ".pi-pocket");
}

export interface User {
    id: string;
    name: string;
    /** sha256 of the owner's login token; the token itself is only kept in `ownerToken`. */
    tokenHash: string;
    /** Changes when sign-out cannot persist revocation in the push store. */
    pushGeneration?: string;
    createdAt: number;
}

/** Who is signed in, as `hello` says it to a tab, and as the app page carries it (`serveApp`). */
export function helloUser(user: User) {
    return {
        id: user.id,
        name: user.name,
    };
}

/** An invite not yet used, kept by its code's sha256 (the code itself is only shown to whoever made it). */
export interface StoredInvite {
    codeHash: string;
    expiresAt: number;
}

/** The theme (a theme folder's id, or "pocket") and the colors ("desktop", a palette's id, or a folder's) a browser
 * starts with until its person chooses. */
export interface ThemeDefault {
    look: string;
    colors: string;
}
export interface ModelChoice {
    provider: string;
    modelId: string;
    thinkingLevel?: string;
}

export interface WorktreeAutoCleanupConfig {
    enabled: boolean;
    idleDays: number;
}

export const DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS = 30;
export const MIN_WORKTREE_AUTO_CLEANUP_DAYS = 7;
export const MAX_WORKTREE_AUTO_CLEANUP_DAYS = 365;

export function isValidWorktreeAutoCleanupDays(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= MIN_WORKTREE_AUTO_CLEANUP_DAYS &&
        value <= MAX_WORKTREE_AUTO_CLEANUP_DAYS
    );
}

interface PocketConfig {
    version: 1;
    /** Printed in the login URL at every start. Keep this file private. */
    ownerToken: string;
    owner: User;
    /** Invites not yet used: kept here so one that lasts a day or a week outlives a restart. */
    invites?: StoredInvite[];
    lastModel?: ModelChoice;
    /** The model and thinking level new sessions start with, as the owner chose; absent: the last one picked. */
    defaultModel?: ModelChoice;
    /** The theme and colors of browsers that have not chosen their own (`theme.js`), as the owner chose; absent: Pocket. */
    themeDefault?: ThemeDefault;
    /** Extension modules (file names in `src/server/extensions/`) the owner turned off. */
    disabledExtensions?: string[];
    /** Extension modules enabled at profile creation or by the owner; overrides the loader's legacy defaults. */
    enabledExtensions?: string[];
    /** The tokens of context above which PiP compacts itself once idle; 0: only as sessions do. Absent: the default. */
    pipCompactAt?: number;
    /** Optional per-model auto-compaction thresholds for ordinary sessions (`provider/modelId` → tokens). */
    modelAutoCompactAt?: Record<string, number>;
    /**
     * The models (`provider/modelId`) Pi may start subagents on, as the owner allowed them.
     * Absent or empty: none, and subagents always run on their session's model.
     */
    subagentModels?: string[];
    /**
     * The classifier model (`provider/modelId`) modules use when their own setting is empty, as the owner chose it in
     * Providers. Absent: none chosen, and the classifier features do nothing.
     */
    classifierModel?: string;
    /** The most hours a run waits for a model's limit to clear (`limit-gate.ts`); 0: it does not wait. Absent: 6. */
    limitWaitHours?: number;
    /**
     * The owner's values for the settings extension modules declare (`web.settings`), by module and setting name. A
     * setting with no value here has its default. Since 0.22.0; an older Pi Pocket ignores it.
     */
    extensionSettings?: Record<string, Record<string, string | number | boolean>>;
    /**
     * Opt-in automatic cleanup of idle, clean, Pocket-owned archived session worktrees (`session-cleanup.ts`).
     * Disabled by default; an older Pi Pocket ignores it.
     */
    worktreeAutoCleanup?: WorktreeAutoCleanupConfig;
}

/** The hours a run waits for a model's limit to clear, until the owner says otherwise. */
export const DEFAULT_LIMIT_WAIT_HOURS = 6;

function newToken(): string {
    return randomBytes(24).toString("base64url");
}

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

function sameHash(a: string, b: string): boolean {
    const left = Buffer.from(a, "hex");
    const right = Buffer.from(b, "hex");

    return left.length === right.length && timingSafeEqual(left, right);
}

/** The most invites kept live at once. */
export const MAX_INVITES = 50;

/** The old multi-person shape, read once and collapsed to its owner. */
interface LegacyConfig extends Partial<PocketConfig> {
    users?: unknown[];
    approvals?: unknown;
}

function legacyOwner(raw: LegacyConfig): { owner: User } {
    const users = Array.isArray(raw.users) ? raw.users : [];
    const pick =
        users.find((each) => (each as { role?: unknown } | null)?.role === "owner") ?? users[0];
    const candidate = pick as Partial<User> | undefined;

    if (
        candidate !== undefined &&
        typeof candidate.id === "string" &&
        typeof candidate.name === "string" &&
        typeof candidate.tokenHash === "string"
    ) {
        return {
            owner: {
                id: candidate.id,
                name: candidate.name,
                tokenHash: candidate.tokenHash,
                ...(typeof candidate.pushGeneration === "string"
                    ? { pushGeneration: candidate.pushGeneration }
                    : {}),
                createdAt: typeof candidate.createdAt === "number" ? candidate.createdAt : Date.now(),
            },
        };
    }

    const ownerToken =
        typeof raw.ownerToken === "string" && raw.ownerToken !== "" ? raw.ownerToken : newToken();

    return {
        owner: {
            id: randomUUID(),
            name: "Owner",
            tokenHash: hashToken(ownerToken),
            createdAt: Date.now(),
        },
    };
}

function legacyInvites(raw: LegacyConfig): { invites?: StoredInvite[]; changed: boolean } {
    if (!Array.isArray(raw.invites)) {
        return { changed: false };
    }

    const invites: StoredInvite[] = [];
    let changed = false;

    for (const item of raw.invites) {
        const invite = item as Partial<StoredInvite> & { role?: unknown; session?: unknown };

        if (
            (invite.role === undefined || invite.role === "owner") &&
            invite.session === undefined &&
            typeof invite.codeHash === "string" &&
            typeof invite.expiresAt === "number"
        ) {
            invites.push({ codeHash: invite.codeHash, expiresAt: invite.expiresAt });
        }

        if (Object.keys(invite).length !== 2 || invite.role !== undefined) {
            changed = true;
        }
    }

    return { ...(invites.length === 0 ? {} : { invites }), changed };
}

/** `config.json` in the data directory, written atomically with mode 0600. */
export class ConfigStore {
    readonly file: string;
    #config: PocketConfig;

    constructor(directory: string) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.file = join(directory, "config.json");

        if (existsSync(this.file)) {
            const raw = JSON.parse(readFileSync(this.file, "utf8")) as LegacyConfig;
            let migrated = raw.owner === undefined || raw.users !== undefined || "approvals" in raw;
            const owner = raw.owner ?? legacyOwner(raw).owner;
            const invites = legacyInvites(raw);

            migrated ||= invites.changed;

            const { users: _users, approvals: _approvals, ...rest } = raw;

            this.#config = {
                ...rest,
                version: raw.version ?? 1,
                ownerToken: raw.ownerToken ?? newToken(),
                owner,
                ...(invites.invites === undefined ? {} : { invites: invites.invites }),
            };

            if (migrated) {
                this.save();
            }
        } else {
            const ownerToken = newToken();

            this.#config = {
                version: 1,
                ownerToken,
                // Seed new profiles only. Missing flags in an existing profile must keep their old meaning.
                enabledExtensions: [
                    "agent-teams.ts",
                    "pocket-relay.ts",
                    "relay-triage.ts",
                    "run-outcomes.ts",
                ],
                owner: {
                    id: randomUUID(),
                    name: "Owner",
                    tokenHash: hashToken(ownerToken),
                    createdAt: Date.now(),
                },
            };
            this.save();
        }
    }

    get ownerToken(): string {
        return this.#config.ownerToken;
    }

    get owner(): User {
        return this.#config.owner;
    }

    get lastModel(): ModelChoice | undefined {
        return this.#config.lastModel;
    }

    set lastModel(choice: ModelChoice | undefined) {
        this.#config.lastModel = choice;
        this.save();
    }

    get themeDefault(): ThemeDefault | undefined {
        return this.#config.themeDefault;
    }

    set themeDefault(choice: ThemeDefault | undefined) {
        if (choice === undefined) {
            delete this.#config.themeDefault;
        } else {
            this.#config.themeDefault = choice;
        }

        this.save();
    }

    get defaultModel(): ModelChoice | undefined {
        return this.#config.defaultModel;
    }

    set defaultModel(choice: ModelChoice | undefined) {
        if (choice === undefined) {
            delete this.#config.defaultModel;
        } else {
            this.#config.defaultModel = choice;
        }

        this.save();
    }

    /** The owner's values for a module's settings (`web.settings`): a copy, by name. */
    extensionSettings(module: string): Record<string, string | number | boolean> {
        return { ...(this.#config.extensionSettings?.[module] ?? {}) };
    }

    /** The modules the owner set values for, on or off. */
    extensionSettingModules(): string[] {
        return Object.keys(this.#config.extensionSettings ?? {});
    }

    /** Keep a module's values, all of them at once; none drops its entry. */
    setExtensionSettings(module: string, values: Record<string, string | number | boolean>): void {
        const all = { ...(this.#config.extensionSettings ?? {}) };

        if (Object.keys(values).length === 0) {
            delete all[module];
        } else {
            all[module] = { ...values };
        }

        if (Object.keys(all).length === 0) {
            delete this.#config.extensionSettings;
        } else {
            this.#config.extensionSettings = all;
        }

        this.save();
    }

    /** The owner's choice of when PiP compacts itself (`pip-compact.ts`); undefined: its default. */
    get pipCompactAt(): number | undefined {
        return this.#config.pipCompactAt;
    }

    set pipCompactAt(tokens: number | undefined) {
        if (tokens === undefined) {
            delete this.#config.pipCompactAt;
        } else {
            this.#config.pipCompactAt = tokens;
        }

        this.save();
    }

    /** Optional per-model auto-compaction thresholds for ordinary sessions (`provider/modelId` → tokens). */
    get modelAutoCompactAt(): Readonly<Record<string, number>> {
        const raw = this.#config.modelAutoCompactAt;

        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return {};
        }

        const out: Record<string, number> = {};

        for (const [spec, tokens] of Object.entries(raw)) {
            const key = spec.trim();
            const slash = key.indexOf("/");

            if (
                slash > 0 &&
                slash < key.length - 1 &&
                typeof tokens === "number" &&
                Number.isSafeInteger(tokens) &&
                tokens > 0
            ) {
                out[key] = tokens;
            }
        }

        return out;
    }

    setModelAutoCompactAt(model: string, tokens: number | undefined): void {
        const key = model.trim();
        const next: Record<string, number> = { ...this.modelAutoCompactAt };

        if (tokens === undefined) {
            delete next[key];
        } else {
            next[key] = tokens;
        }

        if (Object.keys(next).length === 0) {
            delete this.#config.modelAutoCompactAt;
        } else {
            this.#config.modelAutoCompactAt = next;
        }

        this.save();
    }

    /** The models Pi may start subagents on (`provider/modelId`); empty: none. */
    get subagentModels(): readonly string[] {
        const models = this.#config.subagentModels;

        // Read from a file people may have edited: only provider/modelId strings count.
        return Array.isArray(models)
            ? models
                  .filter((each) => typeof each === "string")
                  .map((each) => each.trim())
                  .filter((each) => each.indexOf("/") > 0)
            : [];
    }

    set subagentModels(models: readonly string[]) {
        if (models.length === 0) {
            delete this.#config.subagentModels;
        } else {
            this.#config.subagentModels = [...models];
        }

        this.save();
    }

    /** The owner's shared classifier model (`provider/modelId`); undefined: none chosen. */
    get classifierModel(): string | undefined {
        const model = this.#config.classifierModel;

        // Read from a file people may have edited: only a provider/modelId string counts.
        return typeof model === "string" && model.indexOf("/") > 0 ? model.trim() : undefined;
    }

    set classifierModel(model: string | undefined) {
        if (model === undefined) {
            delete this.#config.classifierModel;
        } else {
            this.#config.classifierModel = model;
        }

        this.save();
    }

    /** How many hours a run waits for a limit to clear, at most; 0: not at all. */
    get limitWaitHours(): number {
        const hours = this.#config.limitWaitHours;

        return typeof hours === "number" && Number.isFinite(hours) && hours >= 0
            ? Math.min(hours, 24)
            : DEFAULT_LIMIT_WAIT_HOURS;
    }

    set limitWaitHours(hours: number) {
        if (hours === DEFAULT_LIMIT_WAIT_HOURS) {
            delete this.#config.limitWaitHours;
        } else {
            this.#config.limitWaitHours = Math.min(Math.max(hours, 0), 24);
        }

        this.save();
    }

    /** Opt-in automatic cleanup of clean, idle, Pocket-owned archived worktrees. Fails closed to disabled. */
    get worktreeAutoCleanup(): WorktreeAutoCleanupConfig {
        const raw = this.#config.worktreeAutoCleanup;

        if (raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return { enabled: false, idleDays: DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS };
        }

        if (typeof raw.enabled !== "boolean" || !isValidWorktreeAutoCleanupDays(raw.idleDays)) {
            return { enabled: false, idleDays: DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS };
        }

        return {
            enabled: raw.enabled,
            idleDays: raw.idleDays,
        };
    }

    set worktreeAutoCleanup(next: WorktreeAutoCleanupConfig) {
        if (typeof next.enabled !== "boolean" || !isValidWorktreeAutoCleanupDays(next.idleDays)) {
            throw new RangeError(
                `worktreeAutoCleanup must have a boolean enabled flag and an integer idleDays from ${MIN_WORKTREE_AUTO_CLEANUP_DAYS} to ${MAX_WORKTREE_AUTO_CLEANUP_DAYS}.`,
            );
        }

        const { enabled, idleDays } = next;

        if (!enabled && idleDays === DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS) {
            delete this.#config.worktreeAutoCleanup;
        } else {
            this.#config.worktreeAutoCleanup = { enabled, idleDays };
        }

        this.save();
    }

    get disabledExtensions(): readonly string[] {
        return this.#config.disabledExtensions ?? [];
    }

    get enabledExtensions(): readonly string[] {
        return this.#config.enabledExtensions ?? [];
    }

    /** Whether the owner turned a module on or off; undefined when they never chose, so its default applies. */
    extensionChoice(file: string): boolean | undefined {
        if (this.#config.disabledExtensions?.includes(file)) {
            return false;
        }

        if (this.#config.enabledExtensions?.includes(file)) {
            return true;
        }

        return undefined;
    }

    setExtensionEnabled(file: string, enabled: boolean): void {
        const disabled = new Set(this.#config.disabledExtensions ?? []);
        const turnedOn = new Set(this.#config.enabledExtensions ?? []);

        if (enabled) {
            disabled.delete(file);
            turnedOn.add(file);
        } else {
            disabled.add(file);
            turnedOn.delete(file);
        }

        if (disabled.size === 0) {
            delete this.#config.disabledExtensions;
        } else {
            this.#config.disabledExtensions = [...disabled].sort();
        }

        if (turnedOn.size === 0) {
            delete this.#config.enabledExtensions;
        } else {
            this.#config.enabledExtensions = [...turnedOn].sort();
        }

        this.save();
    }

    userByToken(token: string): User | undefined {
        const hash = hashToken(token);

        return sameHash(this.#config.owner.tokenHash, hash) ? this.#config.owner : undefined;
    }

    userById(id: string): User | undefined {
        return this.#config.owner.id === id ? this.#config.owner : undefined;
    }

    pushCredential(id: string): string | undefined {
        const user = this.userById(id);

        return user?.tokenHash
            ? hashToken(`push:${user.tokenHash}:${user.pushGeneration ?? ""}`)
            : undefined;
    }

    revokeUserPush(id: string): void {
        const user = this.userById(id);

        if (user !== undefined) {
            const previous = user.pushGeneration;

            user.pushGeneration = randomUUID();

            try {
                this.save();
            } catch (error) {
                user.pushGeneration = previous;

                throw error;
            }
        }
    }

    setName(name: string): void {
        this.#config.owner.name = name;
        this.save();
    }

    /** Keep a new invite. At most `MAX_INVITES` live at once: beyond that, the oldest end. */
    addInvite(code: string, expiresAt: number): void {
        this.#pruneInvites();
        const live = this.#config.invites ?? [];
        const kept = live.slice(Math.max(0, live.length - MAX_INVITES + 1));

        this.#config.invites = [...kept, { codeHash: hashToken(code), expiresAt }];
        this.save();
    }

    /** A live invite by its code, or undefined when there is none or it expired. */
    invite(code: string): StoredInvite | undefined {
        this.#pruneInvites();
        const hash = hashToken(code);

        return this.#config.invites?.find((invite) => sameHash(invite.codeHash, hash));
    }

    /** Remove an invite, and say whether it was there (and live). */
    removeInvite(code: string): boolean {
        const found = this.invite(code);

        if (found === undefined) {
            return false;
        }

        this.#config.invites = this.#config.invites?.filter((invite) => invite !== found);
        this.save();

        return true;
    }

    #pruneInvites(): void {
        const now = Date.now();
        const live = (this.#config.invites ?? []).filter((invite) => invite.expiresAt >= now);

        if (live.length !== (this.#config.invites ?? []).length) {
            this.#config.invites = live;
            this.save();
        }
    }

    /**
     * Replace the owner token, signing out every device that used the old one. Owner invites not yet used go too: one
     * spent later would hand out the new token.
     */
    rotateOwnerToken(): string {
        const token = newToken();

        this.#config.ownerToken = token;
        this.#config.owner.tokenHash = hashToken(token);
        delete this.#config.invites;

        this.save();

        return token;
    }

    save(): void {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        const temp = `${this.file}.${process.pid}.tmp`;

        writeFileSync(temp, `${JSON.stringify(this.#config, null, "\t")}\n`, { mode: 0o600 });
        renameSync(temp, this.file);
        chmodSync(this.file, 0o600);
    }
}
