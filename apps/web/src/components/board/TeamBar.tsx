import { createQuery } from "@tanstack/solid-query";
import { createMemo, For, Show } from "solid-js";
import type { SubagentInfo } from "@pi-pocket/shared";
import { Loader2, Users } from "lucide-solid";
import { api, unwrap } from "../../lib/api";

export interface TeamBarProps {
    sessionId: string;
}

export function TeamBar(props: TeamBarProps) {
    const subagentsQuery = createQuery(() => ({
        queryKey: ["subagents"],
        queryFn: async () => unwrap<SubagentInfo[]>(await api.subagents.$get()),
        refetchInterval: 2000,
    }));

    const children = createMemo<SubagentInfo[]>(() =>
        (subagentsQuery.data ?? []).filter((child) => child.parentSessionId === props.sessionId),
    );

    return (
        <Show when={children().length > 0}>
            <div
                class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted"
                aria-label="Team progress"
            >
                <Users class="h-3 w-3 shrink-0" aria-hidden="true" />
                <For each={children()}>
                    {(child) => (
                        <span class="inline-flex max-w-[14rem] items-center gap-1 rounded-full border border-border bg-bg px-2 py-0.5">
                            <Show
                                when={child.running}
                                fallback={<span class="h-1.5 w-1.5 rounded-full bg-muted" />}
                            >
                                <Loader2 class="h-3 w-3 animate-spin text-accent" />
                            </Show>
                            <span class="truncate text-text">{child.title}</span>
                            <span class="shrink-0">{child.running ? "working" : "idle"}</span>
                        </span>
                    )}
                </For>
            </div>
        </Show>
    );
}
