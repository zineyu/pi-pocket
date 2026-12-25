import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js";

const [now, setNow] = createSignal(Date.now());
let activeConsumers = 0;
let intervalId: number | undefined;

function retainClock(): () => void {
    activeConsumers += 1;

    if (typeof window !== "undefined" && intervalId === undefined) {
        setNow(Date.now());
        intervalId = window.setInterval(() => setNow(Date.now()), 1000);
    }

    let released = false;

    return () => {
        if (released) {
            return;
        }

        released = true;
        activeConsumers = Math.max(0, activeConsumers - 1);

        if (activeConsumers === 0 && intervalId !== undefined) {
            window.clearInterval(intervalId);
            intervalId = undefined;
        }
    };
}

/** Subscribe to a shared 1s clock signal that only ticks while at least one consumer is active. */
export function useSharedClock(active: Accessor<boolean> = () => true): Accessor<number> {
    createEffect(() => {
        if (!active()) {
            return;
        }

        const release = retainClock();

        onCleanup(release);
    });

    return now;
}

export function formatElapsed(milliseconds: number): string {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
        return `${hours}时${String(minutes).padStart(2, "0")}分`;
    }

    if (minutes > 0) {
        return `${minutes}分${String(seconds).padStart(2, "0")}秒`;
    }

    return `${seconds}秒`;
}
