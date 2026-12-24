import type { DatabaseSync } from "node:sqlite";
import { AppError } from "@pi-pocket/shared";

export interface SlidingWindowLimiterOptions {
    now?: () => number;
}

/** SQLite-backed sliding-window admission counter with lazy pruning per scope key. */
export class SlidingWindowLimiter {
    readonly #db: DatabaseSync;
    readonly #now: () => number;

    constructor(db: DatabaseSync, options: SlidingWindowLimiterOptions = {}) {
        this.#db = db;
        this.#now = options.now ?? Date.now;
    }

    allow(key: string, limit: number, windowMs: number): boolean {
        if (key.length === 0) {
            throw new AppError("invalid", "Rate-limit scope key is required");
        }

        if (!Number.isInteger(limit)) {
            throw new AppError("invalid", "Rate limit must be a whole number");
        }

        if (!Number.isFinite(windowMs) || windowMs <= 0) {
            throw new AppError("invalid", "Rate-limit window must be positive");
        }

        if (limit <= 0) {
            return false;
        }

        const now = this.#now();
        const cutoff = now - windowMs;

        this.#db.exec("BEGIN IMMEDIATE;");

        try {
            this.#db
                .prepare("DELETE FROM rate_limit_hits WHERE scope_key = ? AND hit_at <= ?")
                .run(key, cutoff);

            const row = this.#db
                .prepare(
                    "SELECT COUNT(*) AS count FROM rate_limit_hits WHERE scope_key = ? AND hit_at > ?",
                )
                .get(key, cutoff) as { count: number };

            if (row.count >= limit) {
                this.#db.exec("COMMIT;");

                return false;
            }

            this.#db
                .prepare("INSERT INTO rate_limit_hits (scope_key, hit_at) VALUES (?, ?)")
                .run(key, now);
            this.#db.exec("COMMIT;");

            return true;
        } catch (error) {
            this.#db.exec("ROLLBACK;");

            throw error;
        }
    }
}
