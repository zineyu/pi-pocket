// The components that extensions add to a surface (`pocket.surfaceComponent`, `src/server/surfaces/components.ts`).
// `extension-ui.js` fills this in and `surfaces.js` asks it; neither imports the other. Pure JS, so Node tests it.
import { createAtom } from "../lib/atom.js";

let find = () => undefined;
const revision = createAtom(0);

/** `lookup(type)` gives the renderer of a type that a live browser module registered, or undefined. */
export function setSurfaceComponents(lookup) {
    find = lookup;
}

export const surfaceComponentOf = (type) => find(String(type));

/** A module added or took away a component: the cards that show one draw again. */
export function surfaceComponentsChanged() {
    revision.set((count) => count + 1);
}

export function onSurfaceComponents(listener) {
    return revision.subscribe(() => listener());
}
