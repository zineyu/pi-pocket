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
    CheckCircle2,
    FileText,
    Folder,
    FolderOpen,
    FolderTree,
    GitBranch,
    GitCommitHorizontal,
    Globe,
    Loader2,
    Plus,
    RefreshCw,
    RotateCcw,
    Trash2,
} from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "@pi-pocket/shared";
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
    }));

    const changesQuery = createQuery(() => ({
        queryKey: ["workspace-changes", props.sessionId, props.cwd],
        queryFn: async () =>
            unwrap<WorkspaceChanges>(
                await api.sessions[":id"].changes.$get({
                    param: { id: props.sessionId },
                }),
            ),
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
        <div class="flex h-full w-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <div class="space-y-2 border-b border-border-subtle px-3 py-2">
                <div class="flex items-center justify-between gap-2">
                    <h2 class="text-xs font-semibold text-text">工作区</h2>
                    <div class="flex items-center gap-0.5">
                        <TriggersDialog sessionId={props.sessionId} />
                        <AllArtifacts sessionId={props.sessionId} />
                        <BackgroundJobs sessionId={props.sessionId} />
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            class="active:scale-95"
                            aria-label="刷新工作区"
                            title="刷新工作区"
                            onClick={() => {
                                invalidateWorkspace();
                                void filesQuery.refetch();
                                void changesQuery.refetch();
                                void branchesQuery.refetch();
                                void worktreesQuery.refetch();
                            }}
                        >
                            <RefreshCw
                                class={`h-3.5 w-3.5 shrink-0 ${
                                    filesQuery.isFetching || changesQuery.isFetching
                                        ? "animate-spin motion-reduce:animate-none"
                                        : ""
                                }`}
                            />
                        </Button>
                    </div>
                </div>
                <button
                    type="button"
                    class="flex h-8 w-full cursor-pointer items-center gap-1.5 rounded-control border border-border-subtle bg-surface px-2.5 text-left text-xs text-text shadow-card transition hover:border-border"
                    onClick={() => setFolderPickerOpen(true)}
                    title={props.cwd}
                >
                    <FolderOpen class="h-3.5 w-3.5 shrink-0 text-muted" />
                    <span class="truncate font-mono text-[11px]">{props.cwd}</span>
                </button>
                <Show
                    when={changesQuery.data?.repo}
                    fallback={
                        <p class="text-[11px] text-muted">
                            {changesQuery.isPending ? "正在检测 Git…" : "非 Git 仓库"}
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
                <Tabs.List class="grid shrink-0 grid-cols-4 border-b border-border-subtle text-xs">
                    <Tabs.Trigger
                        value="files"
                        class="inline-flex min-w-0 cursor-pointer items-center justify-center gap-1 overflow-hidden px-1 py-2 text-[11px] font-medium text-muted transition hover:text-text data-[selected]:border-b-2 data-[selected]:border-text data-[selected]:text-text"
                    >
                        <FolderTree class="h-3 w-3 shrink-0" />
                        <span class="truncate">文件</span>
                    </Tabs.Trigger>
                    <Tabs.Trigger
                        value="changes"
                        class="inline-flex min-w-0 cursor-pointer items-center justify-center gap-1 overflow-hidden px-1 py-2 text-[11px] font-medium text-muted transition hover:text-text data-[selected]:border-b-2 data-[selected]:border-text data-[selected]:text-text"
                    >
                        <GitCommitHorizontal class="h-3 w-3 shrink-0" />
                        <span class="truncate">变更</span>
                        <Show when={changes().length > 0}>
                            <span class="shrink-0 rounded-full bg-surface-subtle px-1 font-mono text-[10px] tabular-nums">
                                {changes().length}
                            </span>
                        </Show>
                    </Tabs.Trigger>
                    <Tabs.Trigger
                        value="worktree"
                        class="inline-flex min-w-0 cursor-pointer items-center justify-center gap-1 overflow-hidden px-1 py-2 text-[11px] font-medium text-muted transition hover:text-text data-[selected]:border-b-2 data-[selected]:border-text data-[selected]:text-text"
                    >
                        <GitBranch class="h-3 w-3 shrink-0" />
                        <span class="truncate">工作树</span>
                    </Tabs.Trigger>
                    <Tabs.Trigger
                        value="browser"
                        class="inline-flex min-w-0 cursor-pointer items-center justify-center gap-1 overflow-hidden px-1 py-2 text-[11px] font-medium text-muted transition hover:text-text data-[selected]:border-b-2 data-[selected]:border-text data-[selected]:text-text"
                    >
                        <Globe class="h-3 w-3 shrink-0" />
                        <span class="truncate">浏览器</span>
                    </Tabs.Trigger>
                </Tabs.List>

                <Tabs.Content value="files" class="min-h-0 flex-1 overflow-y-auto p-2 outline-none">
                    <Show
                        when={!filesQuery.isPending}
                        fallback={
                            <div class="flex items-center gap-2 p-3 text-xs text-muted">
                                <Loader2 class="h-3.5 w-3.5 animate-spin text-accent" />
                                正在加载文件…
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
                                fallback={
                                    <div class="flex flex-col items-center justify-center gap-1.5 py-8 text-muted">
                                        <Folder class="h-5 w-5 opacity-45" />
                                        <span class="text-[11px]">空目录</span>
                                    </div>
                                }
                            >
                                {(entry) => (
                                    <button
                                        type="button"
                                        class={`flex w-full min-w-0 items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-surface-subtle ${
                                            entry.kind === "directory" ? "text-muted" : "text-text"
                                        }`}
                                        style={{
                                            "padding-left": `${Math.min(44, 8 + entry.path.split("/").length * 8)}px`,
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
                                    <div class="mt-3 min-w-0 max-w-full overflow-hidden rounded-md border border-border bg-bg p-2">
                                        <div class="mb-1.5 flex items-center justify-between gap-2">
                                            <p class="truncate font-mono text-xs text-text">
                                                {path()}
                                            </p>
                                            <div class="flex shrink-0 items-center gap-1">
                                                <a
                                                    class="rounded px-1.5 py-0.5 text-[11px] text-accent hover:underline"
                                                    href={fileUrl(props.sessionId, path(), true)}
                                                >
                                                    下载
                                                </a>
                                                <button
                                                    type="button"
                                                    class="rounded px-1 text-xs text-muted hover:text-text"
                                                    aria-label="关闭文件预览"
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
                                <Loader2 class="h-3.5 w-3.5 animate-spin text-accent" />
                                正在加载变更…
                            </div>
                        }
                    >
                        <Show
                            when={changesQuery.data?.repo}
                            fallback={<p class="p-3 text-xs text-muted">当前目录不是 Git 仓库。</p>}
                        >
                            <div class="mb-2 flex items-center justify-between px-1 text-[11px] text-muted">
                                <span>Branch {changesQuery.data?.repo?.branch ?? "detached"}</span>
                                <span>{changes().length} changed</span>
                            </div>
                            <For
                                each={changes()}
                                fallback={
                                    <div class="flex flex-col items-center justify-center gap-1.5 py-8 text-muted">
                                        <CheckCircle2 class="h-5 w-5 text-success opacity-70" />
                                        <span class="text-[11px]">无变更</span>
                                    </div>
                                }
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
                                    <div class="mt-3 min-w-0 max-w-full overflow-hidden rounded-md border border-border bg-bg p-2">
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
                        <span class="text-[11px] text-muted">受管工作树</span>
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
                            新建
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
                                <div class="flex flex-col items-center justify-center gap-1.5 py-8 text-muted">
                                    <GitBranch class="h-5 w-5 opacity-45" />
                                    <span class="text-[11px]">暂无工作树</span>
                                </div>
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
                title="还原文件变更？"
                description={`将 ${revertTarget() ?? "该文件"} 还原到 HEAD，本地未提交的修改将会丢失。`}
                confirmLabel="还原"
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
                title="移除工作树？"
                description={`将移除受管工作树：${removeTarget()?.worktreePath ?? ""}`}
                confirmLabel="移除"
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
