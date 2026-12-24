import type { DatabaseSync } from "node:sqlite";

interface KeyRow {
    result_json: string;
    expires_at: number;
}

/** Scoped, SQLite-backed result cache for idempotent operations. */
export class IdempotencyStore {
    readonly #db: DatabaseSync;
    readonly #inflight = new Map<string, Promise<unknown>>();

    constructor(db: DatabaseSync) {
        this.#db = db;
    }

    lookup<T>(scope: string, key: string): T | undefined {
        const row = this.#db
            .prepare(
                "SELECT result_json, expires_at FROM idempotency_keys WHERE scope = ? AND key = ?",
            )
            .get(scope, key) as KeyRow | undefined;

        if (!row || row.expires_at <= Date.now()) {
            return undefined;
        }

        return JSON.parse(row.result_json) as T;
    }

    async runOnce<T>(
        scope: string,
        key: string,
        ttlMs: number,
        fn: () => T | Promise<T>,
    ): Promise<T> {
        const cached = this.lookup<T>(scope, key);

        if (cached !== undefined) {
            return cached;
        }

        const flightKey = `${scope}\u0000${key}`;
        const inflight = this.#inflight.get(flightKey);

        if (inflight !== undefined) {
            return inflight as Promise<T>;
        }

        const promise = (async () => {
            const value = await fn();
            const now = Date.now();

            this.#db
                .prepare(
                    `INSERT INTO idempotency_keys (scope, key, result_json, created_at, expires_at)
                     VALUES (?, ?, ?, ?, ?)
                     ON CONFLICT(scope, key) DO UPDATE SET
                         result_json = excluded.result_json,
                         created_at = excluded.created_at,
                         expires_at = excluded.expires_at`,
                )
                .run(scope, key, JSON.stringify(value ?? null), now, now + ttlMs);

            return value;
        })();

        this.#inflight.set(flightKey, promise);

        try {
            return await promise;
        } finally {
            this.#inflight.delete(flightKey);
        }
    }

    prune(now = Date.now()): number {
        const result = this.#db
            .prepare("DELETE FROM idempotency_keys WHERE expires_at <= ?")
            .run(now) as { changes: number | bigint };

        return Number(result.changes);
    }
}
