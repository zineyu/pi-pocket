// Browser-local content stays locked until sign-in is confirmed, and is wiped on sign-out.
// Keeps the `pocket.person.` prefix so sign-out also removes legacy per-account keys.
const PREFIX = "pocket.person.";

/** What `history.js` keeps for the signed-in owner, and how many records. */
export const HISTORY = "history";
export const HISTORY_MAX = 200;

/** A blocked/full store keeps changes in memory, including deletions that would otherwise reveal an older value. */
export function createPersonStorage(storage = () => localStorage) {
    let locked = true;
    const pending = new Map();
    const scoped = (key) => (!locked ? `${PREFIX}${key}` : null);

    const removeMatching = (matches) => {
        try {
            const disk = storage();
            const keys = [];

            for (let index = 0; index < disk.length; index++) {
                const key = disk.key(index);

                if (key !== null && matches(key)) {
                    keys.push(key);
                }
            }

            for (const key of keys) {
                disk.removeItem(key);
            }
        } catch {
            // Storage can be denied. Unscoped keys are never read, even if the browser refuses to remove them.
        }
    };

    const self = {
        identify(signedIn) {
            const nextLocked = !signedIn;

            if (locked === nextLocked) {
                return;
            }

            locked = nextLocked;
            pending.clear();
        },
        get(key) {
            const name = scoped(key);

            if (name === null) {
                return null;
            }

            if (pending.has(name)) {
                return pending.get(name);
            }

            try {
                return storage().getItem(name);
            } catch {
                return null;
            }
        },
        /** null removes a value. Return whether it also reached disk. */
        set(key, value) {
            const name = scoped(key);

            if (name === null) {
                return false;
            }

            pending.set(name, value);

            try {
                if (value === null) {
                    storage().removeItem(name);
                } else {
                    storage().setItem(name, value);
                }

                pending.delete(name);

                return true;
            } catch {
                return false;
            }
        },
        /** Remove this editor's stored values, never a newer edit from another tab. Drop this page's fallback too. */
        removeIf(key, values) {
            const name = scoped(key);

            if (name === null) {
                return false;
            }

            try {
                const disk = storage();

                if (values.includes(disk.getItem(name))) {
                    disk.removeItem(name);
                }

                pending.delete(name);

                return true;
            } catch {
                pending.set(name, null);

                return false;
            }
        },
        clear() {
            locked = true;
            pending.clear();
            removeMatching((key) => key.startsWith(PREFIX));
        },
    };

    return self;
}

export const personStorage = createPersonStorage();
