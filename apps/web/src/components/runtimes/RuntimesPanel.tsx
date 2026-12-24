import { Dialog } from "@kobalte/core/dialog";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import type { RuntimeInstall, RuntimeProgress } from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

export interface RuntimesPanelProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    progress?: () => Readonly<Record<string, RuntimeProgress>>;
}

export function RuntimesPanel(props: RuntimesPanelProps) {
    const queryClient = useQueryClient();
    const [selectedId, setSelectedId] = createSignal<string | null>(null);
    const [version, setVersion] = createSignal("1.0.0");
    const [manifestUrl, setManifestUrl] = createSignal("");
    const [manifestSha256, setManifestSha256] = createSignal("");
    const [error, setError] = createSignal<string | null>(null);

    const runtimes = createQuery(() => ({
        queryKey: ["runtimes"],
        queryFn: async () => unwrap<RuntimeInstall[]>(await api.runtimes.$get()),
        enabled: () => props.open,
    }));
    const invalidate = () => queryClient.invalidateQueries({ queryKey: ["runtimes"] });
    const install = createMutation(() => ({
        mutationFn: async () => {
            const id = selectedId();

            if (id === null) {
                throw new Error("Choose a runtime first");
            }

            return unwrap<RuntimeInstall>(
                await api.runtimes[":id"].install.$post({
                    param: { id },
                    json: {
                        version: version().trim(),
                        manifestUrl: manifestUrl().trim(),
                        manifestSha256: manifestSha256().trim(),
                    },
                }),
            );
        },
        onSuccess() {
            setError(null);
            setSelectedId(null);
            void invalidate();
        },
        onError(err) {
            setError(describeError(err));
            void invalidate();
        },
    }));
    const remove = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<RuntimeInstall>(await api.runtimes[":id"].$delete({ param: { id } })),
        onSuccess() {
            setError(null);
            void invalidate();
        },
        onError(err) {
            setError(describeError(err));
        },
    }));
    const unload = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<RuntimeInstall>(await api.runtimes[":id"].unload.$post({ param: { id } })),
        onSuccess() {
            setError(null);
            void invalidate();
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const stateLabel = (runtime: RuntimeInstall): string => {
        switch (runtime.state) {
            case "installing":
            case "updating":
                return "Installing";
            case "installed":
                return "Installed";
            case "failed":
                return "Failed";
            case "removed":
                return "Removed";
            default:
                return "Not installed";
        }
    };

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-black/45" />
                <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <Dialog.Content class="flex max-h-[86vh] w-full max-w-3xl flex-col rounded-lg border border-border bg-surface p-5 shadow-xl">
                        <div class="flex items-center justify-between gap-3">
                            <div>
                                <Dialog.Title class="text-base font-semibold text-text">
                                    Optional runtimes
                                </Dialog.Title>
                                <Dialog.Description class="mt-1 text-xs text-muted">
                                    On-demand local model runtimes install into private folders with
                                    pinned checksums.
                                </Dialog.Description>
                            </div>
                            <Button variant="ghost" onClick={() => props.onOpenChange(false)}>
                                Close
                            </Button>
                        </div>

                        <Show when={error()}>
                            {(message) => (
                                <p
                                    role="alert"
                                    class="mt-4 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
                                >
                                    {message()}
                                </p>
                            )}
                        </Show>

                        <div class="mt-4 min-h-0 flex-1 space-y-3 overflow-y-auto">
                            <For each={runtimes.data ?? []}>
                                {(runtime) => {
                                    const liveProgress = () => props.progress?.()[runtime.id];
                                    const percent = () => {
                                        const next = liveProgress();

                                        if (!next || next.total <= 0) {
                                            return 0;
                                        }

                                        return Math.min(
                                            100,
                                            Math.round((next.completed / next.total) * 100),
                                        );
                                    };
                                    const isSelected = () => selectedId() === runtime.id;

                                    return (
                                        <article class="rounded-md border border-border bg-bg p-3">
                                            <div class="flex flex-wrap items-start justify-between gap-3">
                                                <div class="min-w-0">
                                                    <h3 class="text-sm font-medium text-text">
                                                        {runtime.id}
                                                    </h3>
                                                    <p class="mt-0.5 text-xs text-muted">
                                                        {stateLabel(runtime)}
                                                        {runtime.version
                                                            ? ` · v${runtime.version}`
                                                            : ""}
                                                        {runtime.detail
                                                            ? ` · ${runtime.detail}`
                                                            : ""}
                                                    </p>
                                                </div>
                                                <div class="flex flex-wrap gap-1">
                                                    <Button
                                                        variant="primary"
                                                        class="px-2 py-1 text-xs"
                                                        aria-label={`Install ${runtime.id}`}
                                                        disabled={install.isPending}
                                                        onClick={() => {
                                                            if (isSelected()) {
                                                                setSelectedId(null);
                                                            } else {
                                                                setSelectedId(runtime.id);
                                                                setVersion(
                                                                    runtime.version ?? "1.0.0",
                                                                );
                                                                setError(null);
                                                            }
                                                        }}
                                                    >
                                                        {runtime.state === "installed"
                                                            ? "Update"
                                                            : "Install"}
                                                    </Button>
                                                    <Show when={runtime.state === "installed"}>
                                                        <Button
                                                            variant="ghost"
                                                            class="px-2 py-1 text-xs"
                                                            aria-label={`Unload ${runtime.id}`}
                                                            disabled={unload.isPending}
                                                            onClick={() =>
                                                                unload.mutate(runtime.id)
                                                            }
                                                        >
                                                            Unload
                                                        </Button>
                                                    </Show>
                                                    <Show when={runtime.state !== "not_installed"}>
                                                        <Button
                                                            variant="ghost"
                                                            class="px-2 py-1 text-xs"
                                                            aria-label={`Remove ${runtime.id}`}
                                                            disabled={remove.isPending}
                                                            onClick={() =>
                                                                remove.mutate(runtime.id)
                                                            }
                                                        >
                                                            Remove
                                                        </Button>
                                                    </Show>
                                                </div>
                                            </div>

                                            <Show when={liveProgress()}>
                                                {(next) => (
                                                    <div class="mt-3">
                                                        <div class="h-1.5 overflow-hidden rounded-full bg-border">
                                                            <div
                                                                class="h-full bg-accent"
                                                                style={{
                                                                    width: `${percent()}%`,
                                                                }}
                                                            />
                                                        </div>
                                                        <p class="mt-1 text-[11px] text-muted">
                                                            {next().phase}
                                                            {next().file
                                                                ? ` · ${next().file}`
                                                                : ""}{" "}
                                                            · {percent()}%
                                                        </p>
                                                    </div>
                                                )}
                                            </Show>

                                            <Show when={isSelected()}>
                                                <form
                                                    class="mt-3 space-y-2 border-t border-border pt-3"
                                                    onSubmit={(event) => {
                                                        event.preventDefault();
                                                        install.mutate();
                                                    }}
                                                >
                                                    <div class="grid gap-2 md:grid-cols-2">
                                                        <input
                                                            aria-label={`Version ${runtime.id}`}
                                                            class="rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-text"
                                                            placeholder="Version"
                                                            value={version()}
                                                            onInput={(event) =>
                                                                setVersion(
                                                                    event.currentTarget.value,
                                                                )
                                                            }
                                                        />
                                                        <input
                                                            aria-label={`Manifest SHA-256 ${runtime.id}`}
                                                            class="rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-text"
                                                            placeholder="Manifest SHA-256"
                                                            value={manifestSha256()}
                                                            onInput={(event) =>
                                                                setManifestSha256(
                                                                    event.currentTarget.value,
                                                                )
                                                            }
                                                        />
                                                    </div>
                                                    <input
                                                        aria-label={`Manifest URL ${runtime.id}`}
                                                        class="w-full rounded-md border border-border bg-surface px-2 py-1.5 text-sm text-text"
                                                        placeholder="https://…/manifest.json"
                                                        value={manifestUrl()}
                                                        onInput={(event) =>
                                                            setManifestUrl(
                                                                event.currentTarget.value,
                                                            )
                                                        }
                                                    />
                                                    <div class="flex justify-end gap-2">
                                                        <Button
                                                            variant="ghost"
                                                            type="button"
                                                            onClick={() => setSelectedId(null)}
                                                        >
                                                            Cancel
                                                        </Button>
                                                        <Button
                                                            variant="primary"
                                                            type="submit"
                                                            disabled={
                                                                install.isPending ||
                                                                manifestUrl().trim().length === 0 ||
                                                                manifestSha256().trim().length === 0
                                                            }
                                                        >
                                                            {runtime.state === "installed"
                                                                ? "Start update"
                                                                : "Start install"}
                                                        </Button>
                                                    </div>
                                                </form>
                                            </Show>
                                        </article>
                                    );
                                }}
                            </For>
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
