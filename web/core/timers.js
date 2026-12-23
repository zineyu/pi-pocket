/** Shared visibility-aware wall-clock buckets (`useClock`) and non-overlapping polling (`usePoll`). */
import { useEffect, useRef, useState } from "preact/hooks";
import { onPageVisibility, pageVisible } from "./host.js";

const buckets = new Map();

function clockBucket(ms) {
    let bucket = buckets.get(ms);

    if (bucket !== undefined) {
        return bucket;
    }

    bucket = {
        listeners: new Set(),
        timer: 0,
        stopVisibility: null,
        clear() {
            if (this.timer !== 0) {
                clearTimeout(this.timer);
                this.timer = 0;
            }
        },
        emit() {
            const now = Date.now();

            for (const listener of [...this.listeners]) {
                listener(now);
            }
        },
        schedule() {
            this.clear();

            if (this.listeners.size === 0 || !pageVisible()) {
                return;
            }

            const delay = Math.max(1, ms - (Date.now() % ms));

            this.timer = setTimeout(() => {
                this.timer = 0;
                this.emit();
                this.schedule();
            }, delay);
        },
        add(listener) {
            this.listeners.add(listener);

            if (this.listeners.size === 1) {
                this.stopVisibility = onPageVisibility(() => {
                    if (pageVisible()) {
                        this.emit();
                        this.schedule();
                    } else {
                        this.clear();
                    }
                });
                this.schedule();
            }

            return () => {
                this.listeners.delete(listener);

                if (this.listeners.size === 0) {
                    this.clear();
                    this.stopVisibility?.();
                    this.stopVisibility = null;
                    buckets.delete(ms);
                }
            };
        },
    };

    buckets.set(ms, bucket);

    return bucket;
}

/** Current epoch ms updated on a shared visibility-aware timer bucket for `ms`. */
export function useClock(ms = 1000, active = true) {
    const [now, setNow] = useState(Date.now);

    useEffect(() => {
        if (!active) {
            return undefined;
        }

        setNow(Date.now());

        return clockBucket(ms).add(setNow);
    }, [ms, active]);

    return now;
}

/**
 * Non-overlapping async polling hook that pauses when the tab is hidden and wakes immediately
 * when the tab returns to sight. Passes an `AbortSignal` cancelled on unmount or dependency change.
 */
export function usePoll(
    fn,
    ms,
    { active = true, pauseHidden = true, immediate = true, deps = [] } = {},
) {
    const latest = useRef(fn);

    latest.current = fn;

    useEffect(() => {
        if (!active) {
            return undefined;
        }

        let disposed = false;
        let timer = 0;
        let running = false;
        const controller = new AbortController();

        const clear = () => {
            if (timer !== 0) {
                clearTimeout(timer);
                timer = 0;
            }
        };

        const schedule = () => {
            clear();

            if (disposed || !(ms > 0) || (pauseHidden && !pageVisible())) {
                return;
            }

            timer = setTimeout(() => {
                timer = 0;
                void run();
            }, ms);
        };

        const run = async () => {
            if (disposed || running || (pauseHidden && !pageVisible())) {
                return;
            }

            running = true;

            try {
                await latest.current(controller.signal);
            } finally {
                running = false;
                schedule();
            }
        };

        const stopVisibility = pauseHidden
            ? onPageVisibility(() => {
                  if (pageVisible()) {
                      void run();
                  } else {
                      clear();
                  }
              })
            : null;

        if (immediate) {
            void run();
        } else {
            schedule();
        }

        return () => {
            disposed = true;
            clear();
            stopVisibility?.();
            controller.abort();
        };
    }, [active, ms, pauseHidden, immediate, ...deps]);
}
