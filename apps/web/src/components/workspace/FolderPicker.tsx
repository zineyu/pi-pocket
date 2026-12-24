import { Dialog } from "@kobalte/core/dialog";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createSignal, For, Show } from "solid-js";
import type { FsBrowse, FsPostResult } from "@pi-pocket/shared";
import { ArrowUp, Folder, FolderPlus, Star, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

export interface FolderPickerProps {
    open: boolean;
    initialPath?: string;
    onOpenChange: (open: boolean) => void;
    onSelect: (path: string) => void;
}

export function FolderPicker(props: FolderPickerProps) {
    const queryClient = useQueryClient();
    const [currentPath, setCurrentPath] = createSignal("");
    const [showHidden, setShowHidden] = createSignal(false);
    const [newFolderName, setNewFolderName] = createSignal("");
    const [actionError, setActionError] = createSignal<string | null>(null);

    createEffect(() => {
        if (props.open) {
            setCurrentPath(props.initialPath ?? "");
            setActionError(null);
            setNewFolderName("");
        }
    });

    const browseQuery = createQuery(() => ({
        queryKey: ["fs", currentPath(), showHidden()],
        queryFn: async () =>
            unwrap<FsBrowse>(
                await api.fs.$get({
                    query: {
                        path: currentPath() || "~",
                        hidden: showHidden() ? "1" : "0",
                    },
                }),
            ),
        enabled: props.open,
    }));

    const favoriteMutation = createMutation(() => ({
        mutationFn: async (input: { path: string; starred: boolean }) =>
            unwrap<FsPostResult>(
                await api.fs.$post({
                    json: {
                        path: input.path,
                        starred: input.starred,
                    },
                }),
            ),
        onSuccess() {
            setActionError(null);
            void queryClient.invalidateQueries({ queryKey: ["fs"] });
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    const createFolderMutation = createMutation(() => ({
        mutationFn: async (path: string) =>
            unwrap<FsPostResult>(await api.fs.$post({ json: { path } })),
        onSuccess(result) {
            setActionError(null);
            setNewFolderName("");
            void queryClient.invalidateQueries({ queryKey: ["fs"] });

            if (result.path) {
                setCurrentPath(result.path);
            }
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    const isFavorite = () => {
        const path = browseQuery.data?.path;

        return (
            path !== undefined &&
            (browseQuery.data?.favorites ?? []).some((item) => item.path === path)
        );
    };

    const createFolder = () => {
        const name = newFolderName().trim();
        const parent = browseQuery.data?.path;

        if (name.length === 0 || parent === undefined) {
            return;
        }

        const separator = parent.endsWith("/") ? "" : "/";
        const path = `${parent}${separator}${name}`;

        createFolderMutation.mutate(path);
    };

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-black/45" />
                <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <Dialog.Content class="flex max-h-[85vh] w-full max-w-xl flex-col rounded-lg border border-border bg-surface shadow-xl">
                        <div class="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                            <div>
                                <Dialog.Title class="text-sm font-semibold text-text">
                                    Choose workspace folder
                                </Dialog.Title>
                                <Dialog.Description class="mt-0.5 text-xs text-muted">
                                    Browse local folders, star favorites, or create a folder.
                                </Dialog.Description>
                            </div>
                            <Dialog.CloseButton
                                class="rounded p-1 text-muted hover:bg-bg hover:text-text"
                                aria-label="Close folder picker"
                            >
                                <X class="h-4 w-4" />
                            </Dialog.CloseButton>
                        </div>

                        <div class="space-y-3 border-b border-border px-4 py-3">
                            <div class="flex items-center gap-2">
                                <Button
                                    variant="ghost"
                                    class="px-2"
                                    aria-label="Parent folder"
                                    disabled={!browseQuery.data?.parent}
                                    onClick={() => {
                                        const parent = browseQuery.data?.parent;

                                        if (parent) {
                                            setCurrentPath(parent);
                                        }
                                    }}
                                >
                                    <ArrowUp class="h-4 w-4" />
                                </Button>
                                <div class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 font-mono text-xs text-text">
                                    <span class="block truncate">
                                        {browseQuery.data?.path ?? "…"}
                                    </span>
                                </div>
                                <Button
                                    variant="secondary"
                                    class="px-2"
                                    aria-label={isFavorite() ? "Remove favorite" : "Add favorite"}
                                    disabled={!browseQuery.data || favoriteMutation.isPending}
                                    onClick={() => {
                                        const path = browseQuery.data?.path;

                                        if (path) {
                                            favoriteMutation.mutate({
                                                path,
                                                starred: !isFavorite(),
                                            });
                                        }
                                    }}
                                >
                                    <Star
                                        class={`h-4 w-4 ${isFavorite() ? "fill-current text-warning" : ""}`}
                                    />
                                </Button>
                            </div>

                            <div class="flex items-center gap-2">
                                <input
                                    type="text"
                                    value={newFolderName()}
                                    onInput={(event) => setNewFolderName(event.currentTarget.value)}
                                    placeholder="New folder name"
                                    class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-text outline-none focus:border-accent"
                                />
                                <Button
                                    variant="secondary"
                                    class="gap-1.5"
                                    disabled={
                                        newFolderName().trim().length === 0 ||
                                        createFolderMutation.isPending
                                    }
                                    onClick={createFolder}
                                >
                                    <FolderPlus class="h-4 w-4" />
                                    Create
                                </Button>
                                <label class="flex items-center gap-1.5 text-xs text-muted">
                                    <input
                                        type="checkbox"
                                        checked={showHidden()}
                                        onChange={(event) =>
                                            setShowHidden(event.currentTarget.checked)
                                        }
                                    />
                                    Hidden
                                </label>
                            </div>

                            <Show when={actionError()}>
                                <p role="alert" class="text-xs text-danger">
                                    {actionError()}
                                </p>
                            </Show>
                        </div>

                        <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
                            <Show
                                when={(browseQuery.data?.favorites.length ?? 0) > 0}
                                fallback={null}
                            >
                                <div class="mb-3">
                                    <h3 class="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
                                        Favorites
                                    </h3>
                                    <div class="flex flex-wrap gap-1.5">
                                        <For each={browseQuery.data?.favorites ?? []}>
                                            {(favorite) => (
                                                <button
                                                    type="button"
                                                    class="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-bg px-2 py-1 text-xs text-text hover:border-accent"
                                                    onClick={() => setCurrentPath(favorite.path)}
                                                >
                                                    <Star class="h-3 w-3 fill-current text-warning" />
                                                    <span class="truncate">
                                                        {favorite.label ?? favorite.path}
                                                    </span>
                                                </button>
                                            )}
                                        </For>
                                    </div>
                                </div>
                            </Show>

                            <Show
                                when={!browseQuery.isPending && !browseQuery.isError}
                                fallback={
                                    <div class="py-6 text-center text-sm text-muted">
                                        {browseQuery.isError
                                            ? `Could not open folder: ${describeError(browseQuery.error)}`
                                            : "Loading folders…"}
                                    </div>
                                }
                            >
                                <For
                                    each={browseQuery.data?.dirs ?? []}
                                    fallback={
                                        <p class="py-6 text-center text-sm text-muted">
                                            No subfolders here.
                                        </p>
                                    }
                                >
                                    {(directory) => (
                                        <div class="flex items-center gap-1">
                                            <button
                                                type="button"
                                                class="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-text hover:bg-surface-subtle"
                                                onClick={() => setCurrentPath(directory.path)}
                                            >
                                                <Folder class="h-4 w-4 shrink-0 text-accent" />
                                                <span class="truncate">{directory.name}</span>
                                            </button>
                                            <button
                                                type="button"
                                                class="rounded p-1 text-muted hover:text-text"
                                                aria-label={`Favorite ${directory.name}`}
                                                onClick={() =>
                                                    favoriteMutation.mutate({
                                                        path: directory.path,
                                                        starred: true,
                                                    })
                                                }
                                            >
                                                <Star class="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                    )}
                                </For>
                            </Show>
                        </div>

                        <div class="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
                            <Dialog.CloseButton class="inline-flex items-center justify-center rounded-md border border-border bg-surface-subtle px-3 py-1.5 text-sm font-medium text-text transition hover:opacity-90">
                                Cancel
                            </Dialog.CloseButton>
                            <Button
                                variant="primary"
                                disabled={!browseQuery.data}
                                onClick={() => {
                                    const path = browseQuery.data?.path;

                                    if (path) {
                                        props.onSelect(path);
                                        props.onOpenChange(false);
                                    }
                                }}
                            >
                                Use this folder
                            </Button>
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
