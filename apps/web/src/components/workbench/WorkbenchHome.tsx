import { createMemo, createSignal, For, Show } from "solid-js";
import type { ModelSpec, Session, ThemeId } from "@pi-pocket/shared";
import {
    Activity,
    ArrowUp,
    ArrowUpRight,
    Brain,
    Bug,
    Clock,
    Compass,
    CornerDownLeft,
    Cpu,
    FlaskConical,
    GitPullRequest,
    Globe,
    Layers,
    Loader2,
    Menu,
    MessageSquare,
    Moon,
    PictureInPicture2,
    Search,
    Settings,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
    Sun,
    Terminal,
    WifiOff,
} from "lucide-solid";
import type { WsStatus } from "../../lib/ws";

export interface WorkbenchHomeProps {
    sessions: () => Session[];
    defaultModel: () => ModelSpec | null;
    theme: () => ThemeId;
    runningCount: () => number;
    runningMap: () => Readonly<Record<string, unknown>>;
    unread: () => ReadonlySet<string>;
    pendingApprovalCount: () => number;
    wsStatus: () => WsStatus;
    lastSeq: () => number;
    creating: () => boolean;
    createError: () => string | null;
    onCreateSession: (title: string) => void;
    onSelectSession: (id: string) => void;
    onOpenQuickSwitch: () => void;
    onOpenRunningBoard: () => void;
    onOpenMemory: () => void;
    onOpenRuntimes: () => void;
    onOpenPip: () => void;
    onOpenSettings: () => void;
    onOpenSidebar: () => void;
}

const QUICK_TEMPLATES = [
    { label: "审查", title: "代码审查", Icon: GitPullRequest },
    { label: "修复", title: "定位并修复缺陷", Icon: Bug },
    { label: "架构", title: "梳理项目架构", Icon: Compass },
    { label: "测试", title: "补充单元测试", Icon: FlaskConical },
] as const;

const SESSION_CAPABILITIES = [
    { title: "浏览器", hint: "内置无头 Chromium 与实时画面流", Icon: Globe },
    { title: "交互卡片", hint: "对话内嵌 A2UI 交互卡片", Icon: Layers },
    { title: "产物版本", hint: "SQLite 持久化多版本产物输出", Icon: Sparkles },
    { title: "触发器", hint: "定时任务、Webhook 与仓库监听", Icon: Clock },
] as const;

