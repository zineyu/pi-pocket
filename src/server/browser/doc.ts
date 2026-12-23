import { defineDoc } from "@earendil-works/pi-durable";
import { REBASED } from "../kernel/durable.ts";

const rebased = REBASED;

/**
 * The page a conversation's browser last showed, and its size, to open it again after a restart. The page itself lives
 * in memory only (`browser.ts`).
 */
export const BrowserDoc = defineDoc<{
    url?: string;
    viewport?: { width: number; height: number; scale: number; mobile: boolean };
}>({
    kind: "pocket.browser",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({}),
});
