import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, For, Show } from "solid-js";
import { describeError, type CustomProvider, type CustomProviderApi } from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { Button } from "../ui/Button";

const INPUT_CLASS =
    "w-full rounded-control border border-border bg-bg px-2.5 py-1.5 text-sm text-text";

function parseModelIds(value: string): string[] {
    return value
        .split(",")
        .map((model) => model.trim())
        .filter((model) => model !== "");
}

export interface CustomProvidersSectionProps {
    open: boolean;
    onError: (message: string | null) => void;
}

export function CustomProvidersSection(props: CustomProvidersSectionProps) {
    const queryClient = useQueryClient();
    const [customName, setCustomName] = createSignal("");
    const [customBaseUrl, setCustomBaseUrl] = createSignal("");
    const [customApi, setCustomApi] = createSignal<CustomProviderApi>("openai-completions");
    const [customApiKey, setCustomApiKey] = createSignal("");
    const [customModels, setCustomModels] = createSignal("");
    const [editingId, setEditingId] = createSignal<string | null>(null);
    const [customClearApiKey, setCustomClearApiKey] = createSignal(false);

    const customProviders = createQuery(() => ({
        queryKey: queryKeys.customProviders(),
        queryFn: async () => unwrap<CustomProvider[]>(await api["custom-providers"].$get()),
        enabled: props.open,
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

    createEffect(() => {
        if (!props.open) {
            resetCustomForm();
        }
    });

    const editingProvider = () =>
        customProviders.data?.find((provider) => provider.id === editingId()) ?? null;

    const startEdit = (provider: CustomProvider) => {
        props.onError(null);
        setEditingId(provider.id);
        setCustomName(provider.name);
        setCustomBaseUrl(provider.baseUrl);
        setCustomApi(provider.api);
        setCustomApiKey("");
        setCustomModels(provider.models.join(", "));
        setCustomClearApiKey(false);
    };

    const invalidateAll = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.customProviders() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.providers() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.usage() });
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
            props.onError(null);
            resetCustomForm();
            invalidateAll();
        },
        onError(err) {
            props.onError(describeError(err));
        },
    }));

    const deleteCustom = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<{ ok: true }>(await api["custom-providers"][":id"].$delete({ param: { id } })),
        onSuccess(_result, id) {
            props.onError(null);

            if (editingId() === id) {
                resetCustomForm();
            }

            invalidateAll();
        },
        onError(err) {
            props.onError(describeError(err));
        },
    }));

    return (
        <section class="border-t border-border pt-4">
            <h3 class="text-sm font-medium text-text">自定义供应商</h3>
            <Show
                when={customProviders.data?.length}
                fallback={<p class="mt-2 text-xs text-muted">暂未添加自定义供应商。</p>}
            >
                <ul class="mt-2 space-y-1">
                    <For each={customProviders.data}>
                        {(provider) => (
                            <li class="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2">
                                <div class="min-w-0">
                                    <p class="truncate text-sm text-text">{provider.name}</p>
                                    <p class="truncate text-xs text-muted">
                                        {provider.id} · {provider.api} · {provider.baseUrl} ·{" "}
                                        {provider.models.join(", ") || "无模型"}
                                    </p>
                                </div>
                                <div class="flex shrink-0 gap-1">
                                    <Button
                                        variant="ghost"
                                        disabled={saveCustom.isPending}
                                        onClick={() => startEdit(provider)}
                                    >
                                        编辑
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        disabled={deleteCustom.isPending}
                                        onClick={() => deleteCustom.mutate(provider.id)}
                                    >
                                        移除
                                    </Button>
                                </div>
                            </li>
                        )}
                    </For>
                </ul>
            </Show>
            <div class="mt-3 space-y-2">
                <Show when={editingId()}>
                    {(id) => <p class="text-xs text-muted">正在编辑自定义供应商 {id()}</p>}
                </Show>
                <div class="grid gap-2 md:grid-cols-2">
                    <input
                        class={INPUT_CLASS}
                        placeholder="名称"
                        value={customName()}
                        onInput={(event) => setCustomName(event.currentTarget.value)}
                    />
                    <input
                        class={INPUT_CLASS}
                        placeholder="Base URL (https://…/v1)"
                        value={customBaseUrl()}
                        onInput={(event) => setCustomBaseUrl(event.currentTarget.value)}
                    />
                    <select
                        class={INPUT_CLASS}
                        aria-label="自定义供应商协议"
                        value={customApi()}
                        onChange={(event) =>
                            setCustomApi(event.currentTarget.value as CustomProviderApi)
                        }
                    >
                        <option value="openai-completions">OpenAI Completions</option>
                        <option value="openai-responses">OpenAI Responses</option>
                    </select>
                    <input
                        class={INPUT_CLASS}
                        type="password"
                        placeholder={
                            editingId() !== null && editingProvider()?.hasApiKey
                                ? "API Key（留空保留当前值）"
                                : "API Key（可选）"
                        }
                        disabled={customClearApiKey()}
                        value={customApiKey()}
                        onInput={(event) => setCustomApiKey(event.currentTarget.value)}
                    />
                    <input
                        class={INPUT_CLASS}
                        placeholder="模型列表（逗号分隔）"
                        value={customModels()}
                        onInput={(event) => setCustomModels(event.currentTarget.value)}
                    />
                </div>
                <p class="text-xs text-muted">至少添加一个模型，该供应商才会出现在模型选择器中。</p>
                <Show when={editingId() !== null && editingProvider()?.hasApiKey}>
                    <label class="flex items-center gap-2 text-xs text-muted">
                        <input
                            type="checkbox"
                            class="h-4 w-4 accent-[var(--accent)]"
                            checked={customClearApiKey()}
                            onChange={(event) => {
                                setCustomClearApiKey(event.currentTarget.checked);

                                if (event.currentTarget.checked) {
                                    setCustomApiKey("");
                                }
                            }}
                        />
                        清除已保存的 API Key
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
                        {editingId() === null ? "添加供应商" : "保存修改"}
                    </Button>
                    <Show when={editingId() !== null}>
                        <Button
                            variant="ghost"
                            disabled={saveCustom.isPending}
                            onClick={resetCustomForm}
                        >
                            取消
                        </Button>
                    </Show>
                </div>
            </div>
        </section>
    );
}
