import { Dialog } from "@kobalte/core/dialog";
import { createQuery } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Artifact, ArtifactVersion } from "@pi-pocket/shared";
import { Download, FileText, Loader2, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { Button } from "../ui/Button";

export interface ArtifactViewerProps {
    artifactId: string;
    class?: string;
}

export function ArtifactViewer(props: ArtifactViewerProps) {
    const [version, setVersion] = createSignal<number | null>(null);
    const artifactQuery = createQuery(() => ({
        queryKey: ["artifact", props.artifactId],
        queryFn: async () =>
            unwrap<Artifact>(await api.artifacts[":id"].$get({ param: { id: props.artifactId } })),
    }));
    const versionsQuery = createQuery(() => ({
        queryKey: ["artifact-versions", props.artifactId],
        queryFn: async () =>
            unwrap<ArtifactVersion[]>(
                await api.artifacts[":id"].versions.$get({
                    param: { id: props.artifactId },
                }),
            ),
    }));

    createEffect(() => {
        const artifact = artifactQuery.data;

        if (artifact !== undefined && version() === null) {
            setVersion(artifact.currentVersion);
        }
    });

    const currentVersion = createMemo(() => version() ?? artifactQuery.data?.currentVersion ?? 1);
    const artifact = () => artifactQuery.data;
    const versions = () => versionsQuery.data ?? [];
    const src = () =>
        `/api/artifacts/${encodeURIComponent(props.artifactId)}/download?version=${currentVersion()}`;

    return (
        <div class={`flex flex-col gap-2 ${props.class ?? ""}`}>
            <Show
                when={artifact()}
                fallback={
                    <div class="flex items-center gap-2 p-3 text-xs text-muted">
                        <Loader2 class="h-3.5 w-3.5 animate-spin" />
                        Loading artifact…
                    </div>
                }
            >
                {(current) => (
                    <>
                        <div class="flex flex-wrap items-center justify-between gap-2">
                            <div class="min-w-0">
                                <p class="truncate text-xs font-medium text-text">
                                    {current().name}
                                </p>
                                <p class="text-[10px] text-muted">{current().mime}</p>
                            </div>
                            <div class="flex items-center gap-1.5">
                                <select
                                    value={String(currentVersion())}
                                    aria-label="Artifact version"
                                    onChange={(event) =>
                                        setVersion(Number(event.currentTarget.value))
                                    }
                                    class="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text outline-none focus:border-accent"
                                >
                                    <For each={versions()}>
                                        {(entry) => (
                                            <option value={String(entry.version)}>
                                                v{entry.version}
                                                {entry.version === current().currentVersion
                                                    ? " (latest)"
                                                    : ""}
                                            </option>
                                        )}
                                    </For>
                                </select>
                                <a
                                    href={src()}
                                    target="_blank"
                                    rel="noreferrer"
                                    class="inline-flex items-center gap-1 rounded-md border border-border bg-surface-subtle px-2 py-1 text-xs text-text hover:border-accent"
                                >
                                    <Download class="h-3.5 w-3.5" />
                                    Open
                                </a>
                            </div>
                        </div>
                        <iframe
                            title={`Artifact ${current().name} v${currentVersion()}`}
                            src={src()}
                            sandbox=""
                            referrerpolicy="no-referrer"
                            class="h-72 w-full rounded-md border border-border bg-white"
                        />
                    </>
                )}
            </Show>
        </div>
    );
}

export interface AllArtifactsProps {
    sessionId?: string;
}

export function AllArtifacts(props: AllArtifactsProps) {
    const [open, setOpen] = createSignal(false);
    const [selectedId, setSelectedId] = createSignal<string | null>(null);

    const artifactsQuery = createQuery(() => ({
        queryKey: ["artifacts", props.sessionId ?? "all"],
        queryFn: async () => {
            const query = props.sessionId
                ? `?sessionId=${encodeURIComponent(props.sessionId)}`
                : "";

            return unwrap<Artifact[]>(await fetch(`/api/artifacts${query}`));
        },
        enabled: open(),
    }));

    const artifacts = createMemo<Artifact[]>(() => artifactsQuery.data ?? []);
    const selected = createMemo<Artifact | undefined>(() =>
        artifacts().find((artifact) => artifact.id === selectedId()),
    );

    return (
        <>
            <Button
                variant="ghost"
                class="gap-1 px-1.5 py-1 text-xs"
                aria-label="Artifacts"
                onClick={() => setOpen(true)}
            >
                <FileText class="h-3.5 w-3.5" />
                Artifacts
            </Button>
            <Dialog
                open={open()}
                onOpenChange={(next) => {
                    setOpen(next);

                    if (!next) {
                        setSelectedId(null);
                    }
                }}
            >
                <Dialog.Portal>
                    <Dialog.Overlay class="fixed inset-0 z-40 bg-black/45" />
                    <Dialog.Content class="fixed inset-x-4 bottom-4 top-16 z-50 flex flex-col rounded-lg border border-border bg-surface shadow-xl md:inset-x-auto md:right-6 md:w-[min(44rem,calc(100vw-3rem))]">
                        <div class="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                            <div>
                                <Dialog.Title class="text-sm font-semibold text-text">
                                    Artifacts
                                </Dialog.Title>
                                <Dialog.Description class="mt-0.5 text-xs text-muted">
                                    Versioned HTML and document outputs stored in this workspace.
                                </Dialog.Description>
                            </div>
                            <Dialog.CloseButton
                                class="rounded p-1 text-muted hover:bg-bg hover:text-text"
                                aria-label="Close artifacts"
                            >
                                <X class="h-4 w-4" />
                            </Dialog.CloseButton>
                        </div>

                        <div class="grid min-h-0 flex-1 grid-cols-[12rem_1fr]">
                            <div class="min-h-0 overflow-y-auto border-r border-border p-2">
                                <Show
                                    when={!artifactsQuery.isPending}
                                    fallback={
                                        <div class="flex items-center gap-2 p-2 text-xs text-muted">
                                            <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                            Loading…
                                        </div>
                                    }
                                >
                                    <For
                                        each={artifacts()}
                                        fallback={
                                            <p class="p-2 text-xs text-muted">No artifacts yet.</p>
                                        }
                                    >
                                        {(artifact) => (
                                            <button
                                                type="button"
                                                class={`mb-1 w-full rounded-md border px-2 py-1.5 text-left text-xs ${
                                                    selectedId() === artifact.id
                                                        ? "border-accent bg-bg text-text"
                                                        : "border-transparent text-muted hover:bg-bg hover:text-text"
                                                }`}
                                                onClick={() => setSelectedId(artifact.id)}
                                            >
                                                <span class="block truncate font-medium">
                                                    {artifact.name}
                                                </span>
                                                <span class="block text-[10px] text-muted">
                                                    v{artifact.currentVersion}
                                                </span>
                                            </button>
                                        )}
                                    </For>
                                </Show>
                            </div>
                            <div class="min-h-0 overflow-y-auto p-3">
                                <Show
                                    when={selected()}
                                    fallback={
                                        <p class="p-4 text-center text-xs text-muted">
                                            Select an artifact to preview its sandboxed version.
                                        </p>
                                    }
                                >
                                    {(artifact) => <ArtifactViewer artifactId={artifact().id} />}
                                </Show>
                            </div>
                        </div>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog>
        </>
    );
}
