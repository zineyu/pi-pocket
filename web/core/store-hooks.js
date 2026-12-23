/** Preact hooks for subscribing to a selected slice of `store` or any `createAtom` state. */
import { useEffect, useRef, useState } from "preact/hooks";
import { store } from "./store-state.js";

/** Subscribe to a derived slice of `store.state`, re-rendering only when `eq(prev, next)` is false. */
export function useStore(selector, eq = Object.is) {
    const latest = useRef({ selector, eq });

    latest.current = { selector, eq };

    const [slice, setSlice] = useState(() => selector(store.state));

    useEffect(() => {
        const sync = (state) => {
            const next = latest.current.selector(state);

            setSlice((prev) => (latest.current.eq(prev, next) ? prev : next));
        };

        sync(store.state);

        return store.subscribe(sync);
    }, []);

    return slice;
}

/** Subscribe a component to a `createAtom` instance. */
export function useAtom(atom) {
    const [value, setValue] = useState(() => atom.get());

    useEffect(() => {
        setValue(atom.get());

        return atom.subscribe(setValue);
    }, [atom]);

    return value;
}
