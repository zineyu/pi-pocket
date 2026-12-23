/** Minimal reactive state container with `Object.is` deduplication and snapshot iteration. */
export function createAtom(initial) {
    let value = initial;
    const listeners = new Set();

    return {
        get() {
            return value;
        },
        set(next) {
            const resolved = typeof next === "function" ? next(value) : next;

            if (Object.is(resolved, value)) {
                return false;
            }

            value = resolved;

            for (const listener of [...listeners]) {
                listener(value);
            }

            return true;
        },
        /** Notify subscribers even when mutating in place or bumping an external revision. */
        notify() {
            for (const listener of [...listeners]) {
                listener(value);
            }
        },
        subscribe(listener) {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };
}
