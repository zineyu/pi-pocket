/**
 * Guarded browser storage wrapper (`localStorage` / `sessionStorage`) with typed JSON/number/boolean helpers
 * and an in-memory fallback when storage is blocked or full.
 */
function resolveFallback(fallback) {
    return typeof fallback === "function" ? fallback() : fallback;
}

export function createStorageBucket(backing, { prefix = "" } = {}) {
    const pending = new Map();
    const scoped = (key) => `${prefix}${key}`;

    const self = {
        get(key) {
            const name = scoped(key);

            if (pending.has(name)) {
                return pending.get(name);
            }

            try {
                return backing()?.getItem(name) ?? null;
            } catch {
                return null;
            }
        },
        /** `null` or `undefined` removes the key. Returns whether the write reached disk. */
        set(key, value) {
            const name = scoped(key);
            const stored = value === null || value === undefined ? null : String(value);

            pending.set(name, stored);

            try {
                const disk = backing();

                if (stored === null) {
                    disk.removeItem(name);
                } else {
                    disk.setItem(name, stored);
                }

                pending.delete(name);

                return true;
            } catch {
                return false;
            }
        },
        remove(key) {
            return self.set(key, null);
        },
        getJson(key, fallback = null, validate) {
            const raw = self.get(key);

            if (raw === null) {
                return resolveFallback(fallback);
            }

            try {
                const parsed = JSON.parse(raw);

                if (validate && !validate(parsed)) {
                    return resolveFallback(fallback);
                }

                return parsed;
            } catch {
                return resolveFallback(fallback);
            }
        },
        setJson(key, value) {
            if (value === null || value === undefined) {
                return self.set(key, null);
            }

            return self.set(key, JSON.stringify(value));
        },
        getNumber(key, fallback = null) {
            const raw = self.get(key);

            if (raw === null || raw === "") {
                return fallback;
            }

            const value = Number(raw);

            return Number.isFinite(value) ? value : fallback;
        },
        getBool(key, fallback = false) {
            const raw = self.get(key);

            if (raw === "1" || raw === "true") {
                return true;
            }

            if (raw === "0" || raw === "false") {
                return false;
            }

            return fallback;
        },
        setBool(key, value) {
            return self.set(key, value ? "1" : "0");
        },
        keys(subPrefix = "") {
            const fullPrefix = scoped(subPrefix);
            const found = new Set();

            try {
                const disk = backing();

                for (let index = 0; index < disk.length; index++) {
                    const key = disk.key(index);

                    if (key !== null && key.startsWith(fullPrefix)) {
                        found.add(key);
                    }
                }
            } catch {
                // Storage can be denied; still return any in-memory pending entries.
            }

            for (const [key, value] of pending) {
                if (!key.startsWith(fullPrefix)) {
                    continue;
                }

                if (value === null) {
                    found.delete(key);
                } else {
                    found.add(key);
                }
            }

            return [...found].map((key) => key.slice(prefix.length));
        },
        clearPrefix(subPrefix = "") {
            const fullPrefix = scoped(subPrefix);

            for (const key of [...pending.keys()]) {
                if (key.startsWith(fullPrefix)) {
                    pending.delete(key);
                }
            }

            try {
                const disk = backing();
                const matches = [];

                for (let index = 0; index < disk.length; index++) {
                    const key = disk.key(index);

                    if (key !== null && key.startsWith(fullPrefix)) {
                        matches.push(key);
                    }
                }

                for (const key of matches) {
                    disk.removeItem(key);
                }
            } catch {
                // Storage can be denied.
            }
        },
    };

    return self;
}

export const deviceStorage = createStorageBucket(() => globalThis.localStorage);
export const tabStorage = createStorageBucket(() => globalThis.sessionStorage);
