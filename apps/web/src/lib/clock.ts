import { createSignal, type Accessor } from "solid-js";

const [now, setNow] = createSignal(Date.now());

if (typeof window !== "undefined") {
    setInterval(() => setNow(Date.now()), 1000);
}

/** Single shared 1s clock signal for board and team elapsed labels. */
export const sharedClock: Accessor<number> = now;

export function formatElapsed(milliseconds: number): string {
    const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    if (hours > 0) {
        return `${hours}h ${String(minutes).padStart(2, "0")}m`;
    }

    if (minutes > 0) {
        return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
    }

    return `${seconds}s`;
}
