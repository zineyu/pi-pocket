import { createMemo, For, Show } from "solid-js";
import type { FeatureDescriptor, ModelSpec, Session, ThemeId } from "@pi-pocket/shared";
import {
    Activity,
    ArrowUpRight,
    Command,
    Layers,
    Loader2,
    Menu,
    Plus,
    Search,
    Settings,
    ShieldAlert,
    Sparkles,
    Terminal,
    WifiOff,
    Zap,
} from "lucide-solid";
import type { WsStatus } from "../../lib/ws";
import { Button } from "../ui/Button";

export interface WorkbenchHomeProps {
    sessions: () => Session[];
    features: () => FeatureDescriptor[];
    enabledFeatures: () => Record<string, boolean>;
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
    onOpenSettings: () => void;
    onOpenSidebar: () => void;
}

const SLASH_HINTS = ["/new", "/model", "/stop", "/compact"] as const;

export function WorkbenchHome(props: WorkbenchHomeProps) {
    const activeSessions = createMemo(() =>
        props.sessions().filter((session) => !session.archived),
    );
    const archivedCount = createMemo(
        () => props.sessions().filter((session) => session.archived).length,
    );
    const recentSessions = createMemo(() =>
        [...activeSessions()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, 4),
    );
    const isFeatureEnabled = (feature: FeatureDescriptor) =>
        props.enabledFeatures()[feature.id] ?? feature.enabled;

    const modelSummary = createMemo(() => {
        const model = props.defaultModel();

        if (!model) {
            return null;
        }

        const base = `${model.provider} / ${model.modelId}`;

        return model.thinkingLevel && model.thinkingLevel !== "off"
            ? `${base} · ${model.thinkingLevel}`
            : base;
    });

    const wsLabel = () => {
        const status = props.wsStatus();

        if (status === "open") {
            return "Connected";
        }

        if (status === "connecting") {
            return "Connecting";
        }

        return "Disconnected";
    };

    const wsDotClass = () => {
        const status = props.wsStatus();

        if (status === "open") {
            return "bg-success";
        }

        if (status === "connecting") {
            return "animate-pulse motion-reduce:animate-none bg-warning";
        }

        return "bg-danger";
    };

    const marqueeItems = createMemo(() => {
        const items: { label: string; kind: "meta" | "feature" | "cmd" }[] = [
            { label: `Theme: ${props.theme()}`, kind: "meta" },
            {
                label: modelSummary() ? `Model: ${modelSummary()}` : "No default model",
                kind: "meta",
            },
        ];

        for (const feature of props.features()) {
            if (isFeatureEnabled(feature)) {
                items.push({ label: feature.title, kind: "feature" });
            }
        }

        for (const command of SLASH_HINTS) {
            items.push({ label: command, kind: "cmd" });
        }

        return items;
    });

    return (
        <div class="flex min-h-0 flex-1 overflow-y-auto">
            <div class="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:px-8 md:py-10">
                {/* Shape-First Band 1: stat-led Masthead & Live Telemetry Strip */}
                <section aria-labelledby="workbench-title" class="flex flex-col gap-5">
                    <div class="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
                        <div class="min-w-0">
                            <p class="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">
                                PI POCKET · LOCAL WORKBENCH
                            </p>
                            <h2
                                id="workbench-title"
                                class="mt-2 text-2xl font-semibold leading-[1.1] tracking-tight text-text md:text-4xl"
                            >
                                Coding agent workbench
                            </h2>
                            <p class="mt-2 max-w-xl text-sm leading-relaxed text-muted">
                                Self-hosted sessions, live streaming runs, and isolated worktrees in
                                one local workspace.
                            </p>
                        </div>
                        <div class="inline-flex shrink-0 items-center gap-2 self-start rounded-full border border-border bg-surface px-3 py-1.5 text-xs text-muted md:self-auto">
                            <span class={`h-2 w-2 rounded-full ${wsDotClass()}`} />
                            <span class="font-medium text-text">{wsLabel()}</span>
                        </div>
                    </div>

                    <Show when={props.wsStatus() === "closed"}>
                        <div
                            role="status"
                            class="flex items-start gap-2.5 rounded-xl border border-warning/50 bg-surface px-4 py-3 text-xs text-text"
                        >
                            <WifiOff class="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                            <p class="leading-relaxed text-muted">
                                Live sync is offline right now. Local session controls remain
                                available and updates will catch up once reconnected.
                            </p>
                        </div>
                    </Show>

                    <div class="grid grid-cols-2 gap-3 md:grid-cols-4">
                        <button
                            type="button"
                            class="group flex min-h-11 flex-col items-start justify-between rounded-xl border border-border bg-surface p-4 text-left transition hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                            onClick={props.onOpenQuickSwitch}
                        >
                            <span class="text-[11px] font-semibold uppercase tracking-wide text-muted">
                                Active sessions
                            </span>
                            <span class="mt-2 font-sans text-3xl font-semibold tracking-tight text-text tabular-nums">
                                {activeSessions().length}
                            </span>
                            <span class="mt-1 text-xs text-muted">{archivedCount()} archived</span>
                        </button>

                        <button
                            type="button"
                            class="group flex min-h-11 flex-col items-start justify-between rounded-xl border border-border bg-surface p-4 text-left transition hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                            onClick={props.onOpenRunningBoard}
                        >
                            <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted">
                                <Show when={props.runningCount() > 0}>
                                    <span class="h-2 w-2 animate-pulse rounded-full bg-accent motion-reduce:animate-none" />
                                </Show>
                                Running now
                            </span>
                            <span class="mt-2 font-sans text-3xl font-semibold tracking-tight text-text tabular-nums">
                                {props.runningCount()}
                            </span>
                            <span class="mt-1 text-xs text-muted">
                                {props.runningCount() > 0 ? "View running board" : "Idle"}
                            </span>
                        </button>

                        <div
                            class={`flex min-h-11 flex-col items-start justify-between rounded-xl border p-4 ${
                                props.pendingApprovalCount() > 0
                                    ? "border-warning/60 bg-surface"
                                    : "border-border bg-surface"
                            }`}
                        >
                            <span
                                class={`inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide ${
                                    props.pendingApprovalCount() > 0 ? "text-warning" : "text-muted"
                                }`}
                            >
                                <Show when={props.pendingApprovalCount() > 0}>
                                    <ShieldAlert class="h-3.5 w-3.5" />
                                </Show>
                                Approvals
                            </span>
                            <span
                                class={`mt-2 font-sans text-3xl font-semibold tracking-tight tabular-nums ${
                                    props.pendingApprovalCount() > 0 ? "text-warning" : "text-text"
                                }`}
                            >
                                {props.pendingApprovalCount()}
                            </span>
                            <span class="mt-1 text-xs text-muted">
                                {props.pendingApprovalCount() > 0 ? "Action required" : "All clear"}
                            </span>
                        </div>

                        <div class="flex min-h-11 flex-col items-start justify-between rounded-xl border border-border bg-surface p-4">
                            <span class="text-[11px] font-semibold uppercase tracking-wide text-muted">
                                Sync stream
                            </span>
                            <span class="mt-2 font-mono text-2xl font-semibold tracking-tight text-text tabular-nums md:text-3xl">
                                seq {props.lastSeq()}
                            </span>
                            <span class="mt-1 text-xs text-muted">{wsLabel()}</span>
                        </div>
                    </div>
                </section>

                {/* Shape-First Band 2: bento Asymmetric Command Grid */}
                <section
                    aria-label="Workbench overview"
                    class="grid grid-cols-1 gap-4 md:grid-cols-12"
                >
                    {/* Primary Launch Tile */}
                    <article class="flex flex-col justify-between rounded-xl border border-border bg-surface p-5 md:col-span-7">
                        <div>
                            <div class="flex items-center gap-2 text-xs font-medium text-muted">
                                <Sparkles class="h-4 w-4 text-accent" />
                                <span>Start a conversation</span>
                            </div>
                            <h3 class="mt-2 text-lg font-semibold tracking-tight text-text">
                                Launch a focused session
                            </h3>

                            <div class="mt-3 rounded-lg border border-border bg-bg px-3 py-2.5">
                                <p class="text-[11px] font-semibold uppercase tracking-wide text-muted">
                                    Default model
                                </p>
                                <Show
                                    when={modelSummary()}
                                    fallback={
                                        <div class="mt-1 flex flex-wrap items-center justify-between gap-2">
                                            <p class="text-sm text-muted">
                                                No default model configured yet.
                                            </p>
                                            <button
                                                type="button"
                                                class="inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-xs font-medium text-accent underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                                onClick={props.onOpenSettings}
                                            >
                                                Open Settings
                                                <ArrowUpRight class="h-3.5 w-3.5" />
                                            </button>
                                        </div>
                                    }
                                >
                                    {(label) => (
                                        <p class="mt-1 truncate font-mono text-sm text-text">
                                            {label()}
                                        </p>
                                    )}
                                </Show>
                            </div>

                            <Show when={props.createError()}>
                                <p
                                    role="alert"
                                    class="mt-3 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
                                >
                                    {props.createError()}
                                </p>
                            </Show>
                        </div>

                        <div class="mt-5 flex flex-wrap items-center gap-2">
                            <Button
                                variant="primary"
                                class="gap-1.5"
                                disabled={props.creating()}
                                onClick={() => props.onCreateSession("New session")}
                            >
                                <Show
                                    when={!props.creating()}
                                    fallback={<Loader2 class="h-4 w-4 animate-spin" />}
                                >
                                    <Plus class="h-4 w-4" />
                                </Show>
                                New session
                            </Button>
                            <Button
                                variant="secondary"
                                class="gap-1.5"
                                onClick={props.onOpenQuickSwitch}
                            >
                                <Search class="h-4 w-4" />
                                Quick switch
                            </Button>
                            <Button
                                variant="ghost"
                                class="gap-1.5 md:hidden"
                                onClick={props.onOpenSidebar}
                            >
                                <Menu class="h-4 w-4" />
                                Sessions
                            </Button>
                        </div>
                    </article>

                    {/* Recent Sessions Tile */}
                    <article class="flex flex-col rounded-xl border border-border bg-surface p-5 md:col-span-5">
                        <div class="flex items-center justify-between gap-2">
                            <h3 class="text-sm font-semibold text-text">Recent sessions</h3>
                            <span class="text-xs text-muted tabular-nums">
                                {recentSessions().length} shown
                            </span>
                        </div>
                        <Show
                            when={recentSessions().length > 0}
                            fallback={
                                <div class="mt-4 flex flex-1 flex-col items-center justify-center rounded-lg border border-dashed border-border bg-bg px-4 py-6 text-center">
                                    <p class="text-sm font-medium text-text">
                                        No active sessions yet
                                    </p>
                                    <p class="mt-1 text-xs text-muted">
                                        Start a new session to open your first transcript and
                                        worktree.
                                    </p>
                                </div>
                            }
                        >
                            <ul class="mt-3 space-y-1.5">
                                <For each={recentSessions()}>
                                    {(session) => {
                                        const isRunning = () =>
                                            props.runningMap()[session.id] !== undefined;
                                        const isUnread = () => props.unread().has(session.id);

                                        return (
                                            <li>
                                                <button
                                                    type="button"
                                                    class="flex min-h-11 w-full items-center gap-2 rounded-lg border border-transparent px-3 py-2 text-left transition hover:border-border hover:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                                    onClick={() =>
                                                        props.onSelectSession(session.id)
                                                    }
                                                >
                                                    <span class="min-w-0 flex-1">
                                                        <span class="flex items-center gap-1.5">
                                                            <Show when={isUnread()}>
                                                                <span
                                                                    class="h-2 w-2 shrink-0 rounded-full bg-accent"
                                                                    aria-label="Unread"
                                                                />
                                                            </Show>
                                                            <Show when={isRunning()}>
                                                                <Loader2
                                                                    class="h-3.5 w-3.5 shrink-0 animate-spin text-accent"
                                                                    aria-label="Running"
                                                                />
                                                            </Show>
                                                            <span class="truncate text-sm font-medium text-text">
                                                                {session.title}
                                                            </span>
                                                        </span>
                                                        <span class="mt-0.5 block truncate font-mono text-[11px] text-muted">
                                                            {session.cwd}
                                                        </span>
                                                    </span>
                                                    <ArrowUpRight class="h-4 w-4 shrink-0 text-muted" />
                                                </button>
                                            </li>
                                        );
                                    }}
                                </For>
                            </ul>
                        </Show>
                    </article>

                    {/* Built-in Capabilities Tile */}
                    <article class="flex flex-col rounded-xl border border-border bg-surface p-5 md:col-span-8">
                        <div class="flex items-center justify-between gap-3">
                            <div class="flex items-center gap-2">
                                <Layers class="h-4 w-4 text-muted" />
                                <h3 class="text-sm font-semibold text-text">
                                    Built-in capabilities
                                </h3>
                            </div>
                            <Button
                                variant="ghost"
                                class="gap-1.5 text-xs"
                                onClick={props.onOpenSettings}
                            >
                                <Settings class="h-3.5 w-3.5" />
                                Configure
                            </Button>
                        </div>

                        <Show
                            when={props.features().length > 0}
                            fallback={
                                <div class="mt-4 rounded-lg border border-dashed border-border bg-bg px-4 py-6 text-center text-xs text-muted">
                                    No optional built-in features registered.
                                </div>
                            }
                        >
                            <div class="mt-3 grid grid-cols-1 gap-2 md:grid-cols-2">
                                <For each={props.features()}>
                                    {(feature) => {
                                        const on = () => isFeatureEnabled(feature);

                                        return (
                                            <div class="rounded-lg border border-border bg-bg px-3 py-2.5">
                                                <div class="flex items-center justify-between gap-2">
                                                    <span class="truncate text-sm font-medium text-text">
                                                        {feature.title}
                                                    </span>
                                                    <span
                                                        class={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                                                            on()
                                                                ? "border-success/40 bg-surface-subtle text-success"
                                                                : "border-border bg-surface text-muted"
                                                        }`}
                                                    >
                                                        {on() ? "✓" : "(off)"}
                                                    </span>
                                                </div>
                                                <p class="mt-1 line-clamp-2 text-xs leading-relaxed text-muted">
                                                    {feature.description}
                                                </p>
                                            </div>
                                        );
                                    }}
                                </For>
                            </div>
                        </Show>
                    </article>

                    {/* Command Rhythm Tile */}
                    <article class="flex flex-col justify-between rounded-xl border border-border bg-surface p-5 md:col-span-4">
                        <div>
                            <div class="flex items-center gap-2">
                                <Command class="h-4 w-4 text-muted" />
                                <h3 class="text-sm font-semibold text-text">Command rhythm</h3>
                            </div>
                            <dl class="mt-3 space-y-2.5 text-xs">
                                <div class="flex items-center justify-between gap-2">
                                    <dt class="text-muted">Quick switch</dt>
                                    <dd>
                                        <kbd class="rounded border border-border bg-bg px-1.5 py-0.5 font-mono text-[11px] text-text">
                                            Ctrl/⌘ K
                                        </kbd>
                                    </dd>
                                </div>
                                <div class="flex items-center justify-between gap-2">
                                    <dt class="text-muted">Slash commands</dt>
                                    <dd>
                                        <kbd class="rounded border border-border bg-bg px-1.5 py-0.5 font-mono text-[11px] text-text">
                                            /
                                        </kbd>
                                    </dd>
                                </div>
                                <div class="flex items-center justify-between gap-2">
                                    <dt class="text-muted">Multiline prompt</dt>
                                    <dd>
                                        <kbd class="rounded border border-border bg-bg px-1.5 py-0.5 font-mono text-[11px] text-text">
                                            Shift+Enter
                                        </kbd>
                                    </dd>
                                </div>
                            </dl>
                        </div>

                        <div class="mt-4 flex flex-col gap-2">
                            <Button
                                variant="secondary"
                                class="w-full justify-start gap-2 text-xs"
                                onClick={props.onOpenRunningBoard}
                            >
                                <Activity class="h-4 w-4" />
                                Running board
                            </Button>
                            <Button
                                variant="ghost"
                                class="w-full justify-start gap-2 text-xs"
                                onClick={props.onOpenSettings}
                            >
                                <Settings class="h-4 w-4" />
                                Settings
                            </Button>
                        </div>
                    </article>
                </section>

                {/* Shape-First Band 3: marquee Live Capability & Command Ribbon */}
                <section
                    aria-label="Active capabilities and commands"
                    class="overflow-hidden rounded-xl border border-border bg-surface-subtle/60 py-2.5"
                >
                    <div class="flex w-max animate-[pocket-marquee_32s_linear_infinite] items-center hover:[animation-play-state:paused] focus-within:[animation-play-state:paused] motion-reduce:animate-none">
                        <div class="flex shrink-0 items-center gap-6 pr-6">
                            <For each={marqueeItems()}>
                                {(item) => (
                                    <span class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-muted">
                                        <Show
                                            when={item.kind === "cmd"}
                                            fallback={
                                                <Show
                                                    when={item.kind === "feature"}
                                                    fallback={
                                                        <Zap class="h-3.5 w-3.5 text-accent" />
                                                    }
                                                >
                                                    <span class="h-1.5 w-1.5 rounded-full bg-success" />
                                                </Show>
                                            }
                                        >
                                            <Terminal class="h-3.5 w-3.5 text-muted" />
                                        </Show>
                                        <span
                                            class={
                                                item.kind === "cmd"
                                                    ? "font-mono text-text"
                                                    : "font-medium text-text"
                                            }
                                        >
                                            {item.label}
                                        </span>
                                    </span>
                                )}
                            </For>
                        </div>
                        <div class="flex shrink-0 items-center gap-6 pr-6" aria-hidden="true">
                            <For each={marqueeItems()}>
                                {(item) => (
                                    <span class="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs text-muted">
                                        <Show
                                            when={item.kind === "cmd"}
                                            fallback={
                                                <Show
                                                    when={item.kind === "feature"}
                                                    fallback={
                                                        <Zap class="h-3.5 w-3.5 text-accent" />
                                                    }
                                                >
                                                    <span class="h-1.5 w-1.5 rounded-full bg-success" />
                                                </Show>
                                            }
                                        >
                                            <Terminal class="h-3.5 w-3.5 text-muted" />
                                        </Show>
                                        <span
                                            class={
                                                item.kind === "cmd"
                                                    ? "font-mono text-text"
                                                    : "font-medium text-text"
                                            }
                                        >
                                            {item.label}
                                        </span>
                                    </span>
                                )}
                            </For>
                        </div>
                    </div>
                </section>
            </div>
        </div>
    );
}
