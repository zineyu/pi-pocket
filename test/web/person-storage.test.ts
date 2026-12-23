import assert from "node:assert/strict";
import { test } from "vitest";

const { createPersonStorage } = (await import(
    new URL("../../web/core/person-storage.js", import.meta.url).href
)) as {
    createPersonStorage(storage: () => Storage): {
        identify(signedIn: string | null): void;
        get(key: string): string | null;
        set(key: string, value: string | null): boolean;
        clear(): void;
    };
};

function memory(entries: Record<string, string> = {}): Storage {
    const saved = new Map(Object.entries(entries));

    return {
        get length() {
            return saved.size;
        },
        key: (index) => [...saved.keys()][index] ?? null,
        getItem: (key) => saved.get(key) ?? null,
        setItem: (key, value) => void saved.set(key, value),
        removeItem: (key) => void saved.delete(key),
        clear: () => saved.clear(),
    };
}

const keys = (disk: Storage) => Array.from({ length: disk.length }, (_, index) => disk.key(index));

test("drafts stay locked until sign-in is confirmed and use an unbucketed prefix", () => {
    const disk = memory();
    const drafts = createPersonStorage(() => disk);

    assert.equal(drafts.set("draft.home", "nobody's"), false);
    assert.equal(drafts.get("draft.home"), null);
    drafts.identify("owner");
    drafts.set("draft.home", "the owner's draft");
    assert.deepEqual(keys(disk), ["pocket.person.draft.home"]);

    const reloaded = createPersonStorage(() => disk);

    assert.equal(reloaded.get("draft.home"), null);
    reloaded.identify("owner");
    assert.equal(reloaded.get("draft.home"), "the owner's draft");

    reloaded.identify(null);
    assert.equal(reloaded.get("draft.home"), null);
});

test("sign-out clears new and legacy drafts but not preferences", () => {
    const disk = memory({
        "pocket.prefs": "theme",
        "pocket.person.guest:draft.1": "legacy guest draft",
        "pocket.person.owner:draft.1": "legacy owner draft",
    });
    const drafts = createPersonStorage(() => disk);

    drafts.identify("owner");
    drafts.set("draft.2", "current draft");
    drafts.clear();
    assert.deepEqual(keys(disk), ["pocket.prefs"]);
});

test("storage that fails keeps the newest value in memory, a removal too", () => {
    const disk = memory();
    const drafts = createPersonStorage(() => disk);

    drafts.identify("owner");
    drafts.set("draft.home", "saved");

    disk.setItem = disk.removeItem = () => {
        throw new Error("QuotaExceededError");
    };

    assert.equal(drafts.set("draft.home", "newer"), false);
    // The same signed-in state again, as a reconnect's hello says.
    drafts.identify("owner");
    assert.equal(drafts.get("draft.home"), "newer");
    drafts.set("draft.home", null);
    assert.equal(drafts.get("draft.home"), null);

    const blocked = createPersonStorage(() => {
        throw new Error("SecurityError");
    });

    blocked.identify("owner");
    blocked.set("draft.home", "in memory");
    assert.equal(blocked.get("draft.home"), "in memory");
});
