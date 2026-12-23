import type { UsageState } from "@earendil-works/pi-durable";

type UsageNumbers = {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
};

/** What a conversation's model responses and tools cost, in dollars, from its `pi.usage`. */
export function usageCost(usage: UsageState | undefined): number {
    let cost = 0;

    for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
        for (const value of Object.values(bucket) as UsageNumbers[]) {
            cost += value.cost?.total ?? 0;
        }
    }

    return cost;
}
