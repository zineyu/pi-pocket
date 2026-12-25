import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, For, Show } from "solid-js";
import { describeError, type UsageRefreshResult, type UsageSnapshot } from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { Button } from "../ui/Button";

function stateLabel(state: "ok" | "low" | "limited"): string {
    if (state === "limited") {
        return "已达上限";
    }

    return state === "low" ? "余量偏低" : "正常";
}

export interface ProviderUsageTabProps {
    open: boolean;
    onError: (message: string | null) => void;
}

export function ProviderUsageTab(props: ProviderUsageTabProps) {
    const queryClient = useQueryClient();
    const [refreshResult, setRefreshResult] = createSignal<UsageRefreshResult | null>(null);

    createEffect(() => {
        if (!props.open) {
            setRefreshResult(null);
        }
    });

    const usage = createQuery(() => ({
        queryKey: queryKeys.usage(),
        queryFn: async () => unwrap<UsageSnapshot>(await api.usage.$get()),
        enabled: props.open,
    }));

    const refreshUsage = createMutation(() => ({
        mutationFn: async () =>
            unwrap<UsageRefreshResult>(await api.usage.refresh.$post({ json: {} })),
        onSuccess(result) {
            props.onError(null);
            setRefreshResult(result);
            queryClient.setQueryData<UsageSnapshot>(queryKeys.usage(), {
                at: result.at,
                providers: result.providers,
            });
        },
        onError(err) {
            props.onError(describeError(err));
        },
    }));

    return (
        <div class="space-y-4">
            <div class="flex items-center justify-between gap-2">
                <h3 class="text-sm font-medium text-text">订阅用量</h3>
                <Button
                    variant="primary"
                    disabled={refreshUsage.isPending}
                    onClick={() => refreshUsage.mutate()}
                >
                    {refreshUsage.isPending ? "刷新中…" : "刷新"}
                </Button>
            </div>
            <p class="text-xs text-muted">用量数据来自模型响应与已记录的限流响应头。</p>
            <Show when={refreshResult()}>
                {(result) => (
                    <p class="text-xs text-muted">
                        {result().refreshed.length > 0 || result().failed.length > 0
                            ? `已刷新：${result().refreshed.join("、") || "无"} · 失败：${result().failed.join("、") || "无"}`
                            : `快照已于 ${new Date(result().at).toLocaleTimeString()} 更新`}
                    </p>
                )}
            </Show>
            <Show when={usage.data} fallback={<p class="text-xs text-muted">正在加载用量…</p>}>
                {(snapshot) => (
                    <ul class="space-y-2">
                        <For each={snapshot().providers}>
                            {(provider) => (
                                <li class="rounded-md border border-border p-3">
                                    <div class="flex flex-wrap items-center justify-between gap-2">
                                        <div>
                                            <p class="text-sm font-medium text-text">
                                                {provider.name}
                                            </p>
                                            <p class="text-xs text-muted">
                                                {provider.kind === "subscription"
                                                    ? "订阅"
                                                    : "API Key"}
                                                {provider.asOf === null
                                                    ? ""
                                                    : ` · 更新于 ${new Date(provider.asOf).toLocaleString()}`}
                                            </p>
                                        </div>
                                        <span class="text-xs text-muted">
                                            {provider.status === "no-data"
                                                ? "暂无数据"
                                                : `${provider.windows.length} 个窗口`}
                                        </span>
                                    </div>
                                    <Show
                                        when={provider.windows.length > 0}
                                        fallback={
                                            <p class="mt-2 text-xs text-muted">暂无用量记录。</p>
                                        }
                                    >
                                        <ul class="mt-2 space-y-2">
                                            <For each={provider.windows}>
                                                {(window) => (
                                                    <li>
                                                        <div class="flex items-center justify-between gap-2 text-xs">
                                                            <span class="text-text">
                                                                {window.label}
                                                                {window.tag
                                                                    ? ` (${window.tag})`
                                                                    : ""}
                                                            </span>
                                                            <span
                                                                class={
                                                                    window.state === "limited"
                                                                        ? "text-danger"
                                                                        : "text-muted"
                                                                }
                                                            >
                                                                {window.usedPercent}% ·{" "}
                                                                {stateLabel(window.state)}
                                                            </span>
                                                        </div>
                                                        <div class="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-subtle">
                                                            <div
                                                                class={`h-full rounded-full ${
                                                                    window.state === "limited"
                                                                        ? "bg-danger"
                                                                        : "bg-accent"
                                                                }`}
                                                                style={{
                                                                    width: `${window.usedPercent}%`,
                                                                }}
                                                            />
                                                        </div>
                                                        <p class="mt-1 text-[11px] text-muted">
                                                            {window.detail ??
                                                                `已用 ${window.usedPercent}%`}
                                                            {window.resetAt
                                                                ? ` · 重置时间 ${new Date(window.resetAt).toLocaleString()}`
                                                                : ""}
                                                        </p>
                                                    </li>
                                                )}
                                            </For>
                                        </ul>
                                    </Show>
                                </li>
                            )}
                        </For>
                    </ul>
                )}
            </Show>
        </div>
    );
}
