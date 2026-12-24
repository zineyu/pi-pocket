import { Tabs } from "@kobalte/core/tabs";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import type {
    GitChange,
    WorkspaceBranches,
    WorkspaceChanges,
    WorkspaceDiff,
    WorkspaceFiles,
    WorkspaceFilePreview,
    Worktree,
} from "@pi-pocket/shared";
import {
    FileText,
    Folder,
    FolderOpen,
    GitBranch,
    Loader2,
    Plus,
    RefreshCw,
    RotateCcw,
    Trash2,
} from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { AllArtifacts } from "../artifacts/ArtifactViewer";
import { TriggersDialog } from "../automation/TriggersDialog";
import { BrowserPanel } from "../browser/BrowserPanel";
import { BackgroundJobs } from "../execution/BackgroundJobs";
import { BranchPicker } from "./BranchPicker";
import { FolderPicker } from "./FolderPicker";

export interface WorkspacePanelProps {
    sessionId: string;
    cwd: string;
}

function fileUrl(sessionId: string, path: string, download = false): string {
    return `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}${
        download ? "&download=1" : ""
    }`;
}

export function WorkspacePanel(props: WorkspacePanelProps) {
    const queryClient = useQueryClient();
    const [tab, setTab] = createSignal("files");
    const [folderPickerOpen, setFolderPickerOpen] = createSignal(false);
    const [selectedFile, setSelectedFile] = createSignal<string | null>(null);
    const [selectedChange, setSelectedChange] = createSignal<string | null>(null);
    const [revertTarget, setRevertTarget] = createSignal<string | null>(null);
    const [removeTarget, setRemoveTarget] = createSignal<Worktree | null>(null);
    const [actionError, setActionError] = createSignal<string | null>(null);

    const filesQuery = createQuery(() => ({
        queryKey: ["workspace-files", props.sessionId, props.cwd],
        queryFn: async () =>
            unwrap<WorkspaceFiles>(
                await api.sessions[":id"].files.$get({
                    param: { id: props.sessionId },
                }),
            ),
        refetchInterval: 5000,
    }));

    const changesQuery = createQuery(() => ({
        queryKey: ["workspace-changes", props.sessionId, props.cwd],
        queryFn: async () =>
            unwrap<WorkspaceChanges>(
                await api.sessions[":id"].changes.$get({
                    param: { id: props.sessionId },
                }),
            ),
        refetchInterval: 5000,
    }));

    const branchesQuery = createQuery(() => ({
        queryKey: ["branches", props.sessionId, props.cwd],
        queryFn: async () =>
            unwrap<WorkspaceBranches>(
                await api.sessions[":id"].branches.$get({
                    param: { id: props.sessionId },
                }),
            ),
    }));

    const worktreesQuery = createQuery(() => ({
        queryKey: ["worktrees", props.sessionId],
        queryFn: async () =>
            unwrap<Worktree[]>(
                await api.sessions[":id"].worktrees.$get({
                    param: { id: props.sessionId },
                }),
            ),
    }));

    const previewQuery = createQuery(() => ({
        queryKey: ["workspace-file", props.sessionId, selectedFile()],
        queryFn: async () =>
            unwrap<WorkspaceFilePreview>(
                await fetch(
                    `/api/sessions/${encodeURIComponent(props.sessionId)}/file?path=${encodeURIComponent(selectedFile() ?? "")}`,
                ),
            ),
        enabled: selectedFile() !== null,
    }));

    const diffQuery = createQuery(() => ({
        queryKey: ["workspace-diff", props.sessionId, selectedChange()],
        queryFn: async () =>
            unwrap<WorkspaceDiff>(
                await fetch(
                    `/api/sessions/${encodeURIComponent(props.sessionId)}/changes/diff?path=${encodeURIComponent(selectedChange() ?? "")}`,
                ),
            ),
        enabled: selectedChange() !== null,
    }));

    const invalidateWorkspace = () => {
        void queryClient.invalidateQueries({ queryKey: ["workspace-files", props.sessionId] });
        void queryClient.invalidateQueries({ queryKey: ["workspace-changes", props.sessionId] });
        void queryClient.invalidateQueries({ queryKey: ["branches", props.sessionId] });
        void queryClient.invalidateQueries({ queryKey: ["worktrees", props.sessionId] });
        void queryClient.invalidateQueries({ queryKey: ["workspace-diff", props.sessionId] });
    };

    const chooseFolderMutation = createMutation(() => ({
        mutationFn: async (path: string) =>
            unwrap(
                await api.sessions[":id"].$patch({
                    param: { id: props.sessionId },
                    json: { cwd: path },
                }),
            ),
        onSuccess() {
            setActionError(null);
            setSelectedFile(null);
            setSelectedChange(null);
            void queryClient.invalidateQueries({ queryKey: ["bootstrap"] });
            invalidateWorkspace();
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    const revertMutation = createMutation(() => ({
        mutationFn: async (path: string) =>
            unwrap(
                await api.sessions[":id"].changes.revert.$post({
                    param: { id: props.sessionId },
                    json: { path },
                }),
            ),
        onSuccess() {
            setActionError(null);
            setRevertTarget(null);
            invalidateWorkspace();
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    const createWorktreeMutation = createMutation(() => ({
        mutationFn: async () =>
            unwrap<Worktree>(
                await api.sessions[":id"].worktree.$post({
                    param: { id: props.sessionId },
                    json: {},
                }),
            ),
        onSuccess() {
            setActionError(null);
            invalidateWorkspace();
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    const removeWorktreeMutation = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap(
                await api.sessions[":id"].worktree.$post({
                    param: { id: props.sessionId },
                    json: { remove: true, id },
                }),
            ),
        onSuccess() {
            setActionError(null);
            setRemoveTarget(null);
            invalidateWorkspace();
        },
        onError(error) {
            setActionError(describeError(error));
        },
    }));

    const changes = createMemo<GitChange[]>(() => changesQuery.data?.files ?? []);

    return (
        <div class="flex min-h-0 flex-1 flex-col">
            <div class="space-y-2 border-b border-border px-3 py-2">
                <div class="flex items-center justify-between gap-2">
                    <h2 class="text-xs font-semibold uppercase tracking-wide text-muted">
                        Workspace
                    </h2>
                    <div class="flex items-center gap-1">
                        <TriggersDialog sessionId={props.sessionId} />
                        <AllArtifacts sessionId={props.sessionId} />
                        <BackgroundJobs sessionId={props.sessionId} />
                        <Button
                            variant="ghost"
                            class="px-1.5 py-1"
                            aria-label="Refresh workspace"
                            onClick={() => {
                                invalidateWorkspace();
                                void filesQuery.refetch();
                                void changesQuery.refetch();
                                void branchesQuery.refetch();
                                void worktreesQuery.refetch();
                            }}
                        >
                            <RefreshCw class="h-3.5 w-3.5" />
                        </Button>
                    </div>
                </div>
                <button
                    type="button"
                    class="flex w-full items-center gap-1.5 rounded-md border border-border bg-bg px-2.5 py-1.5 text-left text-xs text-text hover:border-accent"
                    onClick={() => setFolderPickerOpen(true)}
                    title={props.cwd}
                >
                    <FolderOpen class="h-3.5 w-3.5 shrink-0 text-accent" />
                    <span class="truncate font-mono">{props.cwd}</span>
                </button>
                <Show
                    when={changesQuery.data?.repo}
                    fallback={
                        <p class="text-[11px] text-muted">
                            {changesQuery.isPending ? "Checking git…" : "Not a git repository."}
                        </p>
                    }
                >
                    <BranchPicker
                        sessionId={props.sessionId}
                        branches={branchesQuery.data}
                        loading={branchesQuery.isPending}
                    />
                </Show>
            </div>

            <Show when={actionError()}>
                <p
                    role="alert"
                    class="mx-3 mt-2 rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-xs text-danger"
                >
                    {actionError()}
                </p>
            </Show>

            <Tabs
                value={tab()}
                onChange={(value: string) => setTab(value)}
                class="flex min-h-0 flex-1 flex-col"
            >
                <Tabs.List class="grid shrink-0 grid-cols-4 border-b border-border text-xs">
                    <Tabs.Trigger
                        value="files"
                        class="px-2 py-2 font-medium text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                    >
                        Files
                    </Tabs.Trigger>
                    <Tabs.Trigger
                        value="changes"
                        class="px-2 py-2 font-medium text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                    >
                        Changes
                        <Show when={changes().length > 0}>
                            <span class="ml-1 rounded-full bg-surface-subtle px-1.5 text-[10px]">
                                {changes().length}
                            </span>
                        </Show>
                    </Tabs.Trigger>
                    <Tabs.Trigger
                        value="worktree"
                        class="px-2 py-2 font-medium text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                    >
                        Worktree
                    </Tabs.Trigger>
                    <Tabs.Trigger
                        value="browser"
                        class="px-2 py-2 font-medium text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                    >
                        Browser
                    </Tabs.Trigger>
                </Tabs.List>

                <Tabs.Content value="files" class="min-h-0 flex-1 overflow-y-auto p-2 outline-none">
                    <Show
                        when={!filesQuery.isPending}
                        fallback={
                            <div class="flex items-center gap-2 p-3 text-xs text-muted">
                                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                Loading files…
                            </div>
                        }
                    >
                        <Show
                            when={!filesQuery.isError}
                            fallback={
                                <p class="p-3 text-xs text-danger">
                                    {describeError(filesQuery.error)}
                                </p>
                            }
                        >
                            <For
                                each={filesQuery.data?.entries ?? []}
                                fallback={<p class="p-3 text-xs text-muted">No files yet.</p>}
                            >
                                {(entry) => (
                                    <button
                                        type="button"
                                        class={`flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-surface-subtle ${
                                            entry.kind === "directory" ? "text-muted" : "text-text"
                                        }`}
                                        style={{
                                            "padding-left": `${8 + entry.path.split("/").length * 8}px`,
                                        }}
                                        onClick={() => {
                                            if (entry.kind === "file") {
                                                setSelectedFile(entry.path);
                                            }
                                        }}
                                    >
                                        <Show
                                            when={entry.kind === "directory"}
                                            fallback={
                                                <FileText class="h-3.5 w-3.5 shrink-0 text-muted" />
                                            }
                                        >
                                            <Folder class="h-3.5 w-3.5 shrink-0 text-accent" />
                                        </Show>
                                        <span class="truncate">{entry.name}</span>
                                        <Show when={entry.size !== null}>
                                            <span class="ml-auto shrink-0 text-[10px] text-muted">
                                                {entry.size} B
                                            </span>
                                        </Show>
                                    </button>
                                )}
                            </For>
                            <Show when={filesQuery.data?.truncated}>
                                <p class="p-2 text-[11px] text-muted">
                                    File tree truncated for safety.
                                </p>
                            </Show>

                            <Show when={selectedFile()}>
                                {(path) => (
                                    <div class="mt-3 rounded-md border border-border bg-bg p-2">
                                        <div class="mb-1.5 flex items-center justify-between gap-2">
                                            <p class="truncate font-mono text-xs text-text">
                                                {path()}
                                            </p>
                                            <div class="flex shrink-0 items-center gap-1">
                                                <a
                                                    class="rounded px-1.5 py-0.5 text-[11px] text-accent hover:underline"
                                                    href={fileUrl(props.sessionId, path(), true)}
                                                >
                                                    Download
                                                </a>
                                                <button
                                                    type="button"
                                                    class="rounded px-1 text-xs text-muted hover:text-text"
                                                    aria-label="Close file preview"
                                                    onClick={() => setSelectedFile(null)}
                                                >
                                                    ×
                                                </button>
                                            </div>
                                        </div>
                                        <Show
                                            when={!previewQuery.isPending}
                                            fallback={
                                                <div class="flex items-center gap-2 text-xs text-muted">
                                                    <Loader2 class="h-3 w-3 animate-spin" />
                                                    Loading preview…
                                                </div>
                                            }
                                        >
                                            <Show
                                                when={previewQuery.data?.kind === "text"}
                                                fallback={
                                                    <Show
                                                        when={previewQuery.data?.kind === "image"}
                                                        fallback={
                                                            <p class="text-xs text-muted">
                                                                {previewQuery.data?.kind ===
                                                                "binary"
                                                                    ? "Binary file preview unavailable."
                                                                    : describeError(
                                                                          previewQuery.error,
                                                                      )}
                                                            </p>
                                                        }
                                                    >
                                                        <img
                                                            src={fileUrl(
                                                                props.sessionId,
                                                                path(),
                                                                true,
                                                            )}
                                                            alt={path()}
                                                            class="max-h-64 max-w-full rounded border border-border object-contain"
                                                        />
                                                    </Show>
                                                }
                                            >
                                                <pre class="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-text">
                                                    {previewQuery.data?.text}
                                                </pre>
                                                <Show when={previewQuery.data?.truncated}>
                                                    <p class="mt-1 text-[11px] text-muted">
                                                        Preview truncated.
                                                    </p>
                                                </Show>
                                            </Show>
                                        </Show>
                                    </div>
                                )}
                            </Show>
                        </Show>
                    </Show>
                </Tabs.Content>

                <Tabs.Content
                    value="changes"
                    class="min-h-0 flex-1 overflow-y-auto p-2 outline-none"
                >
                    <Show
                        when={!changesQuery.isPending}
                        fallback={
                            <div class="flex items-center gap-2 p-3 text-xs text-muted">
                                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                Loading changes…
                            </div>
                        }
                    >
                        <Show
                            when={changesQuery.data?.repo}
                            fallback={<p class="p-3 text-xs text-muted">Not a git repository.</p>}
                        >
                            <div class="mb-2 flex items-center justify-between px-1 text-[11px] text-muted">
                                <span>Branch {changesQuery.data?.repo?.branch ?? "detached"}</span>
                                <span>{changes().length} changed</span>
                            </div>
                            <For
                                each={changes()}
                                fallback={<p class="p-3 text-xs text-muted">Working tree clean.</p>}
                            >
                                {(change) => (
                                    <div class="flex items-center gap-1">
                                        <button
                                            type="button"
                                            class="flex min-w-0 flex-1 items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-surface-subtle"
                                            onClick={() => setSelectedChange(change.path)}
                                        >
                                            <span class="w-12 shrink-0 font-mono text-[10px] uppercase text-accent">
                                                {change.status}
                                            </span>
                                            <span class="truncate font-mono text-text">
                                                {change.path}
                                            </span>
                                        </button>
                                        <button
                                            type="button"
                                            class="rounded p-1 text-muted hover:text-text"
                                            aria-label={`Revert ${change.path}`}
                                            onClick={() => setRevertTarget(change.path)}
                                        >
                                            <RotateCcw class="h-3.5 w-3.5" />
                                        </button>
                                    </div>
                                )}
                            </For>

                            <Show when={selectedChange()}>
                                {(path) => (
                                    <div class="mt-3 rounded-md border border-border bg-bg p-2">
                                        <div class="mb-1.5 flex items-center justify-between gap-2">
                                            <p class="truncate font-mono text-xs text-text">
                                                {path()}
                                            </p>
                                            <button
                                                type="button"
                                                class="rounded px-1 text-xs text-muted hover:text-text"
                                                aria-label="Close diff"
                                                onClick={() => setSelectedChange(null)}
                                            >
                                                ×
                                            </button>
                                        </div>
                                        <Show
                                            when={!diffQuery.isPending}
                                            fallback={
                                                <div class="flex items-center gap-2 text-xs text-muted">
                                                    <Loader2 class="h-3 w-3 animate-spin" />
                                                    Loading diff…
                                                </div>
                                            }
                                        >
                                            <Show
                                                when={!diffQuery.isError}
                                                fallback={
                                                    <p class="text-xs text-danger">
                                                        {describeError(diffQuery.error)}
                                                    </p>
                                                }
                                            >
                                                <pre class="max-h-72 overflow-auto whitespace-pre font-mono text-[11px] text-text">
                                                    {diffQuery.data?.diff}
                                                </pre>
                                                <Show when={diffQuery.data?.truncated}>
                                                    <p class="mt-1 text-[11px] text-muted">
                                                        Diff truncated.
                                                    </p>
                                                </Show>
                                            </Show>
                                        </Show>
                                    </div>
                                )}
                            </Show>
                        </Show>
                    </Show>
                </Tabs.Content>

                <Tabs.Content
                    value="worktree"
                    class="min-h-0 flex-1 overflow-y-auto p-2 outline-none"
                >
                    <div class="mb-2 flex items-center justify-between gap-2 px-1">
                        <span class="text-[11px] text-muted">Managed worktrees</span>
                        <Button
                            variant="secondary"
                            class="gap-1 px-2 py-1 text-xs"
                            disabled={createWorktreeMutation.isPending}
                            onClick={() => createWorktreeMutation.mutate()}
                        >
                            <Show
                                when={!createWorktreeMutation.isPending}
                                fallback={<Loader2 class="h-3.5 w-3.5 animate-spin" />}
                            >
                                <Plus class="h-3.5 w-3.5" />
                            </Show>
                            New
                        </Button>
                    </div>
                    <Show
                        when={!worktreesQuery.isPending}
                        fallback={
                            <div class="flex items-center gap-2 p-3 text-xs text-muted">
                                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                Loading worktrees…
                            </div>
                        }
                    >
                        <For
                            each={worktreesQuery.data ?? []}
                            fallback={
                                <p class="p-3 text-xs text-muted">No worktrees created yet.</p>
                            }
                        >
                            {(worktree) => (
                                <div class="mb-1.5 rounded-md border border-border bg-bg px-2.5 py-2">
                                    <div class="flex items-center justify-between gap-2">
                                        <span class="flex min-w-0 items-center gap-1.5 font-mono text-xs text-text">
                                            <GitBranch class="h-3.5 w-3.5 shrink-0 text-accent" />
                                            <span class="truncate">{worktree.branch}</span>
                                        </span>
                                        <Show when={worktree.removedAt === null}>
                                            <button
                                                type="button"
                                                class="rounded p-1 text-muted hover:text-danger"
                                                aria-label={`Remove worktree ${worktree.branch}`}
                                                onClick={() => setRemoveTarget(worktree)}
                                            >
                                                <Trash2 class="h-3.5 w-3.5" />
                                            </button>
                                        </Show>
                                    </div>
                                    <p class="mt-1 truncate font-mono text-[10px] text-muted">
                                        {worktree.worktreePath}
                                    </p>
                                    <p class="mt-0.5 text-[10px] text-muted">
                                        {worktree.removedAt === null ? "active" : "removed"}
                                    </p>
                                </div>
                            )}
                        </For>
                    </Show>
                </Tabs.Content>
                <Tabs.Content value="browser" class="flex min-h-0 flex-1 flex-col outline-none">
                    <BrowserPanel sessionId={props.sessionId} />
                </Tabs.Content>
            </Tabs>

            <FolderPicker
                open={folderPickerOpen()}
                initialPath={props.cwd}
                onOpenChange={setFolderPickerOpen}
                onSelect={(path) => chooseFolderMutation.mutate(path)}
            />

            <ConfirmDialog
                open={revertTarget() !== null}
                title="Revert changed file?"
                description={`This restores ${revertTarget() ?? "the file"} to HEAD and discards local changes.`}
                confirmLabel="Revert"
                danger
                onCancel={() => setRevertTarget(null)}
                onConfirm={() => {
                    const path = revertTarget();

                    if (path !== null) {
                        revertMutation.mutate(path);
                    }
                }}
            />

            <ConfirmDialog
                open={removeTarget() !== null}
                title="Remove worktree?"
                description={`Removes the managed worktree ${removeTarget()?.worktreePath ?? ""}.`}
                confirmLabel="Remove"
                danger
                onCancel={() => setRemoveTarget(null)}
                onConfirm={() => {
                    const worktree = removeTarget();

                    if (worktree !== null) {
                        removeWorktreeMutation.mutate(worktree.id);
                    }
                }}
            />
        </div>
    );
}