export function WorkbenchHome(props: WorkbenchHomeProps) {
    const [promptTitle, setPromptTitle] = createSignal("");

    const activeSessions = createMemo(() =>
        props.sessions().filter((session) => !session.archived),
    );
    const archivedCount = createMemo(
        () => props.sessions().filter((session) => session.archived).length,
    );
    const recentSessions = createMemo(() =>
        [...activeSessions()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, 5),
    );

    const modelSummary = createMemo(() => {
        const model = props.defaultModel();

        if (!model) {
            return null;
        }

        const base = `${model.provider}/${model.modelId}`;

        return model.thinkingLevel && model.thinkingLevel !== "off"
            ? `${base} · ${model.thinkingLevel}`
            : base;
    });

    const wsLabel = () => {
        const status = props.wsStatus();

        if (status === "open") {
            return "已连接";
        }

        if (status === "connecting") {
            return "连接中";
        }

        return "已断开";
    };

    const wsDotClass = () => {
        const status = props.wsStatus();

        if (status === "open") {
            return "bg-success";
        }

        if (status === "connecting") {
            return "bg-warning";
        }

        return "bg-danger";
    };

    const submitLauncher = (event: SubmitEvent) => {
        event.preventDefault();
        const title = promptTitle().trim() || "新建会话";

        props.onCreateSession(title);
        setPromptTitle("");
    };

    return (
        <div class="flex min-h-0 min-w-0 w-full flex-1 overflow-x-hidden overflow-y-auto bg-surface">
            <div class="pp-enter mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-4 px-4 py-6 md:px-6 md:py-10">
                {/* 极简视觉头部 */}
                <section
                    aria-labelledby="workbench-title"
                    class="flex items-center justify-between gap-3"
                >
                    <div class="flex min-w-0 items-center gap-2.5">
                        <span class="pp-breathe inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control bg-accent text-sm font-bold text-accent-text shadow-card motion-reduce:animate-none">
                            π
                        </span>
                        <h2
                            id="workbench-title"
                            class="truncate text-lg font-semibold tracking-tight text-text"
                        >
                            代码智能体工作台
                        </h2>
                    </div>
                    <span
                        class="inline-flex shrink-0 items-center gap-2 rounded-full border border-border-subtle bg-bg px-2.5 py-1 text-[10.5px] text-muted"
                        title={wsLabel()}
                        aria-label={wsLabel()}
                    >
                        <span class="pp-live-dot" aria-hidden="true">
                            <Show when={props.wsStatus() === "open"}>
                                <span
                                    class={`pp-live-dot-ring motion-reduce:animate-none ${wsDotClass()}`}
                                />
                            </Show>
                            <span class={`pp-live-dot-core ${wsDotClass()}`} />
                        </span>
                        <span class="font-mono tabular-nums">#{props.lastSeq()}</span>
                    </span>
                </section>

                <Show when={props.wsStatus() === "closed"}>
                    <div
                        role="status"
                        class="flex items-center gap-2 rounded-card border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning"
                    >
                        <WifiOff class="h-3.5 w-3.5 shrink-0" />
                        <span>已离线</span>
                    </div>
                </Show>

                {/* Codex 风格中央启动卡片 */}
                <form
                    onSubmit={submitLauncher}
                    class="pp-focus-shell rounded-panel border border-border bg-surface p-3 shadow-card"
                >
                    <input
                        data-bare-input="true"
                        class="h-10 w-full bg-transparent px-1 text-sm text-text outline-none placeholder:text-muted"
                        placeholder="输入任务或会话名称…"
                        aria-label="新任务或会话名称"
                        value={promptTitle()}
                        onInput={(event) => setPromptTitle(event.currentTarget.value)}
                    />

                    <div class="mt-2 flex flex-wrap gap-1.5">
                        <For each={QUICK_TEMPLATES}>
                            {(template) => (
                                <button
                                    type="button"
                                    disabled={props.creating()}
                                    title={template.title}
                                    class="group inline-flex h-6.5 cursor-pointer items-center gap-1.5 rounded-full border border-border-subtle bg-bg px-2.5 text-[11px] text-muted transition hover:-translate-y-px hover:border-border hover:bg-surface-subtle hover:text-text active:translate-y-0 disabled:cursor-not-allowed disabled:opacity-50"
                                    onClick={() => props.onCreateSession(template.title)}
                                >
                                    <template.Icon class="h-3 w-3 shrink-0 opacity-75 transition-transform group-hover:scale-110 motion-reduce:transition-none" />
                                    <span>{template.label}</span>
                                </button>
                            )}
                        </For>
                    </div>

                    <Show when={props.createError()}>
                        <p
                            role="alert"
                            class="mt-2.5 rounded-control border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-xs text-danger"
                        >
                            {props.createError()}
                        </p>
                    </Show>

                    <div class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5">
                        <div class="flex min-w-0 flex-1 items-center gap-1.5">
                            <button
                                type="button"
                                class="inline-flex h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-control border border-border-subtle bg-bg px-2 text-[11px] text-muted transition hover:border-border hover:text-text"
                                onClick={props.onOpenSettings}
                                title={modelSummary() ?? "配置默认模型"}
                            >
                                <Cpu class="h-3 w-3 shrink-0" />
                                <Show
                                    when={modelSummary()}
                                    fallback={
                                        <>
                                            <span
                                                class="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                                                aria-hidden="true"
                                            />
                                            <span>模型</span>
                                        </>
                                    }
                                >
                                    {(label) => (
                                        <span class="truncate font-mono text-text">{label()}</span>
                                    )}
                                </Show>
                            </button>
                            <button
                                type="button"
                                class="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-control px-2 text-[11px] text-muted transition hover:bg-surface-subtle hover:text-text"
                                onClick={props.onOpenQuickSwitch}
                                title="快速切换 (⌘K)"
                                aria-label="快速切换"
                            >
                                <Search class="h-3 w-3" />
                                <kbd class="rounded-xs border border-border bg-bg px-1 py-px font-mono text-[9.5px] leading-none text-muted">
                                    ⌘K
                                </kbd>
                            </button>
                        </div>

                        <div class="flex items-center gap-1.5">
                            <button
                                type="button"
                                class="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-control text-muted transition hover:bg-surface-subtle hover:text-text active:scale-95 md:hidden"
                                aria-label="打开会话"
                                title="打开会话"
                                onClick={props.onOpenSidebar}
                            >
                                <Menu class="h-3.5 w-3.5" />
                            </button>
                            <button
                                type="submit"
                                class="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-accent text-accent-text shadow-card transition hover:scale-105 hover:opacity-90 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
                                aria-label="新建会话"
                                title="新建会话 (Enter)"
                                disabled={props.creating()}
                            >
                                <Show
                                    when={!props.creating()}
                                    fallback={
                                        <Loader2 class="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                                    }
                                >
                                    <ArrowUp class="h-3.5 w-3.5" />
                                </Show>
                            </button>
                        </div>
                    </div>
                </form>

                {/* 4 格自适应视觉状态条 */}
                <section
                    aria-label="状态概览"
                    class="grid grid-cols-[repeat(auto-fit,minmax(120px,1fr))] gap-px overflow-hidden rounded-card border border-border-subtle bg-border-subtle"
                >
                    <button
                        type="button"
                        class="group flex min-w-0 cursor-pointer items-center gap-2.5 bg-bg px-3 py-2.5 text-left transition hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                        title={`活跃 ${activeSessions().length} · 归档 ${archivedCount()}`}
                        onClick={props.onOpenQuickSwitch}
                    >
                        <span class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control bg-surface text-muted shadow-card transition group-hover:text-text">
                            <MessageSquare class="h-3.5 w-3.5" />
                        </span>
                        <div class="min-w-0">
                            <p class="font-mono text-sm leading-none font-semibold text-text tabular-nums">
                                {activeSessions().length}
                            </p>
                            <p class="mt-1 truncate text-[10.5px] leading-none text-muted">会话</p>
                        </div>
                    </button>

                    <button
                        type="button"
                        class="group flex min-w-0 cursor-pointer items-center gap-2.5 bg-bg px-3 py-2.5 text-left transition hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                        title={
                            props.runningCount() > 0
                                ? `${props.runningCount()} 个任务运行中，点击查看看板`
                                : "当前空闲，点击查看看板"
                        }
                        onClick={props.onOpenRunningBoard}
                    >
                        <span class="relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control bg-surface text-muted shadow-card transition group-hover:text-text">
                            <Activity class="h-3.5 w-3.5" />
                            <Show when={props.runningCount() > 0}>
                                <span
                                    class="pp-live-dot absolute -top-0.5 -right-0.5"
                                    aria-hidden="true"
                                >
                                    <span class="pp-live-dot-ring bg-focus-ring motion-reduce:animate-none" />
                                    <span class="pp-live-dot-core bg-focus-ring" />
                                </span>
                            </Show>
                        </span>
                        <div class="min-w-0">
                            <p class="font-mono text-sm leading-none font-semibold text-text tabular-nums">
                                {props.runningCount()}
                            </p>
                            <p class="mt-1 truncate text-[10.5px] leading-none text-muted">运行</p>
                        </div>
                    </button>

                    <div
                        class={`flex min-w-0 items-center gap-2.5 px-3 py-2.5 ${
                            props.pendingApprovalCount() > 0 ? "bg-warning-soft" : "bg-bg"
                        }`}
                        title={
                            props.pendingApprovalCount() > 0
                                ? `${props.pendingApprovalCount()} 条待审批`
                                : "无待审批"
                        }
                    >
                        <span
                            class={`relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control bg-surface shadow-card ${
                                props.pendingApprovalCount() > 0 ? "text-warning" : "text-muted"
                            }`}
                        >
                            <Show
                                when={props.pendingApprovalCount() > 0}
                                fallback={<ShieldCheck class="h-3.5 w-3.5" />}
                            >
                                <ShieldAlert class="h-3.5 w-3.5 animate-pulse motion-reduce:animate-none" />
                            </Show>
                        </span>
                        <div class="min-w-0">
                            <p
                                class={`font-mono text-sm leading-none font-semibold tabular-nums ${
                                    props.pendingApprovalCount() > 0 ? "text-warning" : "text-text"
                                }`}
                            >
                                {props.pendingApprovalCount()}
                            </p>
                            <p class="mt-1 truncate text-[10.5px] leading-none text-muted">审批</p>
                        </div>
                    </div>

                    <button
                        type="button"
                        class="group flex min-w-0 cursor-pointer items-center gap-2.5 bg-bg px-3 py-2.5 text-left transition hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                        title="点击切换外观主题"
                        onClick={props.onOpenSettings}
                    >
                        <span class="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-control bg-surface text-muted shadow-card transition group-hover:text-text">
                            <Show
                                when={props.theme() === "lantern"}
                                fallback={
                                    <Sun class="h-3.5 w-3.5 transition-transform duration-200 group-hover:rotate-45 motion-reduce:transition-none" />
                                }
                            >
                                <Moon class="h-3.5 w-3.5 transition-transform duration-200 group-hover:-rotate-12 motion-reduce:transition-none" />
                            </Show>
                        </span>
                        <div class="min-w-0">
                            <p class="truncate text-xs leading-none font-semibold text-text">
                                {props.theme() === "lantern" ? "暗色" : "浅色"}
                            </p>
                            <p class="mt-1 truncate font-mono text-[10px] leading-none text-muted">
                                {props.theme()}
                            </p>
                        </div>
                    </button>
                </section>

                {/* 响应式双栏内容区 */}
                <section
                    aria-label="工作台概览"
                    class="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]"
                >
                    {/* 左栏：最近会话 */}
                    <article class="flex min-w-0 flex-col overflow-hidden rounded-card border border-border-subtle bg-surface">
                        <div class="flex items-center justify-between border-b border-border-subtle px-3.5 py-2">
                            <div class="flex items-center gap-1.5 text-muted">
                                <Clock class="h-3.5 w-3.5" />
                                <h3 class="text-xs font-semibold text-text">最近会话</h3>
                            </div>
                            <span class="rounded-full bg-bg px-1.5 py-px font-mono text-[10.5px] text-muted tabular-nums">
                                {recentSessions().length}
                            </span>
                        </div>
                        <Show
                            when={recentSessions().length > 0}
                            fallback={
                                <div class="flex flex-1 flex-col items-center justify-center px-4 py-8 text-center">
                                    <span class="pp-breathe inline-flex h-10 w-10 items-center justify-center rounded-full bg-bg text-muted motion-reduce:animate-none">
                                        <Terminal class="h-4 w-4" />
                                    </span>
                                    <p class="mt-2.5 text-[11.5px] text-muted">暂无会话</p>
                                </div>
                            }
                        >
                            <ul class="divide-y divide-border-subtle">
                                <For each={recentSessions()}>
                                    {(session) => {
                                        const isRunning = () =>
                                            props.runningMap()[session.id] !== undefined;
                                        const isUnread = () => props.unread().has(session.id);

                                        return (
                                            <li>
                                                <button
                                                    type="button"
                                                    class="group flex w-full cursor-pointer items-center gap-2 px-3.5 py-2 text-left transition hover:bg-bg focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                                                    onClick={() =>
                                                        props.onSelectSession(session.id)
                                                    }
                                                >
                                                    <span class="min-w-0 flex-1">
                                                        <span class="flex items-center gap-1.5">
                                                            <Show
                                                                when={isRunning()}
                                                                fallback={
                                                                    <Show
                                                                        when={isUnread()}
                                                                        fallback={
                                                                            <MessageSquare class="h-3 w-3 shrink-0 text-muted/60" />
                                                                        }
                                                                    >
                                                                        <span
                                                                            class="pp-live-dot"
                                                                            aria-label="未读"
                                                                        >
                                                                            <span class="pp-live-dot-ring bg-focus-ring motion-reduce:animate-none" />
                                                                            <span class="pp-live-dot-core bg-focus-ring" />
                                                                        </span>
                                                                    </Show>
                                                                }
                                                            >
                                                                <Loader2
                                                                    class="h-3 w-3 shrink-0 animate-spin text-text motion-reduce:animate-none"
                                                                    aria-label="运行中"
                                                                />
                                                            </Show>
                                                            <span class="truncate text-sm font-medium text-text">
                                                                {session.title}
                                                            </span>
                                                        </span>
                                                        <span class="mt-0.5 block truncate pl-4.5 font-mono text-[10.5px] text-muted">
                                                            {session.cwd}
                                                        </span>
                                                    </span>
                                                    <ArrowUpRight class="h-3.5 w-3.5 shrink-0 text-muted transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-text motion-reduce:transition-none" />
                                                </button>
                                            </li>
                                        );
                                    }}
                                </For>
                            </ul>
                        </Show>
                    </article>

                    {/* 右栏：内置能力图标网格 */}
                    <article class="flex min-w-0 flex-col overflow-hidden rounded-card border border-border-subtle bg-surface">
                        <div class="flex items-center justify-between border-b border-border-subtle px-3.5 py-2">
                            <div class="flex items-center gap-1.5 text-muted">
                                <Layers class="h-3.5 w-3.5" />
                                <h3 class="text-xs font-semibold text-text">能力</h3>
                            </div>
                            <div class="flex items-center gap-0.5">
                                <button
                                    type="button"
                                    class="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-xs text-muted transition hover:bg-surface-subtle hover:text-text"
                                    onClick={props.onOpenRunningBoard}
                                    aria-label="看板"
                                    title="运行看板"
                                >
                                    <Activity class="h-3 w-3" />
                                </button>
                                <button
                                    type="button"
                                    class="group inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-xs text-muted transition hover:bg-surface-subtle hover:text-text"
                                    onClick={props.onOpenSettings}
                                    aria-label="配置"
                                    title="配置"
                                >
                                    <Settings class="h-3 w-3 transition-transform duration-200 group-hover:rotate-45 motion-reduce:transition-none" />
                                </button>
                            </div>
                        </div>

                        <div class="grid flex-1 grid-cols-[repeat(auto-fill,minmax(100px,1fr))] gap-1.5 p-2.5">
                            <For
                                each={[
                                    {
                                        title: "记忆库",
                                        hint: "跨会话持久化的项目与全局经验",
                                        Icon: Brain,
                                        onOpen: props.onOpenMemory,
                                    },
                                    {
                                        title: "运行看板",
                                        hint: "查看子智能体与后台任务状态",
                                        Icon: Activity,
                                        onOpen: props.onOpenRunningBoard,
                                    },
                                    {
                                        title: "PiP 助手",
                                        hint: "协同管理会话、监听与定时任务",
                                        Icon: PictureInPicture2,
                                        onOpen: props.onOpenPip,
                                    },
                                    {
                                        title: "运行环境",
                                        hint: "管理按需下载的本地原生运行环境",
                                        Icon: Cpu,
                                        onOpen: props.onOpenRuntimes,
                                    },
                                ]}
                            >
                                {(item) => (
                                    <button
                                        type="button"
                                        title={`${item.title} · ${item.hint}`}
                                        class="group flex min-w-0 cursor-pointer flex-col items-start justify-between gap-2 rounded-control border border-border-subtle bg-bg p-2.5 text-left transition hover:border-border hover:bg-surface-subtle"
                                        onClick={item.onOpen}
                                    >
                                        <span class="inline-flex h-6 w-6 items-center justify-center rounded-xs bg-surface text-text shadow-card">
                                            <item.Icon class="h-3.5 w-3.5" />
                                        </span>
                                        <span class="w-full truncate text-[11.5px] font-medium text-text">
                                            {item.title}
                                        </span>
                                    </button>
                                )}
                            </For>
                            <For each={SESSION_CAPABILITIES}>
                                {(item) => (
                                    <div
                                        title={`${item.title} · ${item.hint}`}
                                        class="flex min-w-0 flex-col items-start justify-between gap-2 rounded-control border border-border-subtle bg-bg p-2.5 text-left"
                                    >
                                        <span class="inline-flex h-6 w-6 items-center justify-center rounded-xs bg-surface text-muted shadow-card">
                                            <item.Icon class="h-3.5 w-3.5" />
                                        </span>
                                        <span class="w-full truncate text-[11.5px] font-medium text-text">
                                            {item.title}
                                        </span>
                                    </div>
                                )}
                            </For>
                        </div>

                        <div class="flex items-center justify-center gap-3 border-t border-border-subtle bg-bg/50 px-3 py-2 text-[10.5px] text-muted">
                            <span class="inline-flex items-center gap-1" title="快速切换">
                                <Search class="h-3 w-3 opacity-75" />
                                <kbd class="rounded-xs border border-border bg-surface px-1 py-px font-mono text-[9.5px] leading-none text-text">
                                    ⌘K
                                </kbd>
                            </span>
                            <span class="inline-flex items-center gap-1" title="斜杠指令">
                                <Terminal class="h-3 w-3 opacity-75" />
                                <kbd class="rounded-xs border border-border bg-surface px-1 py-px font-mono text-[9.5px] leading-none text-text">
                                    /
                                </kbd>
                            </span>
                            <span class="inline-flex items-center gap-1" title="换行">
                                <CornerDownLeft class="h-3 w-3 opacity-75" />
                                <kbd class="rounded-xs border border-border bg-surface px-1 py-px font-mono text-[9.5px] leading-none text-text">
                                    ⇧↵
                                </kbd>
                            </span>
                        </div>
                    </article>
                </section>
            </div>
        </div>
    );
}
