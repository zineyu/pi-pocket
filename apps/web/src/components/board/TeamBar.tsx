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
    }));

    const children = createMemo<SubagentInfo[]>(() =>
        (subagentsQuery.data ?? []).filter((child) => child.parentSessionId === props.sessionId),
    );

    return (
        <Show when={children().length > 0}>
            <div
                class="hidden flex-wrap items-center gap-1 text-[11px] text-muted md:flex"
                aria-label="团队进度"
            >
                <Users class="h-3 w-3 shrink-0" aria-hidden="true" />
                <For each={children()}>
                    {(child) => (
                        <span
                            class="inline-flex max-w-40 items-center gap-1.5 rounded-full border border-border-subtle bg-bg px-2 py-0.5"
                            title={`${child.title} · ${child.running ? "运行中" : "空闲"}`}
                        >
                            <Show
                                when={child.running}
                                fallback={
                                    <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-muted" />
                                }
                            >
                                <Loader2
                                    class="h-3 w-3 shrink-0 animate-spin text-text motion-reduce:animate-none"
                                    aria-label="运行中"
                                />
                            </Show>
                            <span class="truncate text-text">{child.title}</span>
                        </span>
                    )}
                </For>
            </div>
        </Show>
    );
}
