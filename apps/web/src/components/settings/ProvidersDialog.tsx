import { Dialog } from "@kobalte/core/dialog";
import { Tabs } from "@kobalte/core/tabs";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import {
    describeError,
    type AuthFlowState,
    type CustomProvider,
    type CustomProviderApi,
    type ProviderInfo,
    type UsageRefreshResult,
    type UsageSnapshot,
} from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { Button } from "../ui/Button";

export interface ProvidersDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
}

const INPUT_CLASS =
    "w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-text outline-none focus:border-accent";

function stateLabel(state: "ok" | "low" | "limited"): string {
    if (state === "limited") {
        return "limit reached";
    }

    return state === "low" ? "running low" : "ok";
}

function parseModelIds(value: string): string[] {
    return value
        .split(",")
        .map((model) => model.trim())
        .filter((model) => model !== "");
}

export function ProvidersDialog(props: ProvidersDialogProps) {
    const queryClient = useQueryClient();
    const [error, setError] = createSignal<string | null>(null);
    const [flowId, setFlowId] = createSignal<string | null>(null);
    const [seedFlow, setSeedFlow] = createSignal<AuthFlowState | null>(null);
    const [promptValue, setPromptValue] = createSignal("");
    const [refreshResult, setRefreshResult] = createSignal<UsageRefreshResult | null>(null);
    const [customName, setCustomName] = createSignal("");
    const [customBaseUrl, setCustomBaseUrl] = createSignal("");
    const [customApi, setCustomApi] = createSignal<CustomProviderApi>("openai-completions");
    const [customApiKey, setCustomApiKey] = createSignal("");
    const [customModels, setCustomModels] = createSignal("");
    const [editingId, setEditingId] = createSignal<string | null>(null);
    const [customClearApiKey, setCustomClearApiKey] = createSignal(false);

    const providers = createQuery(() => ({
        queryKey: ["providers"],
        queryFn: async () => unwrap<ProviderInfo[]>(await api.providers.$get()),
        enabled: props.open,
    }));
    const customProviders = createQuery(() => ({
        queryKey: ["custom-providers"],
        queryFn: async () => unwrap<CustomProvider[]>(await api["custom-providers"].$get()),
        enabled: props.open,
    }));
    const usage = createQuery(() => ({
        queryKey: ["usage"],
        queryFn: async () => unwrap<UsageSnapshot>(await api.usage.$get()),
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
            void queryClient.invalidateQueries({ queryKey: ["providers"] });
            void queryClient.invalidateQueries({ queryKey: ["usage"] });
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
            void queryClient.invalidateQueries({ queryKey: ["providers"] });
            void queryClient.invalidateQueries({ queryKey: ["usage"] });
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const resetCustomForm = () => {
        setEditingId(null);
        setCustomName("");
        setCustomBaseUrl("");
        setCustomApi("openai-completions");
        setCustomApiKey("");
        setCustomModels("");
        setCustomClearApiKey(false);
    };

    const editingProvider = () =>
        customProviders.data?.find((provider) => provider.id === editingId()) ?? null;

    const startEdit = (provider: CustomProvider) => {
        setError(null);
        setEditingId(provider.id);
        setCustomName(provider.name);
        setCustomBaseUrl(provider.baseUrl);
        setCustomApi(provider.api);
        setCustomApiKey("");
        setCustomModels(provider.models.join(", "));
        setCustomClearApiKey(false);
    };

    const saveCustom = createMutation(() => ({
        mutationFn: async () => {
            const payload: {
                name: string;
                baseUrl: string;
                api: CustomProviderApi;
                models: string[];
                apiKey?: string;
            } = {
                name: customName().trim(),
                baseUrl: customBaseUrl().trim(),
                api: customApi(),
                models: parseModelIds(customModels()),
            };

            if (customApiKey().trim() !== "") {
                payload.apiKey = customApiKey().trim();
            } else if (customClearApiKey()) {
                payload.apiKey = "";
            }

            const id = editingId();

            if (id !== null) {
                return unwrap<CustomProvider>(
                    await api["custom-providers"][":id"].$put({ param: { id }, json: payload }),
                );
            }

            return unwrap<CustomProvider>(await api["custom-providers"].$post({ json: payload }));
        },
        onSuccess() {
            setError(null);
            resetCustomForm();
            void queryClient.invalidateQueries({ queryKey: ["custom-providers"] });
            void queryClient.invalidateQueries({ queryKey: ["providers"] });
            void queryClient.invalidateQueries({ queryKey: ["usage"] });
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const deleteCustom = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<{ ok: true }>(await api["custom-providers"][":id"].$delete({ param: { id } })),
        onSuccess(_result, id) {
            setError(null);

            if (editingId() === id) {
                resetCustomForm();
            }

            void queryClient.invalidateQueries({ queryKey: ["custom-providers"] });
            void queryClient.invalidateQueries({ queryKey: ["providers"] });
            void queryClient.invalidateQueries({ queryKey: ["usage"] });
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const refreshUsage = createMutation(() => ({
        mutationFn: async () =>
            unwrap<UsageRefreshResult>(await api.usage.refresh.$post({ json: {} })),
        onSuccess(result) {
            setError(null);
            setRefreshResult(result);
            queryClient.setQueryData<UsageSnapshot>(["usage"], {
                at: result.at,
                providers: result.providers,
            });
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
            setRefreshResult(null);
            resetCustomForm();
            dismissFlow();
        }

        props.onOpenChange(open);
    };

    return (
        <Dialog open={props.open} onOpenChange={changeOpen}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-40 bg-black/45" />
                <div class="fixed inset-0 z-40 flex items-center justify-center p-4">
                    <Dialog.Content class="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-surface p-5 shadow-xl">
                        <Dialog.Title class="text-base font-semibold text-text">
                            Providers & Usage
                        </Dialog.Title>
                        <Dialog.Description class="mt-1 text-sm text-muted">
                            Sign in to model providers, add OpenAI-compatible custom providers, and
                            inspect subscription usage.
                        </Dialog.Description>

                        <Tabs defaultValue="providers" class="mt-4">
                            <Tabs.List class="flex gap-2 border-b border-border">
                                <Tabs.Trigger
                                    value="providers"
                                    class="border-b-2 border-transparent px-3 py-2 text-sm text-muted data-[selected]:border-accent data-[selected]:font-medium data-[selected]:text-text"
                                >
                                    Providers
                                </Tabs.Trigger>
                                <Tabs.Trigger
                                    value="usage"
                                    class="border-b-2 border-transparent px-3 py-2 text-sm text-muted data-[selected]:border-accent data-[selected]:font-medium data-[selected]:text-text"
                                >
                                    Usage
                                </Tabs.Trigger>
                            </Tabs.List>
                            <Tabs.Content value="providers" class="mt-4 space-y-5">
                                <section>
                                    <h3 class="text-sm font-medium text-text">Model providers</h3>
                                    <Show
                                        when={
                                            providers.isLoading ? undefined : (providers.data ?? [])
                                        }
                                        fallback={
                                            <p class="mt-2 text-xs text-muted">
                                                Loading providers…
                                            </p>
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
                                                                        models ·{" "}
                                                                        {provider.configured
                                                                            ? `configured${provider.source ? ` (${provider.source})` : ""}`
                                                                            : "not configured"}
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
                                                                            API key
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
                                                                            Sign in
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
                                                                            Log out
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
                                                    Sign in to {flow().providerId}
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
                                                                        Send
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
                                                            Dismiss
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
                                                        Cancel
                                                    </Button>
                                                </Show>
                                            </div>
                                        </section>
                                    )}
                                </Show>

                                <section class="border-t border-border pt-4">
                                    <h3 class="text-sm font-medium text-text">Custom providers</h3>
                                    <Show
                                        when={customProviders.data?.length}
                                        fallback={
                                            <p class="mt-2 text-xs text-muted">
                                                No custom providers yet.
                                            </p>
                                        }
                                    >
                                        <ul class="mt-2 space-y-1">
                                            <For each={customProviders.data}>
                                                {(provider) => (
                                                    <li class="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                                                        <div class="min-w-0">
                                                            <p class="truncate text-sm text-text">
                                                                {provider.name}
                                                            </p>
                                                            <p class="truncate text-xs text-muted">
                                                                {provider.id} · {provider.api} ·{" "}
                                                                {provider.baseUrl} ·{" "}
                                                                {provider.models.join(", ") ||
                                                                    "no models"}
                                                            </p>
                                                        </div>
                                                        <div class="flex shrink-0 gap-1">
                                                            <Button
                                                                variant="ghost"
                                                                disabled={saveCustom.isPending}
                                                                onClick={() => startEdit(provider)}
                                                            >
                                                                Edit
                                                            </Button>
                                                            <Button
                                                                variant="ghost"
                                                                disabled={deleteCustom.isPending}
                                                                onClick={() =>
                                                                    deleteCustom.mutate(provider.id)
                                                                }
                                                            >
                                                                Remove
                                                            </Button>
                                                        </div>
                                                    </li>
                                                )}
                                            </For>
                                        </ul>
                                    </Show>
                                    <div class="mt-3 space-y-2">
                                        <Show when={editingId()}>
                                            {(id) => (
                                                <p class="text-xs text-muted">
                                                    Editing custom provider {id()}
                                                </p>
                                            )}
                                        </Show>
                                        <div class="grid gap-2 md:grid-cols-2">
                                            <input
                                                class={INPUT_CLASS}
                                                placeholder="Name"
                                                value={customName()}
                                                onInput={(event) =>
                                                    setCustomName(event.currentTarget.value)
                                                }
                                            />
                                            <input
                                                class={INPUT_CLASS}
                                                placeholder="Base URL (https://…/v1)"
                                                value={customBaseUrl()}
                                                onInput={(event) =>
                                                    setCustomBaseUrl(event.currentTarget.value)
                                                }
                                            />
                                            <select
                                                class={INPUT_CLASS}
                                                aria-label="Custom provider API"
                                                value={customApi()}
                                                onChange={(event) =>
                                                    setCustomApi(
                                                        event.currentTarget
                                                            .value as CustomProviderApi,
                                                    )
                                                }
                                            >
                                                <option value="openai-completions">
                                                    OpenAI Completions
                                                </option>
                                                <option value="openai-responses">
                                                    OpenAI Responses
                                                </option>
                                            </select>
                                            <input
                                                class={INPUT_CLASS}
                                                type="password"
                                                placeholder={
                                                    editingId() !== null &&
                                                    editingProvider()?.hasApiKey
                                                        ? "API key (blank keeps current)"
                                                        : "API key (optional)"
                                                }
                                                disabled={customClearApiKey()}
                                                value={customApiKey()}
                                                onInput={(event) =>
                                                    setCustomApiKey(event.currentTarget.value)
                                                }
                                            />
                                            <input
                                                class={INPUT_CLASS}
                                                placeholder="Models (comma separated)"
                                                value={customModels()}
                                                onInput={(event) =>
                                                    setCustomModels(event.currentTarget.value)
                                                }
                                            />
                                        </div>
                                        <p class="text-xs text-muted">
                                            Add at least one model so this provider appears in the
                                            model picker.
                                        </p>
                                        <Show
                                            when={
                                                editingId() !== null && editingProvider()?.hasApiKey
                                            }
                                        >
                                            <label class="flex items-center gap-2 text-xs text-muted">
                                                <input
                                                    type="checkbox"
                                                    class="h-4 w-4 accent-[var(--accent)]"
                                                    checked={customClearApiKey()}
                                                    onChange={(event) => {
                                                        setCustomClearApiKey(
                                                            event.currentTarget.checked,
                                                        );

                                                        if (event.currentTarget.checked) {
                                                            setCustomApiKey("");
                                                        }
                                                    }}
                                                />
                                                Remove saved API key
                                            </label>
                                        </Show>
                                        <div class="flex flex-wrap items-center gap-2">
                                            <Button
                                                disabled={
                                                    saveCustom.isPending ||
                                                    customName().trim() === "" ||
                                                    customBaseUrl().trim() === "" ||
                                                    parseModelIds(customModels()).length === 0
                                                }
                                                onClick={() => saveCustom.mutate()}
                                            >
                                                {editingId() === null
                                                    ? "Add provider"
                                                    : "Save changes"}
                                            </Button>
                                            <Show when={editingId() !== null}>
                                                <Button
                                                    variant="ghost"
                                                    disabled={saveCustom.isPending}
                                                    onClick={resetCustomForm}
                                                >
                                                    Cancel
                                                </Button>
                                            </Show>
                                        </div>
                                    </div>
                                </section>
                            </Tabs.Content>

                            <Tabs.Content value="usage" class="mt-4 space-y-4">
                                <div class="flex items-center justify-between gap-2">
                                    <h3 class="text-sm font-medium text-text">
                                        Subscription usage
                                    </h3>
                                    <Button
                                        variant="primary"
                                        disabled={refreshUsage.isPending}
                                        onClick={() => refreshUsage.mutate()}
                                    >
                                        {refreshUsage.isPending ? "Refreshing…" : "Refresh"}
                                    </Button>
                                </div>
                                <p class="text-xs text-muted">
                                    Usage is collected from pi-ai model responses and recorded
                                    rate-limit headers.
                                </p>
                                <Show when={refreshResult()}>
                                    {(result) => (
                                        <p class="text-xs text-muted">
                                            {result().refreshed.length > 0 ||
                                            result().failed.length > 0
                                                ? `Refreshed: ${result().refreshed.join(", ") || "none"} · Failed: ${result().failed.join(", ") || "none"}`
                                                : `Snapshot updated at ${new Date(result().at).toLocaleTimeString()}`}
                                        </p>
                                    )}
                                </Show>
                                <Show
                                    when={usage.data}
                                    fallback={<p class="text-xs text-muted">Loading usage…</p>}
                                >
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
                                                                    {provider.kind ===
                                                                    "subscription"
                                                                        ? "subscription"
                                                                        : "API key"}
                                                                    {provider.asOf === null
                                                                        ? ""
                                                                        : ` · updated ${new Date(provider.asOf).toLocaleString()}`}
                                                                </p>
                                                            </div>
                                                            <span class="text-xs text-muted">
                                                                {provider.status === "no-data"
                                                                    ? "No data"
                                                                    : `${provider.windows.length} windows`}
                                                            </span>
                                                        </div>
                                                        <Show
                                                            when={provider.windows.length > 0}
                                                            fallback={
                                                                <p class="mt-2 text-xs text-muted">
                                                                    No usage reported yet.
                                                                </p>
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
                                                                                        window.state ===
                                                                                        "limited"
                                                                                            ? "text-danger"
                                                                                            : "text-muted"
                                                                                    }
                                                                                >
                                                                                    {
                                                                                        window.usedPercent
                                                                                    }
                                                                                    % used ·{" "}
                                                                                    {stateLabel(
                                                                                        window.state,
                                                                                    )}
                                                                                </span>
                                                                            </div>
                                                                            <div class="mt-1 h-1.5 overflow-hidden rounded-full bg-surface-subtle">
                                                                                <div
                                                                                    class={`h-full rounded-full ${
                                                                                        window.state ===
                                                                                        "limited"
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
                                                                                    `${window.usedPercent}% used`}
                                                                                {window.resetAt
                                                                                    ? ` · resets ${new Date(window.resetAt).toLocaleString()}`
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
                            </Tabs.Content>
                        </Tabs>

                        <Show when={error()}>
                            {(message) => (
                                <p class="mt-4 rounded-md border border-border bg-surface-subtle px-3 py-2 text-sm text-danger">
                                    {message()}
                                </p>
                            )}
                        </Show>

                        <div class="mt-5 flex justify-end">
                            <Button variant="primary" onClick={() => changeOpen(false)}>
                                Done
                            </Button>
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
