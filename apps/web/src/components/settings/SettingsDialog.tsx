import { Dialog } from "@kobalte/core/dialog";
import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import {
    describeError,
    type Bootstrap,
    type FeatureDescriptor,
    type PatchSettings,
    type Settings,
    type ThemeId,
} from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { Button } from "../ui/Button";
import { ModelPicker } from "./ModelPicker";
import { ProvidersDialog } from "./ProvidersDialog";

export interface SettingsDialogProps {
    open: boolean;
    settings: Settings;
    features: FeatureDescriptor[];
    onOpenChange: (open: boolean) => void;
}

const THEMES: ReadonlyArray<{ id: ThemeId; label: string; hint: string }> = [
    { id: "pocket", label: "素雅浅色", hint: "Pocket" },
    { id: "lantern", label: "暖灯暗色", hint: "Lantern" },
];

export function SettingsDialog(props: SettingsDialogProps) {
    const queryClient = useQueryClient();
    const [error, setError] = createSignal<string | null>(null);
    const [providersOpen, setProvidersOpen] = createSignal(false);

    const patchSettings = createMutation(() => ({
        mutationFn: async (patch: PatchSettings) =>
            unwrap<Settings>(await api.settings.$patch({ json: patch })),
        onSuccess(next) {
            setError(null);
            queryClient.setQueryData<Bootstrap>(["bootstrap"], (prev) =>
                prev ? { ...prev, settings: next } : prev,
            );
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const setTheme = (theme: ThemeId) => {
        setError(null);
        patchSettings.mutate({ theme });
    };

    const toggleFeature = (id: string, enabled: boolean) => {
        setError(null);
        patchSettings.mutate({ features: { [id]: enabled } });
    };

    const changeOpen = (open: boolean) => {
        if (!open) {
            setError(null);
            setProvidersOpen(false);
        }

        props.onOpenChange(open);
    };

    return (
        <>
            <Dialog open={props.open} onOpenChange={changeOpen}>
                <Dialog.Portal>
                    <Dialog.Overlay class="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
                    <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                        <Dialog.Content class="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-panel border border-border bg-surface-elevated p-5 shadow-elevated">
                            <Dialog.Title class="text-base font-semibold tracking-tight text-text">
                                设置
                            </Dialog.Title>
                            <Dialog.Description class="mt-0.5 text-xs text-muted">
                                配置当前实例的外观主题、默认模型及内置功能开关。
                            </Dialog.Description>

                            <section class="mt-4">
                                <h3 class="text-xs font-semibold text-text">默认模型</h3>
                                <p class="mt-0.5 text-[11px] text-muted">
                                    新建会话或会话未指定模型时使用此配置。
                                </p>
                                <div class="mt-2">
                                    <ModelPicker
                                        active={props.open}
                                        value={props.settings.defaultModel}
                                        onChange={(next) =>
                                            patchSettings.mutate({ defaultModel: next })
                                        }
                                    />
                                </div>
                            </section>

                            <section class="mt-4">
                                <h3 class="text-xs font-semibold text-text">外观主题</h3>
                                <div class="mt-2 grid grid-cols-2 gap-2">
                                    <For each={THEMES}>
                                        {(theme) => (
                                            <button
                                                type="button"
                                                class={`flex cursor-pointer flex-col items-start rounded-card border px-3 py-2 text-left transition ${
                                                    props.settings.theme === theme.id
                                                        ? "border-text bg-accent-soft text-text shadow-card"
                                                        : "border-border bg-bg text-muted hover:border-text/30 hover:text-text"
                                                }`}
                                                aria-pressed={props.settings.theme === theme.id}
                                                onClick={() => setTheme(theme.id)}
                                            >
                                                <div class="flex w-full items-center justify-between gap-2">
                                                    <span class="text-xs font-medium text-text">
                                                        {theme.label}
                                                    </span>
                                                    <Show when={props.settings.theme === theme.id}>
                                                        <span class="rounded-xs bg-accent px-1.5 py-px text-[10px] font-medium text-accent-text">
                                                            当前
                                                        </span>
                                                    </Show>
                                                </div>
                                                <span class="mt-0.5 font-mono text-[10.5px] text-muted">
                                                    {theme.hint}
                                                </span>
                                            </button>
                                        )}
                                    </For>
                                </div>
                            </section>

                            <section class="mt-4">
                                <h3 class="text-xs font-semibold text-text">内置功能</h3>
                                <ul class="mt-2 divide-y divide-border-subtle overflow-hidden rounded-card border border-border-subtle bg-bg">
                                    <For each={props.features}>
                                        {(feature) => (
                                            <li class="flex items-start justify-between gap-4 px-3 py-2.5">
                                                <div class="min-w-0">
                                                    <p class="text-xs font-medium text-text">
                                                        {feature.title}
                                                    </p>
                                                    <p class="mt-0.5 text-[11px] text-muted">
                                                        {feature.description}
                                                    </p>
                                                </div>
                                                <input
                                                    type="checkbox"
                                                    class="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
                                                    aria-label={`启用 ${feature.title}`}
                                                    checked={
                                                        props.settings.features[feature.id] ??
                                                        feature.enabled
                                                    }
                                                    onChange={(e) =>
                                                        toggleFeature(
                                                            feature.id,
                                                            e.currentTarget.checked,
                                                        )
                                                    }
                                                />
                                            </li>
                                        )}
                                    </For>
                                </ul>
                            </section>

                            <Show when={error()}>
                                {(message) => (
                                    <p class="mt-3 rounded-control border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                                        {message()}
                                    </p>
                                )}
                            </Show>

                            <section class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-card border border-border-subtle bg-bg px-3 py-2.5">
                                <div class="min-w-0">
                                    <h3 class="text-xs font-semibold text-text">
                                        模型供应商与用量
                                    </h3>
                                    <p class="mt-0.5 text-[11px] text-muted">
                                        登录账户、添加自定义供应商并查看额度使用情况。
                                    </p>
                                </div>
                                <Button onClick={() => setProvidersOpen(true)}>管理</Button>
                            </section>

                            <div class="mt-4 flex justify-end">
                                <Button variant="primary" onClick={() => changeOpen(false)}>
                                    完成
                                </Button>
                            </div>
                        </Dialog.Content>
                    </div>
                </Dialog.Portal>
            </Dialog>
            <ProvidersDialog open={providersOpen()} onOpenChange={setProvidersOpen} />
        </>
    );
}
