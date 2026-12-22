import { type Mock, vi } from "vitest";

/** Spy on a method, replacing its implementation when one is given. */
export function method<T extends object, K extends keyof T>(
    object: T,
    key: K,
    implementation?: (...args: never[]) => unknown,
): T[K] extends (...args: infer A) => infer R ? Mock<(...args: A) => R> : never {
    const spy = vi.spyOn(object as never, key as never) as never;

    if (implementation !== undefined) {
        (spy as Mock).mockImplementation(implementation as never);
    }

    return spy;
}

/** The parts of Node's test mock helpers these tests use, backed by Vitest. */
export const mock = {
    method,
    fn: vi.fn,
    restoreAll: () => vi.restoreAllMocks(),
    timers: {
        enable(options: { apis: string[]; now?: number }) {
            const toFake = options.apis.flatMap((api) =>
                api === "setTimeout"
                    ? ["setTimeout", "clearTimeout"]
                    : api === "setInterval"
                      ? ["setInterval", "clearInterval"]
                      : [api],
            );

            vi.useFakeTimers({
                toFake: toFake as never,
                ...(options.now === undefined ? {} : { now: options.now }),
            });
        },
        tick(ms: number) {
            vi.advanceTimersByTime(ms);
        },
        reset() {
            vi.useRealTimers();
        },
    },
};
