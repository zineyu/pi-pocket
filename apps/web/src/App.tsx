import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import type {
    Approval,
    Bootstrap,
    BrowserState,
    Message,
    QueueItem,
    RunningTask,
    RuntimeInstall,
    RuntimeProgress,
    Session,
    Surface,
    ThemeId,
} from "@pi-pocket/shared";
import {
    Activity,
    Brain,
    Cpu,
    Folder,
    LayoutGrid,
    Loader2,
    Menu,
    PanelRight,
    PictureInPicture2,
    Search,
    Settings,
} from "lucide-solid";
import { RunningBoard } from "./components/board/RunningBoard";
import { ApprovalCenter } from "./components/execution/ApprovalCenter";
import { TeamBar } from "./components/board/TeamBar";
import { SessionView } from "./components/chat/SessionView";
import { WorkspacePanel } from "./components/workspace/WorkspacePanel";
import { WorkspaceDrawer } from "./components/workspace/WorkspaceDrawer";
import { MemorySheet } from "./components/memory/MemorySheet";
import { PipDrawer } from "./components/pip/PipDrawer";
import { RuntimesPanel } from "./components/runtimes/RuntimesPanel";
import { QuickSwitcher } from "./components/QuickSwitcher";
import { SessionSidebar } from "./components/sessions/SessionSidebar";
import { SettingsDialog } from "./components/settings/SettingsDialog";
import { Button } from "./components/ui/Button";
import { WorkbenchHome } from "./components/workbench/WorkbenchHome";
import { api, unwrap } from "./lib/api";
import { removeSession, upsertSession } from "./lib/cache";
import { describeError } from "./lib/errors";
import { createStreamHub } from "./lib/streams";
import { createSyncClient } from "./lib/sync";

const BACKGROUND_OUTPUT_REFRESH_MS = 1_000;

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
    if (!(key in record)) {
        return record;
    }

    const next = { ...record };

    delete next[key];

    return next;
}

function withoutValue<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
    if (!set.has(value)) {
        return set;
    }

    const next = new Set(set);

    next.delete(value);

    return next;
}

