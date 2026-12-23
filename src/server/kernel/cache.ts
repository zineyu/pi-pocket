/** Injectable clock and bounded LRU/FIFO cache with optional TTL expiration. */

export type Clock = () => number;

export const systemClock: Clock = () => Date.now();

export interface BoundedCacheOptions {
    maxSize: number;
    /** Default TTL in milliseconds; omit for no expiration. */
    ttlMs?: number;
    /** Refresh recency on reads (`true`, default) or evict strictly in insertion order (`false`). */
    lru?: boolean;
    now?: Clock;
}

interface CacheEntry<V> {
    value: V;
    expiresAt: number | undefined;
}

export class BoundedCache<K, V> {
    readonly #entries = new Map<K, CacheEntry<V>>();
    readonly #maxSize: number;
    readonly #ttlMs: number | undefined;
    readonly #lru: boolean;
    readonly #now: Clock;

    constructor(options: BoundedCacheOptions) {
        this.#maxSize = Math.max(0, options.maxSize);
        this.#ttlMs = options.ttlMs;
        this.#lru = options.lru ?? true;
        this.#now = options.now ?? systemClock;
    }

    get size(): number {
        return this.#entries.size;
    }

    get(key: K): V | undefined {
        const entry = this.#entries.get(key);

        if (entry === undefined) {
            return undefined;
        }

        if (entry.expiresAt !== undefined && this.#now() >= entry.expiresAt) {
            this.#entries.delete(key);

            return undefined;
        }

        if (this.#lru) {
            this.#entries.delete(key);
            this.#entries.set(key, entry);
        }

        return entry.value;
    }

    set(key: K, value: V, ttlMs: number | undefined = this.#ttlMs): this {
        if (this.#maxSize === 0) {
            return this;
        }

        this.#entries.delete(key);
        this.#entries.set(key, {
            value,
            expiresAt: ttlMs !== undefined ? this.#now() + ttlMs : undefined,
        });

        while (this.#entries.size > this.#maxSize) {
            const oldest = this.#entries.keys().next().value;

            if (oldest === undefined) {
                break;
            }

            this.#entries.delete(oldest);
        }

        return this;
    }

    has(key: K): boolean {
        const entry = this.#entries.get(key);

        if (entry === undefined) {
            return false;
        }

        if (entry.expiresAt !== undefined && this.#now() >= entry.expiresAt) {
            this.#entries.delete(key);

            return false;
        }

        return true;
    }

    delete(key: K): boolean {
        return this.#entries.delete(key);
    }

    clear(): void {
        this.#entries.clear();
    }
}

/** Record a hit if fewer than `limit` occurred within `windowMs`; lazily prunes idle keys past `maxKeys`. */
export function allowInWindow(
    hits: Map<string, number[]>,
    key: string,
    limit: number,
    windowMs: number,
    now = Date.now(),
    maxKeys = 5000,
): boolean {
    const cutoff = now - windowMs;
    const recent = (hits.get(key) ?? []).filter((at) => at > cutoff);

    if (recent.length >= limit) {
        return false;
    }

    hits.set(key, [...recent, now]);

    if (hits.size > maxKeys) {
        for (const [each, times] of hits) {
            if (times.at(-1)! <= cutoff) {
                hits.delete(each);
            }
        }
    }

    return true;
}
