import { createSignal, type Accessor } from "solid-js";
import type { RunDelta } from "@pi-pocket/shared";

export interface StreamState {
    readonly text: string;
    readonly thinking: string;
    readonly toolCalls: Readonly<Record<number, string>>;
}

const EMPTY_STREAM: StreamState = { text: "", thinking: "", toolCalls: {} };

export interface StreamHub {
    state(sessionId: string): Accessor<StreamState>;
    reset(sessionId: string): void;
    append(sessionId: string, delta: RunDelta): void;
    clear(sessionId: string): void;
}

/** Per-session streaming signals, isolated so deltas touch only one session's bubble. */
export function createStreamHub(): StreamHub {
    const entries = new Map<
        string,
        { state: Accessor<StreamState>; set: (value: StreamState) => StreamState }
    >();

    const entry = (sessionId: string) => {
        const existing = entries.get(sessionId);

        if (existing) {
            return existing;
        }

        const [state, set] = createSignal<StreamState>(EMPTY_STREAM);
        const created = { state, set };

        entries.set(sessionId, created);

        return created;
    };

    return {
        state(sessionId) {
            return entry(sessionId).state;
        },
        reset(sessionId) {
            entry(sessionId).set({ text: "", thinking: "", toolCalls: {} });
        },
        append(sessionId, delta) {
            const current = entry(sessionId);
            const value = current.state();

            if (delta.type === "text") {
                current.set({ ...value, text: value.text + delta.text });
            } else if (delta.type === "thinking") {
                current.set({ ...value, thinking: value.thinking + delta.thinking });
            } else {
                current.set({
                    ...value,
                    toolCalls: {
                        ...value.toolCalls,
                        [delta.contentIndex]:
                            (value.toolCalls[delta.contentIndex] ?? "") + delta.delta,
                    },
                });
            }
        },
        clear(sessionId) {
            entry(sessionId).set(EMPTY_STREAM);
        },
    };
}