export function App() {
    const queryClient = useQueryClient();
    const streams = createStreamHub();
    const [selectedId, setSelectedId] = createSignal<string | null>(null);
    const [settingsOpen, setSettingsOpen] = createSignal(false);
    const [quickOpen, setQuickOpen] = createSignal(false);
    const [boardOpen, setBoardOpen] = createSignal(false);
    const [memoryOpen, setMemoryOpen] = createSignal(false);
    const [runtimesOpen, setRuntimesOpen] = createSignal(false);
    const [pipOpen, setPipOpen] = createSignal(false);
    const [workspaceOpen, setWorkspaceOpen] = createSignal(false);
    const [desktopWorkspaceOpen, setDesktopWorkspaceOpen] = createSignal(true);
    const [runtimeProgress, setRuntimeProgress] = createSignal<Record<string, RuntimeProgress>>({});
    const [sidebarOpen, setSidebarOpen] = createSignal(false);
    const [unread, setUnread] = createSignal<ReadonlySet<string>>(new Set());
    const [activeRuns, setActiveRuns] = createSignal<
        Record<string, { runId: string; requestId: string }>
    >({});
    const [queues, setQueues] = createSignal<Record<string, QueueItem[]>>({});
    const [runErrors, setRunErrors] = createSignal<Record<string, string>>({});
    const [createError, setCreateError] = createSignal<string | null>(null);

    const clearUnread = (sessionId: string) => {
        setUnread((previous) => withoutValue(previous, sessionId));
    };
    const markUnread = (sessionId: string) => {
        setUnread((previous) =>
            previous.has(sessionId) ? previous : new Set([...previous, sessionId]),
        );
    };
    const selectSession = (id: string) => {
        setSelectedId(id);
        clearUnread(id);
        setSidebarOpen(false);
        setQuickOpen(false);
    };

    const bootstrap = createQuery(() => ({
        queryKey: ["bootstrap"],
        queryFn: async () => unwrap<Bootstrap>(await api.bootstrap.$get()),
    }));

    const approvalsQuery = createQuery(() => ({
        queryKey: ["approvals"],
        queryFn: async () => unwrap<Approval[]>(await api.approvals.$get()),
    }));
    const pendingApprovals = createMemo<Approval[]>(() =>
        (approvalsQuery.data ?? []).filter((approval) => approval.status === "pending"),
    );

    const pendingOutputRefreshes = new Map<string, number>();
    const refreshBackgroundOutput = (sessionId: string, jobId: string) => {
        const key = `${sessionId}:${jobId}`;

        if (pendingOutputRefreshes.has(key)) {
            return;
        }

        const timer = window.setTimeout(() => {
            pendingOutputRefreshes.delete(key);
            void queryClient.invalidateQueries({
                queryKey: ["background-output", sessionId, jobId],
            });
        }, BACKGROUND_OUTPUT_REFRESH_MS);

        pendingOutputRefreshes.set(key, timer);
    };

    const ws = createSyncClient({
        queryClient,
        onEvent(event) {
            switch (event.type) {
                case "settings.updated":
                    queryClient.setQueryData<Bootstrap>(["bootstrap"], (previous) =>
                        previous
                            ? {
                                  ...previous,
                                  settings: event.settings,
                                  latestSeq: event.seq,
                              }
                            : previous,
                    );
                    break;
                case "session.created":
                case "session.updated":
                    upsertSession(queryClient, event.session, event.seq);

                    if (
                        event.session.roleKind === "subagent" ||
                        event.session.roleKind === "team_member"
                    ) {
                        void queryClient.invalidateQueries({ queryKey: ["subagents"] });
                    }
                    break;
                case "session.deleted":
                    removeSession(queryClient, event.id, event.seq);
                    queryClient.removeQueries({ queryKey: ["messages", event.id] });
                    void queryClient.invalidateQueries({ queryKey: ["subagents"] });

                    if (selectedId() === event.id) {
                        setSelectedId(null);
                    }

                    setUnread((previous) => withoutValue(previous, event.id));
                    setActiveRuns((previous) => withoutKey(previous, event.id));
                    setQueues((previous) => withoutKey(previous, event.id));
                    setRunErrors((previous) => withoutKey(previous, event.id));
                    break;
                case "message.appended": {
                    const sessionId = event.message.sessionId;

                    queryClient.setQueryData<Message[]>(["messages", sessionId], (previous) => {
                        if (!previous) {
                            return [event.message];
                        }

                        if (previous.some((message) => message.id === event.message.id)) {
                            return previous;
                        }

                        return [...previous, event.message];
                    });
                    void queryClient.invalidateQueries({ queryKey: ["messages", sessionId] });
                    void queryClient.invalidateQueries({
                        queryKey: ["workspace-files", sessionId],
                    });
                    void queryClient.invalidateQueries({
                        queryKey: ["workspace-changes", sessionId],
                    });

                    if (sessionId === selectedId()) {
                        clearUnread(sessionId);
                    } else {
                        markUnread(sessionId);
                    }
                    break;
                }
                case "run.started":
                    streams.reset(event.sessionId);
                    setActiveRuns((previous) => ({
                        ...previous,
                        [event.sessionId]: {
                            runId: event.runId,
                            requestId: event.requestId,
                        },
                    }));
                    setRunErrors((previous) => withoutKey(previous, event.sessionId));
                    void queryClient.invalidateQueries({ queryKey: ["subagents"] });
                    break;
                case "run.delta":
                    streams.append(event.sessionId, event.delta);
                    break;
                case "run.finished":
                    setActiveRuns((previous) => withoutKey(previous, event.sessionId));
                    streams.clear(event.sessionId);
                    void queryClient.invalidateQueries({ queryKey: ["subagents"] });
                    void queryClient.invalidateQueries({
                        queryKey: ["workspace-files", event.sessionId],
                    });
                    void queryClient.invalidateQueries({
                        queryKey: ["workspace-changes", event.sessionId],
                    });

                    if (event.status === "failed") {
                        setRunErrors((previous) => ({
                            ...previous,
                            [event.sessionId]: event.error ?? "运行失败",
                        }));

                        if (event.sessionId !== selectedId()) {
                            markUnread(event.sessionId);
                        }
                    } else {
                        setRunErrors((previous) => withoutKey(previous, event.sessionId));
                    }
                    break;
                case "queue.updated":
                    setQueues((previous) => ({
                        ...previous,
                        [event.sessionId]: event.queue,
                    }));
                    break;
                case "running.updated":
                    queryClient.setQueryData<RunningTask[]>(["running"], event.tasks);
                    break;
                case "surface.updated":
                    queryClient.setQueryData<Surface[]>(
                        ["surfaces", event.surface.sessionId],
                        (previous) => {
                            if (!previous) {
                                return previous;
                            }

                            return previous.some((surface) => surface.id === event.surface.id)
                                ? previous.map((surface) =>
                                      surface.id === event.surface.id ? event.surface : surface,
                                  )
                                : [event.surface, ...previous];
                        },
                    );
                    break;
                case "surface.removed":
                    queryClient.setQueryData<Surface[]>(["surfaces", event.sessionId], (previous) =>
                        previous?.filter((surface) => surface.id !== event.id),
                    );
                    break;
                case "browser.updated":
                    queryClient.setQueryData<BrowserState>(
                        ["browser", event.state.sessionId],
                        event.state,
                    );
                    break;
                case "approval.created":
                case "approval.resolved":
                    void queryClient.invalidateQueries({ queryKey: ["approvals"] });
                    break;
                case "background.updated":
                    void queryClient.invalidateQueries({
                        queryKey: ["background", event.job.sessionId],
                    });
                    void queryClient.invalidateQueries({
                        queryKey: ["background-output", event.job.sessionId, event.job.id],
                    });
                    break;
                case "background.output":
                    refreshBackgroundOutput(event.sessionId, event.jobId);
                    break;
                case "runtime.updated": {
                    queryClient.setQueryData<RuntimeInstall[]>(["runtimes"], (previous) => {
                        const list = previous ?? [];
                        const exists = list.some((runtime) => runtime.id === event.runtime.id);

                        return exists
                            ? list.map((runtime) =>
                                  runtime.id === event.runtime.id ? event.runtime : runtime,
                              )
                            : [...list, event.runtime];
                    });
                    setRuntimeProgress((previous) => {
                        if (event.progress !== undefined) {
                            return {
                                ...previous,
                                [event.runtime.id]: event.progress,
                            };
                        }

                        if (
                            event.runtime.state !== "installing" &&
                            event.runtime.state !== "updating"
                        ) {
                            return withoutKey(previous, event.runtime.id);
                        }

                        return previous;
                    });
                    break;
                }
                default:
                    break;
            }
        },
    });

    const createSession = createMutation(() => ({
        mutationFn: async (title: string) =>
            unwrap<Session>(await api.sessions.$post({ json: { title, cwd: "." } })),
        onSuccess(created) {
            setCreateError(null);
            upsertSession(queryClient, created);
            selectSession(created.id);
        },
        onError(err) {
            setCreateError(describeError(err));
        },
    }));

    const theme = createMemo<ThemeId>(() => bootstrap.data?.settings.theme ?? "pocket");
    const featureOn = (id: string): boolean => {
        const data = bootstrap.data;

        if (data === undefined) {
            return false;
        }

        return (
            data.settings.features[id] ??
            data.features.find((feature) => feature.id === id)?.enabled ??
            false
        );
    };
    const sessions = createMemo<Session[]>(() => bootstrap.data?.sessions ?? []);
    const activeSession = createMemo<Session | undefined>(() =>
        sessions().find((session) => session.id === selectedId()),
    );
    const activeRun = createMemo(() => {
        const id = selectedId();

        return id ? activeRuns()[id] : undefined;
    });

    const handleGlobalShortcut = (event: KeyboardEvent) => {
        if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
            event.preventDefault();
            setQuickOpen((open) => !open);
        }
    };

    onMount(() => {
        window.addEventListener("keydown", handleGlobalShortcut);
    });
    onCleanup(() => {
        window.removeEventListener("keydown", handleGlobalShortcut);

        for (const timer of pendingOutputRefreshes.values()) {
            window.clearTimeout(timer);
        }

        pendingOutputRefreshes.clear();
    });

    createEffect(() => {
        document.documentElement.dataset.theme = theme();
    });

    const updateQueue = (sessionId: string, queue: QueueItem[]) => {
        setQueues((previous) => ({ ...previous, [sessionId]: queue }));
    };

    const handleDeleted = (sessionId: string) => {
        if (selectedId() === sessionId) {
            setSelectedId(null);
        }

        setActiveRuns((previous) => withoutKey(previous, sessionId));
        setQueues((previous) => withoutKey(previous, sessionId));
        setRunErrors((previous) => withoutKey(previous, sessionId));
        setUnread((previous) => withoutValue(previous, sessionId));
        queryClient.removeQueries({ queryKey: ["messages", sessionId] });
    };

    return (
        <div class="flex h-full w-full max-w-full flex-col overflow-hidden bg-surface text-text md:flex-row">
            <Show when={sidebarOpen()}>
                <div
                    class="fixed inset-0 z-30 bg-overlay backdrop-blur-[2px] md:hidden"
                    aria-hidden="true"
                    onClick={() => setSidebarOpen(false)}
                />
            </Show>
            <aside
                class={`${
                    sidebarOpen() ? "flex" : "hidden"
                } fixed inset-y-0 left-0 z-40 w-72 max-w-[85vw] min-w-0 shrink-0 flex-col overflow-hidden border-r border-border-subtle bg-bg md:static md:z-auto md:flex md:w-[var(--sidebar-width)] md:max-w-[26vw]`}
            >
                <SessionSidebar
                    sessions={sessions()}
                    selectedId={selectedId()}
                    unread={unread}
                    running={activeRuns}
                    wsStatus={ws.status}
                    lastSeq={ws.lastSeq}
                    creating={createSession.isPending}
                    createError={createError}
                    onSelect={selectSession}
                    onCreate={(title) => createSession.mutate(title)}
                    onDeleted={handleDeleted}
                    onClose={() => setSidebarOpen(false)}
                />
            </aside>

            <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface">
                <header class="flex h-12 min-w-0 shrink-0 items-center gap-2 overflow-hidden border-b border-border-subtle bg-surface px-3 md:px-4">
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        class="active:scale-95 md:hidden"
                        aria-label="打开会话列表"
                        title="打开会话列表"
                        onClick={() => setSidebarOpen(true)}
                    >
                        <Menu class="h-4 w-4 shrink-0" />
                    </Button>
                    <div class="min-w-0 flex-1">
                        <Show
                            when={activeSession()}
                            fallback={
                                <div class="flex items-center gap-1.5 text-xs text-text">
                                    <LayoutGrid class="h-3.5 w-3.5 text-muted" />
                                    <span class="font-medium">工作台</span>
                                </div>
                            }
                        >
                            {(session) => (
                                <div class="flex min-w-0 items-center gap-2">
                                    <h2 class="truncate text-sm font-semibold tracking-tight text-text">
                                        {session().title}
                                    </h2>
                                    <span
                                        class="hidden max-w-xs items-center gap-1 truncate rounded-xs border border-border-subtle bg-bg px-1.5 py-0.5 font-mono text-[10.5px] text-muted md:inline-flex"
                                        title={session().cwd}
                                    >
                                        <Folder class="h-3 w-3 shrink-0 opacity-70" />
                                        <span class="truncate">{session().cwd}</span>
                                    </span>
                                    <TeamBar sessionId={session().id} />
                                </div>
                            )}
                        </Show>
                    </div>
                    <Show when={activeRun()}>
                        <span
                            class="hidden h-6 w-6 items-center justify-center rounded-full bg-accent-soft text-text md:inline-flex"
                            title="运行中"
                            aria-label="运行中"
                        >
                            <Loader2 class="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                        </span>
                    </Show>
                    <div class="flex shrink-0 items-center gap-0.5">
                        <Show when={activeSession()}>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                class="active:scale-95 md:hidden"
                                aria-label="工作区"
                                title="工作区"
                                onClick={() => setWorkspaceOpen(true)}
                            >
                                <PanelRight class="h-4 w-4 shrink-0" />
                            </Button>
                        </Show>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            class="relative active:scale-95"
                            aria-label="运行看板"
                            title="运行看板"
                            onClick={() => setBoardOpen(true)}
                        >
                            <Activity class="h-4 w-4 shrink-0" />
                            <Show when={Object.keys(activeRuns()).length > 0}>
                                <span class="pp-live-dot absolute top-1 right-1" aria-hidden="true">
                                    <span class="pp-live-dot-ring bg-focus-ring motion-reduce:animate-none" />
                                    <span class="pp-live-dot-core bg-focus-ring" />
                                </span>
                            </Show>
                        </Button>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            class="active:scale-95"
                            aria-label="快速切换"
                            title="快速切换 (⌘K)"
                            onClick={() => setQuickOpen(true)}
                        >
                            <Search class="h-4 w-4 shrink-0" />
                        </Button>
                        <Show when={featureOn("memory")}>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                class="active:scale-95"
                                aria-label="记忆库"
                                title="记忆库"
                                onClick={() => setMemoryOpen(true)}
                            >
                                <Brain class="h-4 w-4 shrink-0" />
                            </Button>
                        </Show>
                        <Show when={featureOn("voice")}>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                class="active:scale-95"
                                aria-label="运行环境"
                                title="运行环境"
                                onClick={() => setRuntimesOpen(true)}
                            >
                                <Cpu class="h-4 w-4 shrink-0" />
                            </Button>
                        </Show>
                        <Show when={featureOn("pip")}>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                class="active:scale-95"
                                aria-label="PiP 助手"
                                title="PiP 助手"
                                onClick={() => setPipOpen(true)}
                            >
                                <PictureInPicture2 class="h-4 w-4 shrink-0" />
                            </Button>
                        </Show>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            class="group active:scale-95"
                            aria-label="设置"
                            title="设置"
                            onClick={() => setSettingsOpen(true)}
                        >
                            <Settings class="h-4 w-4 shrink-0 transition-transform duration-200 group-hover:rotate-45 motion-reduce:transition-none" />
                        </Button>
                        <Show when={activeSession()}>
                            <Button
                                variant="ghost"
                                size="icon-sm"
                                class={`hidden active:scale-95 md:inline-flex ${
                                    desktopWorkspaceOpen() ? "bg-surface-subtle text-text" : ""
                                }`}
                                aria-label={
                                    desktopWorkspaceOpen() ? "收起工作区面板" : "展开工作区面板"
                                }
                                title={desktopWorkspaceOpen() ? "收起工作区面板" : "展开工作区面板"}
                                aria-pressed={desktopWorkspaceOpen()}
                                onClick={() => setDesktopWorkspaceOpen((open) => !open)}
                            >
                                <PanelRight class="h-4 w-4 shrink-0" />
                            </Button>
                        </Show>
                    </div>
                </header>

                <main class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <Show
                        when={bootstrap.data}
                        fallback={
                            <div class="flex flex-1 items-center justify-center gap-2 text-sm text-muted">
                                <Show
                                    when={bootstrap.isError}
                                    fallback={
                                        <>
                                            <Loader2 class="h-4 w-4 animate-spin text-accent" />
                                            正在加载工作台…
                                        </>
                                    }
                                >
                                    <span>无法加载工作台数据。</span>
                                    <Button
                                        variant="secondary"
                                        onClick={() => void bootstrap.refetch()}
                                    >
                                        重试
                                    </Button>
                                </Show>
                            </div>
                        }
                    >
                        {(data) => (
                            <Show
                                when={selectedId()}
                                keyed
                                fallback={
                                    <WorkbenchHome
                                        sessions={sessions}
                                        features={() => data().features}
                                        enabledFeatures={() => data().settings.features}
                                        defaultModel={() => data().settings.defaultModel}
                                        theme={theme}
                                        runningCount={() => Object.keys(activeRuns()).length}
                                        runningMap={activeRuns}
                                        unread={unread}
                                        pendingApprovalCount={() => pendingApprovals().length}
                                        wsStatus={ws.status}
                                        lastSeq={ws.lastSeq}
                                        creating={() => createSession.isPending}
                                        createError={createError}
                                        onCreateSession={(title) => createSession.mutate(title)}
                                        onSelectSession={selectSession}
                                        onOpenQuickSwitch={() => setQuickOpen(true)}
                                        onOpenRunningBoard={() => setBoardOpen(true)}
                                        onOpenSettings={() => setSettingsOpen(true)}
                                        onOpenSidebar={() => setSidebarOpen(true)}
                                    />
                                }
                            >
                                {(id) => (
                                    <SessionView
                                        sessionId={id}
                                        session={() =>
                                            sessions().find((session) => session.id === id)
                                        }
                                        defaultModel={() =>
                                            bootstrap.data?.settings.defaultModel ?? null
                                        }
                                        stream={() => streams.state(id)()}
                                        running={() => activeRuns()[id] !== undefined}
                                        queue={() => queues()[id] ?? []}
                                        error={() => runErrors()[id] ?? null}
                                        approvals={pendingApprovals().filter(
                                            (approval) => approval.sessionId === id,
                                        )}
                                        onQueueUpdated={(queue) => updateQueue(id, queue)}
                                        onSelectSession={selectSession}
                                    />
                                )}
                            </Show>
                        )}
                    </Show>
                </main>
            </div>

            <Show when={activeSession() && desktopWorkspaceOpen() ? activeSession() : undefined}>
                {(session) => (
                    <aside
                        data-slot="right-panel"
                        class="hidden min-h-0 min-w-0 shrink-0 overflow-hidden border-l border-border-subtle bg-bg md:flex md:w-[var(--panel-width)] md:max-w-[30vw]"
                    >
                        <WorkspacePanel sessionId={session().id} cwd={session().cwd} />
                    </aside>
                )}
            </Show>

            <Show when={bootstrap.data}>
                {(data) => (
                    <SettingsDialog
                        open={settingsOpen()}
                        settings={data().settings}
                        features={data().features}
                        onOpenChange={setSettingsOpen}
                    />
                )}
            </Show>

            <ApprovalCenter />

            <QuickSwitcher
                open={quickOpen()}
                sessions={sessions()}
                selectedId={selectedId()}
                onOpenChange={setQuickOpen}
                onSelect={selectSession}
            />

            <RunningBoard open={boardOpen()} sessions={sessions()} onOpenChange={setBoardOpen} />
            <Show when={activeSession()}>
                {(session) => (
                    <WorkspaceDrawer
                        open={workspaceOpen()}
                        onOpenChange={setWorkspaceOpen}
                        sessionId={session().id}
                        cwd={session().cwd}
                    />
                )}
            </Show>
            <MemorySheet open={memoryOpen()} onOpenChange={setMemoryOpen} />
            <RuntimesPanel
                open={runtimesOpen()}
                onOpenChange={setRuntimesOpen}
                progress={runtimeProgress}
            />
            <PipDrawer
                open={pipOpen()}
                onOpenChange={setPipOpen}
                voiceEnabled={featureOn("voice")}
            />
        </div>
    );
}
