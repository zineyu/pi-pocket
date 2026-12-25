import { Dialog } from "@kobalte/core/dialog";
import { Tabs } from "@kobalte/core/tabs";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { describeError, type AuthFlowState, type ProviderInfo } from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { AlertBanner } from "../ui/AlertBanner";
import { Button } from "../ui/Button";
import { CustomProvidersSection } from "./CustomProvidersSection";
import { ProviderUsageTab } from "./ProviderUsageTab";

export interface ProvidersDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

const INPUT_CLASS =
    "w-full rounded-control border border-border bg-bg px-2.5 py-1.5 text-sm text-text";

export function ProvidersDialog(props: ProvidersDialogProps) {
    const queryClient = useQueryClient();
    const [error, setError] = createSignal<string | null>(null);
    const [flowId, setFlowId] = createSignal<string | null>(null);
    const [seedFlow, setSeedFlow] = createSignal<AuthFlowState | null>(null);
    const [promptValue, setPromptValue] = createSignal("");

    const providers = createQuery(() => ({
        queryKey: queryKeys.providers(),
        queryFn: async () => unwrap<ProviderInfo[]>(await api.providers.$get()),
        enabled: props.open,
    }));

    const flowQuery = createQuery(() => {
        const id = flowId();

        return {
            queryKey: ["login-flow", id],
            queryFn: async () => {
                if (id === null) {
                    throw new Error("No login flow");
                }

                return unwrap<AuthFlowState>(
                    await api.auth.flows[":flowId"][":action"].$post({
                        param: { flowId: id, action: "poll" },
                        json: {},
                    }),
                );
            },
            enabled: props.open && id !== null,
            refetchInterval: (query: { state: { data?: AuthFlowState } }) =>
                query.state.data?.status === "pending" ? 500 : false,
        };
    });
    const activeFlow = createMemo(() => flowQuery.data ?? seedFlow());

    createEffect(() => {
        const flow = flowQuery.data;

        if (flow !== undefined && flow.status !== "pending") {
            void queryClient.invalidateQueries({ queryKey: queryKeys.providers() });
            void queryClient.invalidateQueries({ queryKey: queryKeys.usage() });
        }
    });

    const startLogin = createMutation(() => ({
        mutationFn: async (input: { providerId: string; type: "api_key" | "oauth" }) =>
            unwrap<AuthFlowState>(
                await api.providers[":id"].login.$post({
                    param: { id: input.providerId },
                    json: { type: input.type },
                }),
            ),
        onSuccess(state) {
            setError(null);
            setSeedFlow(state);
            setPromptValue("");
            setFlowId(state.flowId);
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const respondLogin = createMutation(() => ({
        mutationFn: async (input: { flowId: string; promptId: string; value: string }) =>
            unwrap<AuthFlowState>(
                await api.auth.flows[":flowId"][":action"].$post({
                    param: { flowId: input.flowId, action: "respond" },
                    json: { promptId: input.promptId, value: input.value },
                }),
            ),
        onSuccess(state) {
            setError(null);
            setPromptValue("");
            setSeedFlow(state);
            queryClient.setQueryData(["login-flow", state.flowId], state);
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const cancelLogin = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<AuthFlowState>(
                await api.auth.flows[":flowId"][":action"].$post({
                    param: { flowId: id, action: "cancel" },
                    json: {},
                }),
            ),
        onSuccess(state) {
            setSeedFlow(state);
            queryClient.setQueryData(["login-flow", state.flowId], state);
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const logout = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<{ ok: true }>(await api.providers[":id"].logout.$post({ param: { id } })),
        onSuccess() {
            setError(null);
            void queryClient.invalidateQueries({ queryKey: queryKeys.providers() });
            void queryClient.invalidateQueries({ queryKey: queryKeys.usage() });
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const respondNow = (promptId: string, value: string) => {
        const flow = activeFlow();

        if (flow === undefined || flow === null) {
            return;
        }

        respondLogin.mutate({ flowId: flow.flowId, promptId, value });
    };

    const dismissFlow = () => {
        setFlowId(null);
        setSeedFlow(null);
        setPromptValue("");
    };

    const changeOpen = (open: boolean) => {
        if (!open) {
            setError(null);
            dismissFlow();
        }

        props.onOpenChange(open);
    };

    return (
        <Dialog open={props.open} onOpenChange={changeOpen}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
                <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <Dialog.Content class="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-panel border border-border bg-surface-elevated p-5 shadow-elevated">
                        <Dialog.Title class="text-base font-semibold text-text">
                            模型供应商与用量
                        </Dialog.Title>
                        <Dialog.Description class="mt-1 text-xs text-muted">
                            登录模型供应商、添加兼容 OpenAI 的自定义供应商，并查看订阅用量。
                        </Dialog.Description>

                        <Tabs defaultValue="providers" class="mt-4">
                            <Tabs.List class="flex gap-2 border-b border-border-subtle">
                                <Tabs.Trigger
                                    value="providers"
                                    class="border-b-2 border-transparent px-3 py-2 text-sm text-muted data-[selected]:border-accent data-[selected]:font-medium data-[selected]:text-text"
                                >
                                    供应商
                                </Tabs.Trigger>
                                <Tabs.Trigger
                                    value="usage"
                                    class="border-b-2 border-transparent px-3 py-2 text-sm text-muted data-[selected]:border-accent data-[selected]:font-medium data-[selected]:text-text"
                                >
                                    用量
                                </Tabs.Trigger>
                            </Tabs.List>
                            <Tabs.Content value="providers" class="mt-4 space-y-5">
                                <section>
                                    <h3 class="text-sm font-medium text-text">模型供应商</h3>
                                    <Show
                                        when={
                                            providers.isLoading ? undefined : (providers.data ?? [])
                                        }
                                        fallback={
                                            <p class="mt-2 text-xs text-muted">正在加载供应商…</p>
                                        }
                                    >
                                        {(list) => (
                                            <ul class="mt-2 space-y-2">
                                                <For each={list()}>
                                                    {(provider) => (
                                                        <li class="rounded-md border border-border p-3">
                                                            <div class="flex flex-wrap items-start justify-between gap-2">
                                                                <div class="min-w-0">
                                                                    <p class="text-sm font-medium text-text">
                                                                        {provider.name}
                                                                    </p>
                                                                    <p class="text-xs text-muted">
                                                                        {provider.id} ·{" "}
                                                                        {provider.models.length}{" "}
                                                                        个模型 ·{" "}
                                                                        {provider.configured
                                                                            ? `已配置${provider.source ? ` (${provider.source})` : ""}`
                                                                            : "未配置"}
                                                                    </p>
                                                                </div>
                                                                <div class="flex flex-wrap gap-2">
                                                                    <Show
                                                                        when={
                                                                            provider.apiKey &&
                                                                            !provider.custom
                                                                        }
                                                                    >
                                                                        <Button
                                                                            disabled={
                                                                                startLogin.isPending
                                                                            }
                                                                            onClick={() =>
                                                                                startLogin.mutate({
                                                                                    providerId:
                                                                                        provider.id,
                                                                                    type: "api_key",
                                                                                })
                                                                            }
                                                                        >
                                                                            API Key
                                                                        </Button>
                                                                    </Show>
                                                                    <Show
                                                                        when={
                                                                            provider.oauth &&
                                                                            !provider.custom
                                                                        }
                                                                    >
                                                                        <Button
                                                                            disabled={
                                                                                startLogin.isPending
                                                                            }
                                                                            onClick={() =>
                                                                                startLogin.mutate({
                                                                                    providerId:
                                                                                        provider.id,
                                                                                    type: "oauth",
                                                                                })
                                                                            }
                                                                        >
                                                                            登录
                                                                        </Button>
                                                                    </Show>
                                                                    <Show
                                                                        when={
                                                                            provider.configured &&
                                                                            !provider.custom
                                                                        }
                                                                    >
                                                                        <Button
                                                                            variant="ghost"
                                                                            disabled={
                                                                                logout.isPending
                                                                            }
                                                                            onClick={() =>
                                                                                logout.mutate(
                                                                                    provider.id,
                                                                                )
                                                                            }
                                                                        >
                                                                            退出
                                                                        </Button>
                                                                    </Show>
                                                                </div>
                                                            </div>
                                                        </li>
                                                    )}
                                                </For>
                                            </ul>
                                        )}
                                    </Show>
                                </section>

                                <Show when={activeFlow()}>
                                    {(flow) => (
                                        <section class="rounded-md border border-border bg-bg p-3">
                                            <div class="flex items-center justify-between gap-2">
                                                <h3 class="text-sm font-medium text-text">
                                                    登录 {flow().providerId}
                                                </h3>
                                                <span class="text-xs text-muted">
                                                    {flow().status}
                                                </span>
                                            </div>
                                            <Show when={flow().notice}>
                                                {(notice) => (
                                                    <p class="mt-2 break-words text-xs text-muted">
                                                        {notice()}
                                                    </p>
                                                )}
                                            </Show>
                                            <Show when={flow().error}>
                                                {(message) => (
                                                    <p class="mt-2 text-xs text-danger">
                                                        {message()}
                                                    </p>
                                                )}
                                            </Show>
                                            <Show when={flow().prompt}>
                                                {(prompt) => (
                                                    <div class="mt-2 space-y-2">
                                                        <p class="text-sm text-text">
                                                            {prompt().message}
                                                        </p>
                                                        <Show
                                                            when={prompt().type === "select"}
                                                            fallback={
                                                                <div class="flex gap-2">
                                                                    <input
                                                                        class={INPUT_CLASS}
                                                                        type={
                                                                            prompt().type ===
                                                                            "secret"
                                                                                ? "password"
                                                                                : "text"
                                                                        }
                                                                        placeholder={
                                                                            prompt().placeholder ??
                                                                            ""
                                                                        }
                                                                        value={promptValue()}
                                                                        onInput={(event) =>
                                                                            setPromptValue(
                                                                                event.currentTarget
                                                                                    .value,
                                                                            )
                                                                        }
                                                                        onKeyDown={(event) => {
                                                                            if (
                                                                                event.key ===
                                                                                "Enter"
                                                                            ) {
                                                                                respondNow(
                                                                                    prompt().id,
                                                                                    promptValue(),
                                                                                );
                                                                            }
                                                                        }}
                                                                    />
                                                                    <Button
                                                                        variant="primary"
                                                                        disabled={
                                                                            respondLogin.isPending
                                                                        }
                                                                        onClick={() =>
                                                                            respondNow(
                                                                                prompt().id,
                                                                                promptValue(),
                                                                            )
                                                                        }
                                                                    >
                                                                        提交
                                                                    </Button>
                                                                </div>
                                                            }
                                                        >
                                                            <div class="flex flex-wrap gap-2">
                                                                <For each={prompt().options ?? []}>
                                                                    {(option) => (
                                                                        <Button
                                                                            onClick={() =>
                                                                                respondNow(
                                                                                    prompt().id,
                                                                                    option.id,
                                                                                )
                                                                            }
                                                                        >
                                                                            {option.label}
                                                                        </Button>
                                                                    )}
                                                                </For>
                                                            </div>
                                                        </Show>
                                                    </div>
                                                )}
                                            </Show>
                                            <div class="mt-3 flex gap-2">
                                                <Show
                                                    when={flow().status === "pending"}
                                                    fallback={
                                                        <Button
                                                            variant="ghost"
                                                            onClick={dismissFlow}
                                                        >
                                                            关闭
                                                        </Button>
                                                    }
                                                >
                                                    <Button
                                                        variant="ghost"
                                                        disabled={cancelLogin.isPending}
                                                        onClick={() =>
                                                            cancelLogin.mutate(flow().flowId)
                                                        }
                                                    >
                                                        取消
                                                    </Button>
                                                </Show>
                                            </div>
                                        </section>
                                    )}
                                </Show>

                                <CustomProvidersSection open={props.open} onError={setError} />
                            </Tabs.Content>

                            <Tabs.Content value="usage" class="mt-4">
                                <ProviderUsageTab open={props.open} onError={setError} />
                            </Tabs.Content>
                        </Tabs>

                        <Show when={error()}>
                            {(message) => <AlertBanner class="mt-4">{message()}</AlertBanner>}
                        </Show>

                        <div class="mt-5 flex justify-end">
                            <Button variant="primary" onClick={() => changeOpen(false)}>
                                完成
                            </Button>
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
