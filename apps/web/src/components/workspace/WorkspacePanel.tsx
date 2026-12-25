import { Tabs } from "@kobalte/core/tabs";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js";
import {
    describeError,
    type GitChange,
    type WorkspaceBranches,
    type WorkspaceChanges,
    type WorkspaceDiff,
    type WorkspaceFiles,
    type WorkspaceFilePreview,
} from "@pi-pocket/shared";
import {
    CheckCircle2,
    ChevronRight,
    FileText,
    Folder,
    FolderOpen,
    FolderTree,
    GitBranch,
    GitCommitHorizontal,
    Globe,
    Loader2,
    RefreshCw,
    RotateCcw,
} from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { entryDepth, getVisibleEntries, toggleExpandedDir } from "../../lib/file-tree";
import { queryKeys } from "../../lib/query-keys";
import { AllArtifacts } from "../artifacts/ArtifactViewer";
import { TriggersDialog } from "../automation/TriggersDialog";
import { BrowserPanel } from "../browser/BrowserPanel";
import { BackgroundJobs } from "../execution/BackgroundJobs";
import { AlertBanner } from "../ui/AlertBanner";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { BranchPicker } from "./BranchPicker";
import { FolderPicker } from "./FolderPicker";
import { WorktreesTab } from "./WorktreesTab";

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
    const [expandedDirs, setExpandedDirs] = createSignal<ReadonlySet<string>>(new Set());
    const [revertTarget, setRevertTarget] = createSignal<string | null>(null);
    const [actionError, setActionError] = createSignal<string | null>(null);

    createEffect(
        on(
            () => [props.sessionId, props.cwd] as const,
            () => {
                setExpandedDirs(new Set<string>());
                setSelectedFile(null);
                setSelectedChange(null);
            },
            { defer: true },
        ),
    );

    const filesQuery = createQuery(() => ({
        queryKey: queryKeys.workspaceFiles(props.sessionId, props.cwd),
        queryFn: async () =>
            unwrap<WorkspaceFiles>(
                await api.sessions[":id"].files.$get({
                    param: { id: props.sessionId },
                }),
            ),
    }));

    const changesQuery = createQuery(() => ({
        queryKey: queryKeys.workspaceChanges(props.sessionId, props.cwd),
        queryFn: async () =>
            unwrap<WorkspaceChanges>(
                await api.sessions[":id"].changes.$get({
                    param: { id: props.sessionId },
                }),
            ),
    }));

    const branchesQuery = createQuery(() => ({
        queryKey: queryKeys.branches(props.sessionId, props.cwd),
        queryFn: async () =>
            unwrap<WorkspaceBranches>(
                await api.sessions[":id"].branches.$get({
                    param: { id: props.sessionId },
                }),
            ),
    }));

    const previewQuery = createQuery(() => ({
        queryKey: queryKeys.workspaceFile(props.sessionId, selectedFile()),
        queryFn: async () =>
            unwrap<WorkspaceFilePreview>(
                await api.sessions[":id"].file.$get({
                    param: { id: props.sessionId },
                    query: { path: selectedFile() ?? "" },
                }),
            ),
        enabled: selectedFile() !== null,
    }));

    const diffQuery = createQuery(() => ({
        queryKey: queryKeys.workspaceDiff(props.sessionId, selectedChange()),
        queryFn: async () =>
            unwrap<WorkspaceDiff>(
                await api.sessions[":id"].changes.diff.$get({
                    param: { id: props.sessionId },
                    query: { path: selectedChange() ?? "" },
                }),
            ),
        enabled: selectedChange() !== null,
    }));

    const invalidateWorkspace = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.workspaceFiles(props.sessionId) });
        void queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceChanges(props.sessionId),
        });
        void queryClient.invalidateQueries({ queryKey: queryKeys.branches(props.sessionId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.worktrees(props.sessionId) });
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
            setExpandedDirs(new Set<string>());
            setSelectedFile(null);
            setSelectedChange(null);
            void queryClient.invalidateQueries({ queryKey: queryKeys.bootstrap() });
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

    const changes = createMemo<GitChange[]>(() => changesQuery.data?.files ?? []);
    const visibleEntries = createMemo(() =>
        getVisibleEntries(filesQuery.data?.entries ?? [], expandedDirs()),
    );
    const toggleDirectory = (path: string) => {
        setExpandedDirs((current) => toggleExpandedDir(current, path));
    };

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
                <AlertBanner class="mx-3 mt-2">{actionError()}</AlertBanner>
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
                                each={visibleEntries()}
                                fallback={
                                    <div class="flex flex-col items-center justify-center gap-1.5 py-8 text-muted">
                                        <Folder class="h-5 w-5 opacity-45" />
                                        <span class="text-[11px]">空目录</span>
                                    </div>
                                }
                            >
                                {(entry) => {
                                    const depth = entryDepth(entry.path);
                                    const isDirectory = entry.kind === "directory";
                                    const isExpanded = () =>
                                        isDirectory && expandedDirs().has(entry.path);
                                    const isSelected = () =>
                                        !isDirectory && selectedFile() === entry.path;

                                    return (
                                        <button
                                            type="button"
                                            class={`flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-left text-xs text-text hover:bg-surface-subtle ${
                                                isSelected() ? "bg-surface-subtle font-medium" : ""
                                            }`}
                                            style={{
                                                "padding-left": `${Math.min(72, 8 + depth * 12)}px`,
                                            }}
                                            title={entry.path}
                                            aria-expanded={isDirectory ? isExpanded() : undefined}
                                            aria-current={isSelected() ? "true" : undefined}
                                            onClick={() => {
                                                if (isDirectory) {
                                                    toggleDirectory(entry.path);
                                                } else {
                                                    setSelectedFile(entry.path);
                                                }
                                            }}
                                        >
                                            <Show
                                                when={isDirectory}
                                                fallback={
                                                    <span
                                                        class="h-3.5 w-3.5 shrink-0"
                                                        aria-hidden="true"
                                                    />
                                                }
                                            >
                                                <ChevronRight
                                                    class={`h-3.5 w-3.5 shrink-0 text-muted transition-transform motion-reduce:transition-none ${
                                                        isExpanded() ? "rotate-90" : ""
                                                    }`}
                                                />
                                            </Show>
                                            <Show
                                                when={isDirectory}
                                                fallback={
                                                    <FileText class="h-3.5 w-3.5 shrink-0 text-muted" />
                                                }
                                            >
                                                <Show
                                                    when={isExpanded()}
                                                    fallback={
                                                        <Folder class="h-3.5 w-3.5 shrink-0 text-accent" />
                                                    }
                                                >
                                                    <FolderOpen class="h-3.5 w-3.5 shrink-0 text-accent" />
                                                </Show>
                                            </Show>
                                            <span class="truncate">{entry.name}</span>
                                        </button>
                                    );
                                }}
                            </For>
                            <Show when={filesQuery.data?.truncated}>
                                <p class="p-2 text-[11px] text-muted">目录树已截断。</p>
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
                                                    正在加载预览…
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
                                                                    ? "暂不支持二进制文件预览。"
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
                                                        预览内容已截断。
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
                                <span>分支 {changesQuery.data?.repo?.branch ?? "游离 HEAD"}</span>
                                <span>{changes().length} 处变更</span>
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
                                        <Button
                                            variant="ghost"
                                            size="icon-sm"
                                            class="text-muted hover:text-text"
                                            aria-label={`还原 ${change.path}`}
                                            onClick={() => setRevertTarget(change.path)}
                                        >
                                            <RotateCcw class="h-3.5 w-3.5" />
                                        </Button>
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
                                                aria-label="关闭差异"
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
                                                    正在加载差异…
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
                                                        差异内容已截断。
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
                    <WorktreesTab
                        sessionId={props.sessionId}
                        onError={setActionError}
                        onMutated={invalidateWorkspace}
                    />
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
        </div>
    );
}
