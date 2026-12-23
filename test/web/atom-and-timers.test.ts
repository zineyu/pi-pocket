import assert from "node:assert/strict";
import { describe, test } from "vitest";

const { createAtom } = (await import(new URL("../../web/lib/atom.js", import.meta.url).href)) as {
    createAtom<T>(initial: T): {
        get(): T;
        set(next: T | ((prev: T) => T)): boolean;
        notify(): void;
        subscribe(listener: (value: T) => void): () => void;
    };
};

const { onSurfaceComponents, setSurfaceComponents, surfaceComponentOf, surfaceComponentsChanged } =
    (await import(new URL("../../web/ext-host/surface-registry.js", import.meta.url).href)) as {
        setSurfaceComponents(lookup: (type: string) => unknown): void;
        surfaceComponentOf(type: string): unknown;
        surfaceComponentsChanged(): void;
        onSurfaceComponents(listener: () => void): () => void;
    };

describe("web/lib/atom", () => {
    test("supports get/set, updater fn, Object.is dedup, notify, and safe unsubscribe", () => {
        const atom = createAtom(1);
        const seen: number[] = [];

        let stopFirst: () => void = () => {};

        stopFirst = atom.subscribe((value) => {
            seen.push(value);
            stopFirst();
        });
        const stopSecond = atom.subscribe((value) => seen.push(value * 10));

        assert.equal(atom.get(), 1);
        assert.equal(atom.set(1), false);
        assert.deepEqual(seen, []);

        assert.equal(
            atom.set((prev) => prev + 1),
            true,
        );
        assert.deepEqual(seen, [2, 20]);

        atom.notify();
        assert.deepEqual(seen, [2, 20, 20]);

        stopSecond();
        atom.set(5);
        assert.deepEqual(seen, [2, 20, 20]);
        assert.equal(atom.get(), 5);
    });
});

describe("web/ext-host/surface-registry", () => {
    test("notifies subscribers on change and looks up registered components", () => {
        let count = 0;
        const stop = onSurfaceComponents(() => {
            count += 1;
        });

        setSurfaceComponents((type) => (type === "x.demo.Card" ? "card-fn" : undefined));
        surfaceComponentsChanged();

        assert.equal(surfaceComponentOf("x.demo.Card"), "card-fn");
        assert.equal(surfaceComponentOf("x.demo.Other"), undefined);
        assert.equal(count, 1);

        stop();
        surfaceComponentsChanged();
        assert.equal(count, 1);
        setSurfaceComponents(() => undefined);
    });
});
