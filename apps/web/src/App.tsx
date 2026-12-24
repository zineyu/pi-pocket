import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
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
import { Activity, Loader2, Menu, Plus, Search, Settings } from "lucide-solid";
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
                            [event.sessionId]: event.error ?? "Run failed",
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
        <div class="flex h-full flex-col bg-bg text-text md:flex-row">
            <Show when={sidebarOpen()}>
                <div
                    class="fixed inset-0 z-30 bg-black/45 md:hidden"
                    aria-hidden="true"
                    onClick={() => setSidebarOpen(false)}
                />
            </Show>
            <aside
                class={`${
                    sidebarOpen() ? "flex" : "hidden"
                } fixed inset-y-0 left-0 z-40 w-72 max-w-[85%] shrink-0 flex-col border-r border-border bg-surface md:static md:z-auto md:flex`}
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

            <div class="flex min-h-0 min-w-0 flex-1 flex-col">
                <header class="flex items-center gap-2 border-b border-border bg-surface px-3 py-2 md:px-4">
                    <Button
                        variant="ghost"
                        class="px-2 md:hidden"
                        aria-label="Open sessions"
                        onClick={() => setSidebarOpen(true)}
                    >
                        <Menu class="h-5 w-5" />
                    </Button>
                    <div class="min-w-0 flex-1">
                        <Show
                            when={activeSession()}
                            fallback={
                                <h2 class="truncate text-sm font-semibold text-muted">Pi Pocket</h2>
                            }
                        >
                            {(session) => (
                                <>
                                    <h2 class="truncate text-sm font-semibold text-text">
                                        {session().title}
                                    </h2>
                                    <p class="truncate text-xs text-muted">{session().cwd}</p>
                                    <TeamBar sessionId={session().id} />
                                </>
                            )}
                        </Show>
                    </div>
                    <Show when={activeRun()}>
                        <span class="hidden items-center gap-1.5 text-xs text-accent md:inline-flex">
                            <Loader2 class="h-3.5 w-3.5 animate-spin" />
                            Running
                        </span>
                    </Show>
                    <Show when={activeSession()}>
                        <Button
                            variant="ghost"
                            class="px-2 md:hidden"
                            aria-label="Workspace"
                            onClick={() => setWorkspaceOpen(true)}
                        >
                            <span>Workspace</span>
                        </Button>
                    </Show>
                    <Button
                        variant="ghost"
                        class="gap-1.5 px-2"
                        aria-label="Running board"
                        onClick={() => setBoardOpen(true)}
                    >
                        <Activity class="h-4 w-4" />
                        <span class="hidden md:inline">Running</span>
                    </Button>
                    <Button
                        variant="ghost"
                        class="gap-1.5 px-2"
                        aria-label="Quick switch sessions"
                        onClick={() => setQuickOpen(true)}
                    >
                        <Search class="h-4 w-4" />
                        <span class="hidden md:inline">Quick switch</span>
                        <kbd class="hidden rounded border border-border bg-bg px-1.5 py-0.5 font-sans text-[10px] text-muted md:inline">
                            Ctrl/⌘ K
                        </kbd>
                    </Button>
                    <Show when={featureOn("memory")}>
                        <Button
                            variant="ghost"
                            class="px-2"
                            aria-label="Memory"
                            onClick={() => setMemoryOpen(true)}
                        >
                            <span class="hidden md:inline">Memory</span>
                        </Button>
                    </Show>
                    <Show when={featureOn("voice")}>
                        <Button
                            variant="ghost"
                            class="px-2"
                            aria-label="Runtimes"
                            onClick={() => setRuntimesOpen(true)}
                        >
                            <span class="hidden md:inline">Runtimes</span>
                        </Button>
                    </Show>
                    <Show when={featureOn("pip")}>
                        <Button
                            variant="ghost"
                            class="px-2"
                            aria-label="PiP Assistant"
                            onClick={() => setPipOpen(true)}
                        >
                            <span class="hidden md:inline">PiP</span>
                        </Button>
                    </Show>
                    <Button
                        variant="ghost"
                        class="gap-1.5 px-2"
                        aria-label="Settings"
                        onClick={() => setSettingsOpen(true)}
                    >
                        <Settings class="h-4 w-4" />
                        <span class="hidden md:inline">Settings</span>
                    </Button>
                </header>

                <main class="flex min-h-0 flex-1 flex-col">
                    <Show
                        when={bootstrap.data}
                        fallback={
                            <div class="flex flex-1 items-center justify-center gap-2 text-sm text-muted">
                                <Show
                                    when={bootstrap.isError}
                                    fallback={
                                        <>
                                            <Loader2 class="h-4 w-4 animate-spin" />
                                            Loading workspace…
                                        </>
                                    }
                                >
                                    <span>Could not load workspace.</span>
                                    <Button
                                        variant="secondary"
                                        onClick={() => void bootstrap.refetch()}
                                    >
                                        Retry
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
                                    <div class="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
                                        <div class="max-w-md text-center">
                                            <h2 class="text-lg font-semibold text-text">
                                                Coding agent workbench
                                            </h2>
                                            <p class="mt-2 text-sm text-muted">
                                                Pick a session, search with Ctrl/⌘ K, or start a new
                                                conversation.
                                            </p>
                                            <Show when={createError()}>
                                                <p
                                                    role="alert"
                                                    class="mt-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
                                                >
                                                    {createError()}
                                                </p>
                                            </Show>
                                            <div class="mt-5 flex flex-wrap justify-center gap-2">
                                                <Button
                                                    variant="primary"
                                                    class="gap-1.5"
                                                    disabled={createSession.isPending}
                                                    onClick={() =>
                                                        createSession.mutate("New session")
                                                    }
                                                >
                                                    <Plus class="h-4 w-4" />
                                                    New session
                                                </Button>
                                                <Button
                                                    variant="secondary"
                                                    class="gap-1.5"
                                                    onClick={() => setQuickOpen(true)}
                                                >
                                                    <Search class="h-4 w-4" />
                                                    Quick switch
                                                </Button>
                                                <Button
                                                    variant="ghost"
                                                    class="gap-1.5 md:hidden"
                                                    onClick={() => setSidebarOpen(true)}
                                                >
                                                    <Menu class="h-4 w-4" />
                                                    Sessions
                                                </Button>
                                            </div>
                                            <Show when={(bootstrap.data?.features.length ?? 0) > 0}>
                                                <div class="mt-5 flex flex-wrap justify-center gap-2">
                                                    <For each={data().features}>
                                                        {(feature) => (
                                                            <span class="rounded-full border border-border bg-surface px-2.5 py-1 text-xs text-muted">
                                                                {feature.title}
                                                                {(data().settings.features[
                                                                    feature.id
                                                                ] ?? feature.enabled)
                                                                    ? " ✓"
                                                                    : " (off)"}
                                                            </span>
                                                        )}
                                                    </For>
                                                </div>
                                            </Show>
                                        </div>
                                    </div>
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

            <Show when={activeSession()}>
                {(session) => (
                    <aside
                        data-slot="right-panel"
                        class="hidden min-h-0 shrink-0 border-l border-border bg-surface md:flex md:w-80"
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
