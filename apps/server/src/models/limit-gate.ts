import type { DatabaseSync } from "node:sqlite";
import { AppError } from "@pi-pocket/shared";

export interface LimitGateOptions {
    now?: () => number;
    waitHours?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    backoffMs?: number;
}

export interface LimitRow {
    key: string;
    kind: string;
    until: number;
    tries: number;
    reason: string;
    updatedAt: number;
}

export interface CloseLimitInput {
    until?: number;
    kind?: string;
    reason: string;
    backoffMs?: number;
}

function abortError(signal: AbortSignal): unknown {
    return signal.reason ?? Object.assign(new Error("Request aborted"), { name: "AbortError" });
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) {
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(abortError(signal));
            return;
        }

        const onAbort = () => {
            clearTimeout(timer);
            reject(abortError(signal!));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);

        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal === undefined) {
        return promise;
    }

    if (signal.aborted) {
        return Promise.reject(abortError(signal));
    }

    return new Promise((resolve, reject) => {
        const onAbort = () => {
            cleanup();
            reject(abortError(signal));
        };
        const cleanup = () => signal.removeEventListener("abort", onAbort);

        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
            (value) => {
                cleanup();
                resolve(value);
            },
            (error) => {
                cleanup();
                reject(error);
            },
        );
    });
}

interface StoredRow {
    gate_key: string;
    kind: string;
    until_ms: number;
    tries: number;
    reason: string;
    updated_at: number;
}

function toLimitRow(row: StoredRow): LimitRow {
    return {
        key: row.gate_key,
        kind: row.kind,
        until: row.until_ms,
        tries: row.tries,
        reason: row.reason,
        updatedAt: row.updated_at,
    };
}

/**
 * Provider-wide limit gate persisted in SQLite. A closed gate sleeps callers until `until` (within the
 * owner's wait budget); when the gate expires exactly one caller probes and the rest wait for it.
 */
export class LimitGate {
    #db: DatabaseSync;
    #now: () => number;
    #waitHours: () => number;
    #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    #backoffMs: number;
    #waiters = new Map<string, Set<() => void>>();
    #canaries = new Map<string, Promise<unknown>>();

    constructor(db: DatabaseSync, options: LimitGateOptions = {}) {
        this.#db = db;
        this.#now = options.now ?? (() => Date.now());
        this.#waitHours = options.waitHours ?? (() => 1);
        this.#sleep = options.sleep ?? defaultSleep;
        this.#backoffMs = options.backoffMs ?? 30_000;
    }

    now(): number {
        return this.#now();
    }

    lookup(key: string): LimitRow | undefined {
        const row = this.#db
            .prepare(
                "SELECT gate_key, kind, until_ms, tries, reason, updated_at FROM provider_limits WHERE gate_key = ?",
            )
            .get(key) as StoredRow | undefined;

        return row === undefined ? undefined : toLimitRow(row);
    }

    list(): LimitRow[] {
        const rows = this.#db
            .prepare(
                "SELECT gate_key, kind, until_ms, tries, reason, updated_at FROM provider_limits ORDER BY gate_key",
            )
            .all() as unknown as StoredRow[];

        return rows.map(toLimitRow);
    }

    /** Close a gate until `until` (or for a backoff when none is known). */
    close(key: string, input: CloseLimitInput): LimitRow {
        const now = this.#now();
        const until = input.until ?? now + (input.backoffMs ?? this.#backoffMs);
        const existing = this.lookup(key);
        const tries = (existing?.tries ?? 0) + 1;
        const kind = input.kind ?? "limit";

        this.#db
            .prepare(
                `INSERT INTO provider_limits (gate_key, kind, until_ms, tries, reason, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(gate_key) DO UPDATE SET
                     kind = excluded.kind,
                     until_ms = excluded.until_ms,
                     tries = excluded.tries,
                     reason = excluded.reason,
                     updated_at = excluded.updated_at`,
            )
            .run(key, kind, Math.round(until), tries, input.reason, now);
        this.#wake(key);

        return this.lookup(key)!;
    }

    /** Open every gate belonging to one provider. */
    reset(provider: string): void {
        const prefix = `${provider}/`;

        this.#db
            .prepare("DELETE FROM provider_limits WHERE gate_key = ? OR substr(gate_key, 1, ?) = ?")
            .run(provider, prefix.length, prefix);

        for (const [key, waiters] of this.#waiters) {
            if (key === provider || key.startsWith(prefix)) {
                for (const wake of [...waiters]) {
                    wake();
                }
            }
        }
    }

    /** Open every gate and wake every waiter, e.g. after the wait-hours setting changes to zero. */
    releaseAll(): void {
        this.#db.prepare("DELETE FROM provider_limits").run();
        this.#canaries.clear();

        for (const waiters of this.#waiters.values()) {
            for (const wake of [...waiters]) {
                wake();
            }
        }
    }

    async wait<T>(
        key: string,
        operation: () => Promise<T>,
        options: { signal?: AbortSignal } = {},
    ): Promise<T> {
        const signal = options.signal;
        const startedAt = this.#now();

        for (;;) {
            if (signal?.aborted) {
                throw abortError(signal);
            }

            const row = this.lookup(key);

            if (row === undefined) {
                return operation();
            }

            const now = this.#now();

            if (row.until > now) {
                const budgetMs = Math.max(0, this.#waitHours()) * 3_600_000;

                if (budgetMs <= 0 || now + (row.until - now) > startedAt + budgetMs) {
                    throw new AppError(
                        "rate_limited",
                        `${row.reason}; retry at ${new Date(row.until).toISOString()}`,
                    );
                }

                await this.#waitFor(key, row.until - now, signal);
                continue;
            }

            const active = this.#canaries.get(key);

            if (active !== undefined) {
                await raceSignal(active, signal).catch(() => undefined);
                continue;
            }

            const probe = (async () => {
                const result = await operation();

                this.#db
                    .prepare(
                        "DELETE FROM provider_limits WHERE gate_key = ? AND tries = ? AND until_ms = ?",
                    )
                    .run(key, row.tries, row.until);

                return result;
            })();

            this.#canaries.set(key, probe);

            try {
                return await probe;
            } finally {
                if (this.#canaries.get(key) === probe) {
                    this.#canaries.delete(key);
                }

                this.#wake(key);
            }
        }
    }

    #waitFor(key: string, ms: number, signal?: AbortSignal): Promise<void> {
        return new Promise((resolve, reject) => {
            let settled = false;
            let waiters = this.#waiters.get(key);
            const local = new AbortController();

            if (waiters === undefined) {
                waiters = new Set();
                this.#waiters.set(key, waiters);
            }

            const finish = (error?: unknown) => {
                if (settled) {
                    return;
                }

                settled = true;
                waiters!.delete(wake);
                signal?.removeEventListener("abort", onAbort);
                local.abort();

                if (waiters!.size === 0) {
                    this.#waiters.delete(key);
                }

                if (error === undefined) {
                    resolve();
                } else {
                    reject(error);
                }
            };
            const wake = () => finish();
            const onAbort = () => finish(abortError(signal!));

            waiters.add(wake);
            signal?.addEventListener("abort", onAbort, { once: true });
            this.#sleep(ms, local.signal).then(
                () => finish(),
                (error) => finish(error),
            );
        });
    }

    #wake(key: string): void {
        const waiters = this.#waiters.get(key);

        if (waiters === undefined) {
            return;
        }

        for (const wake of [...waiters]) {
            wake();
        }
    }
}
