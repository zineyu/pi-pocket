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

const THEMES: ReadonlyArray<{ id: ThemeId; label: string }> = [
    { id: "pocket", label: "Pocket" },
    { id: "lantern", label: "Lantern" },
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
                    <Dialog.Overlay class="fixed inset-0 bg-black/45" />
                    <div class="fixed inset-0 flex items-center justify-center p-4">
                        <Dialog.Content class="max-h-[85vh] w-full max-w-lg overflow-y-auto rounded-lg border border-border bg-surface p-5 shadow-xl">
                            <Dialog.Title class="text-base font-semibold text-text">
                                Settings
                            </Dialog.Title>
                            <Dialog.Description class="mt-1 text-sm text-muted">
                                Theme and built-in feature toggles for this Pi Pocket instance.
                            </Dialog.Description>

                            <section class="mt-5">
                                <h3 class="text-sm font-medium text-text">Default model</h3>
                                <p class="mt-0.5 text-xs text-muted">
                                    Used when a session has no model of its own.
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

                            <section class="mt-5">
                                <h3 class="text-sm font-medium text-text">Theme</h3>
                                <div class="mt-2 flex gap-2">
                                    <For each={THEMES}>
                                        {(theme) => (
                                            <button
                                                type="button"
                                                class={`rounded-md border px-3 py-1.5 text-sm transition ${
                                                    props.settings.theme === theme.id
                                                        ? "border-accent bg-surface-subtle font-medium text-text"
                                                        : "border-border text-muted hover:text-text"
                                                }`}
                                                aria-pressed={props.settings.theme === theme.id}
                                                onClick={() => setTheme(theme.id)}
                                            >
                                                {theme.label}
                                            </button>
                                        )}
                                    </For>
                                </div>
                            </section>

                            <section class="mt-5">
                                <h3 class="text-sm font-medium text-text">Features</h3>
                                <ul class="mt-2 space-y-2">
                                    <For each={props.features}>
                                        {(feature) => (
                                            <li class="flex items-start justify-between gap-4 rounded-md border border-border p-3">
                                                <div class="min-w-0">
                                                    <p class="text-sm font-medium text-text">
                                                        {feature.title}
                                                    </p>
                                                    <p class="mt-0.5 text-xs text-muted">
                                                        {feature.description}
                                                    </p>
                                                </div>
                                                <input
                                                    type="checkbox"
                                                    class="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]"
                                                    aria-label={`Enable ${feature.title}`}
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
                                    <p class="mt-4 rounded-md border border-border bg-surface-subtle px-3 py-2 text-sm text-danger">
                                        {message()}
                                    </p>
                                )}
                            </Show>

                            <section class="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-3">
                                <div class="min-w-0">
                                    <h3 class="text-sm font-medium text-text">Providers & Usage</h3>
                                    <p class="mt-0.5 text-xs text-muted">
                                        Sign in, add custom providers, and inspect usage windows.
                                    </p>
                                </div>
                                <Button onClick={() => setProvidersOpen(true)}>Open</Button>
                            </section>

                            <div class="mt-5 flex justify-end">
                                <Button variant="primary" onClick={() => changeOpen(false)}>
                                    Done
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
