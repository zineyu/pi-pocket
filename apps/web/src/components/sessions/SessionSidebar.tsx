import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Dialog } from "@kobalte/core/dialog";
import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Session } from "@pi-pocket/shared";
import {
    Archive,
    Inbox,
    Loader2,
    MessageSquare,
    MoreHorizontal,
    Pencil,
    Plus,
    Search,
    Trash2,
    X,
} from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { removeSession, upsertSession } from "../../lib/cache";
import { describeError } from "@pi-pocket/shared";
import type { WsStatus } from "../../lib/ws";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";

const DAY_MS = 24 * 60 * 60 * 1000;
const BUCKET_ORDER = ["今天", "昨天", "最近 7 天", "更早"] as const;

type SessionTab = "active" | "archived";

export interface SessionSidebarProps {
    sessions: Session[];
    selectedId: string | null;
    unread: () => ReadonlySet<string>;
    running: () => Readonly<Record<string, unknown>>;
    wsStatus: () => WsStatus;
    lastSeq: () => number;
    creating: boolean;
    createError: () => string | null;
    onSelect: (id: string) => void;
    onCreate: (title: string) => void;
    onDeleted: (id: string) => void;
    onClose?: () => void;
}

function bucketFor(timestamp: number, now: Date): string {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();

    if (timestamp >= startOfToday) {
        return "今天";
    }

    if (timestamp >= startOfToday - DAY_MS) {
        return "昨天";
    }

    if (timestamp >= startOfToday - 7 * DAY_MS) {
        return "最近 7 天";
    }

    return "更早";
}

export function SessionSidebar(props: SessionSidebarProps) {
    const queryClient = useQueryClient();
    const [search, setSearch] = createSignal("");
    const [tab, setTab] = createSignal<SessionTab>("active");
    const [newTitle, setNewTitle] = createSignal("");
    const [renameTarget, setRenameTarget] = createSignal<Session | null>(null);
    const [renameTitle, setRenameTitle] = createSignal("");
    const [deleting, setDeleting] = createSignal<Session | null>(null);
    const [error, setError] = createSignal<string | null>(null);

    const renameSession = createMutation(() => ({
        mutationFn: async (input: { id: string; title: string }) =>
            unwrap<Session>(
                await api.sessions[":id"].$patch({
                    param: { id: input.id },
                    json: { title: input.title },
                }),
            ),
        onSuccess(updated) {
            upsertSession(queryClient, updated);
            setRenameTarget(null);
            setError(null);
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const archiveSession = createMutation(() => ({
        mutationFn: async (input: { id: string; archived: boolean }) =>
            unwrap<Session>(
                await api.sessions[":id"].$patch({
                    param: { id: input.id },
                    json: { archived: input.archived },
                }),
            ),
        onSuccess(updated) {
            upsertSession(queryClient, updated);
            setError(null);
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const deleteSession = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<{ ok: true }>(await api.sessions[":id"].$delete({ param: { id } })),
        onSuccess(_data, id) {
            removeSession(queryClient, id);
            setDeleting(null);
            setError(null);
            props.onDeleted(id);
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const activeCount = createMemo(
        () => props.sessions.filter((session) => !session.archived).length,
    );
    const archivedCount = createMemo(
        () => props.sessions.filter((session) => session.archived).length,
    );

    const groups = createMemo(() => {
        const query = search().trim().toLowerCase();
        const archived = tab() === "archived";
        const now = new Date();
        const buckets = new Map<string, Session[]>();

        for (const session of props.sessions) {
            if (session.archived !== archived) {
                continue;
            }

            if (
                query &&
                !session.title.toLowerCase().includes(query) &&
                !session.cwd.toLowerCase().includes(query)
            ) {
                continue;
            }

            const label = bucketFor(session.updatedAt, now);
            const bucket = buckets.get(label) ?? [];

            bucket.push(session);
            buckets.set(label, bucket);
        }

        const result: { label: string; items: Session[] }[] = [];

        for (const label of BUCKET_ORDER) {
            const items = buckets.get(label);

            if (!items || items.length === 0) {
                continue;
            }

            result.push({
                label,
                items: items.sort((left, right) => right.updatedAt - left.updatedAt),
            });
        }

        return result;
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
            return "animate-pulse bg-warning";
        }

        return "bg-danger";
    };

    const submitNew = (event: SubmitEvent) => {
        event.preventDefault();
        const title = newTitle().trim();

        if (!title) {
            return;
        }

        props.onCreate(title);
        setNewTitle("");
    };

    const openRename = (session: Session) => {
        setRenameTarget(session);
        setRenameTitle(session.title);
    };

    const submitRename = () => {
        const target = renameTarget();
        const title = renameTitle().trim();

        if (!target || !title) {
            return;
        }

        renameSession.mutate({ id: target.id, title });
    };

    return (
        <div class="flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden">
            <header class="flex h-12 shrink-0 items-center justify-between px-3">
                <div class="flex items-center gap-2">
                    <span class="inline-flex h-6 w-6 items-center justify-center rounded-xs bg-accent text-xs font-bold text-accent-text shadow-card">
                        π
                    </span>
                    <h1 class="text-sm font-semibold tracking-tight text-text">Pi Pocket</h1>
                </div>
                <Show when={props.onClose}>
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        class="active:scale-95 md:hidden"
                        aria-label="关闭会话列表"
                        title="关闭会话列表"
                        onClick={() => props.onClose?.()}
                    >
                        <X class="h-4 w-4 shrink-0" />
                    </Button>
                </Show>
            </header>

            <form class="px-3 py-2" onSubmit={submitNew}>
                <div class="flex items-center gap-1.5">
                    <input
                        class="h-8 min-w-0 flex-1 rounded-control border border-border bg-surface px-2.5 text-xs text-text shadow-card placeholder:text-muted"
                        placeholder="新建会话…"
                        aria-label="新会话标题"
                        value={newTitle()}
                        onInput={(event) => setNewTitle(event.currentTarget.value)}
                    />
                    <Button
                        type="submit"
                        variant="primary"
                        size="icon"
                        class="active:scale-95"
                        aria-label="新建"
                        title="新建会话"
                        disabled={props.creating || newTitle().trim().length === 0}
                    >
                        <Show
                            when={!props.creating}
                            fallback={
                                <Loader2 class="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none" />
                            }
                        >
                            <Plus class="h-4 w-4 shrink-0" />
                        </Show>
                    </Button>
                </div>
                <Show when={props.createError()}>
                    <p role="alert" class="mt-1.5 text-[11px] text-danger">
                        {props.createError()}
                    </p>
                </Show>
            </form>

            <div class="space-y-2 border-b border-border-subtle px-3 pb-2.5">
                <div class="group relative">
                    <Search class="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted transition-colors group-focus-within:text-text" />
                    <input
                        type="search"
                        class={`h-8 w-full rounded-control border border-border-subtle bg-surface-subtle/60 pl-8 text-xs text-text placeholder:text-muted focus:bg-surface ${
                            search().length > 0 ? "pr-7" : "pr-2.5"
                        }`}
                        placeholder="筛选…"
                        aria-label="搜索会话"
                        value={search()}
                        onInput={(event) => setSearch(event.currentTarget.value)}
                    />
                    <Show when={search().length > 0}>
                        <button
                            type="button"
                            class="absolute top-1/2 right-1 inline-flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-xs text-muted transition hover:text-text"
                            aria-label="清除搜索"
                            title="清除搜索"
                            onClick={() => setSearch("")}
                        >
                            <X class="h-3 w-3" />
                        </button>
                    </Show>
                </div>
                <div
                    role="tablist"
                    aria-label="会话筛选"
                    class="grid grid-cols-2 gap-0.5 rounded-control bg-surface-subtle p-0.5"
                >
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab() === "active"}
                        aria-label="活跃会话"
                        title="活跃会话"
                        class={`inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-xs px-2 text-[11.5px] font-medium transition ${
                            tab() === "active"
                                ? "bg-surface text-text shadow-card"
                                : "text-muted hover:text-text"
                        }`}
                        onClick={() => setTab("active")}
                    >
                        <MessageSquare class="h-3.5 w-3.5" />
                        <span class="font-mono tabular-nums">{activeCount()}</span>
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab() === "archived"}
                        aria-label="已归档会话"
                        title="已归档会话"
                        class={`inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-xs px-2 text-[11.5px] font-medium transition ${
                            tab() === "archived"
                                ? "bg-surface text-text shadow-card"
                                : "text-muted hover:text-text"
                        }`}
                        onClick={() => setTab("archived")}
                    >
                        <Archive class="h-3.5 w-3.5" />
                        <span class="font-mono tabular-nums">{archivedCount()}</span>
                    </button>
                </div>
            </div>

            <nav class="min-h-0 flex-1 overflow-y-auto px-2 py-2" aria-label="会话列表">
                <Show when={error()}>
                    <p
                        role="alert"
                        class="mb-2 rounded-control border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-xs text-danger"
                    >
                        {error()}
                    </p>
                </Show>
                <Show
                    when={groups().length > 0}
                    fallback={
                        <div class="flex flex-col items-center justify-center px-3 py-10 text-center">
                            <span class="pp-breathe inline-flex h-9 w-9 items-center justify-center rounded-full bg-surface-subtle text-muted motion-reduce:animate-none">
                                <Show when={search().trim()} fallback={<Inbox class="h-4 w-4" />}>
                                    <Search class="h-4 w-4" />
                                </Show>
                            </span>
                            <p class="mt-2.5 text-[11.5px] text-muted">
                                {search().trim()
                                    ? "无匹配项"
                                    : tab() === "archived"
                                      ? "暂无归档"
                                      : "暂无会话"}
                            </p>
                        </div>
                    }
                >
                    <For each={groups()}>
                        {(group) => (
                            <section class="mb-3">
                                <h2 class="px-2 py-1 text-[11px] font-medium text-muted/80">
                                    {group.label}
                                </h2>
                                <ul class="space-y-0.5">
                                    <For each={group.items}>
                                        {(session) => {
                                            const selected = () => props.selectedId === session.id;
                                            const isRunning = () =>
                                                props.running()[session.id] !== undefined;
                                            const isUnread = () => props.unread().has(session.id);

                                            return (
                                                <li
                                                    class={`group flex items-center gap-0.5 rounded-control pr-1 transition ${
                                                        selected()
                                                            ? "bg-surface shadow-card ring-1 ring-border-subtle"
                                                            : "hover:bg-surface-subtle/80"
                                                    }`}
                                                >
                                                    <button
                                                        type="button"
                                                        class={`min-w-0 flex-1 cursor-pointer rounded-control px-2 py-1.5 text-left transition ${
                                                            selected()
                                                                ? "font-medium text-text"
                                                                : "text-text/85 hover:text-text"
                                                        }`}
                                                        aria-current={
                                                            selected() ? "page" : undefined
                                                        }
                                                        onClick={() => props.onSelect(session.id)}
                                                    >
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
                                                            <span class="truncate text-sm">
                                                                {session.title}
                                                            </span>
                                                        </span>
                                                        <span class="mt-0.5 block truncate font-mono text-[10.5px] text-muted">
                                                            {session.cwd}
                                                        </span>
                                                    </button>
                                                    <DropdownMenu>
                                                        <DropdownMenu.Trigger
                                                            as="button"
                                                            type="button"
                                                            class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-xs text-muted transition hover:bg-surface-subtle hover:text-text focus:opacity-100 data-[expanded]:bg-surface-subtle data-[expanded]:opacity-100 md:opacity-0 md:group-hover:opacity-100"
                                                            aria-label={`${session.title} 的操作`}
                                                        >
                                                            <MoreHorizontal class="h-3.5 w-3.5" />
                                                        </DropdownMenu.Trigger>
                                                        <DropdownMenu.Portal>
                                                            <DropdownMenu.Content class="z-50 min-w-36 rounded-card border border-border bg-surface-elevated p-1 shadow-elevated">
                                                                <DropdownMenu.Item
                                                                    class="flex min-h-8 cursor-pointer items-center gap-2 rounded-control px-2.5 py-1 text-xs text-text hover:bg-surface-subtle focus:bg-surface-subtle"
                                                                    onSelect={() =>
                                                                        openRename(session)
                                                                    }
                                                                >
                                                                    <Pencil class="h-3.5 w-3.5 text-muted" />
                                                                    重命名
                                                                </DropdownMenu.Item>
                                                                <DropdownMenu.Item
                                                                    class="flex min-h-8 cursor-pointer items-center gap-2 rounded-control px-2.5 py-1 text-xs text-text hover:bg-surface-subtle focus:bg-surface-subtle"
                                                                    onSelect={() =>
                                                                        archiveSession.mutate({
                                                                            id: session.id,
                                                                            archived:
                                                                                !session.archived,
                                                                        })
                                                                    }
                                                                >
                                                                    <Archive class="h-3.5 w-3.5 text-muted" />
                                                                    {session.archived
                                                                        ? "取消归档"
                                                                        : "归档"}
                                                                </DropdownMenu.Item>
                                                                <DropdownMenu.Item
                                                                    class="flex min-h-8 cursor-pointer items-center gap-2 rounded-control px-2.5 py-1 text-xs text-danger hover:bg-danger-soft focus:bg-danger-soft"
                                                                    onSelect={() =>
                                                                        setDeleting(session)
                                                                    }
                                                                >
                                                                    <Trash2 class="h-3.5 w-3.5" />
                                                                    删除
                                                                </DropdownMenu.Item>
                                                            </DropdownMenu.Content>
                                                        </DropdownMenu.Portal>
                                                    </DropdownMenu>
                                                </li>
                                            );
                                        }}
                                    </For>
                                </ul>
                            </section>
                        )}
                    </For>
                </Show>
            </nav>

            <footer class="flex h-9 shrink-0 items-center justify-between border-t border-border-subtle px-3 text-[11px] text-muted">
                <span class="inline-flex items-center gap-2">
                    <span class="pp-live-dot" aria-hidden="true">
                        <Show when={props.wsStatus() === "open"}>
                            <span
                                class={`pp-live-dot-ring motion-reduce:animate-none ${wsDotClass()}`}
                            />
                        </Show>
                        <span class={`pp-live-dot-core ${wsDotClass()}`} />
                    </span>
                    <span class="text-[10.5px]">{wsLabel()}</span>
                </span>
                <span class="font-mono text-[10.5px] tabular-nums">seq {props.lastSeq()}</span>
            </footer>

            <Dialog
                open={renameTarget() !== null}
                onOpenChange={(open) => {
                    if (!open) {
                        setRenameTarget(null);
                    }
                }}
            >
                <Dialog.Portal>
                    <Dialog.Overlay class="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
                    <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                        <Dialog.Content class="w-full max-w-sm rounded-panel border border-border bg-surface-elevated p-5 shadow-elevated">
                            <form
                                onSubmit={(event) => {
                                    event.preventDefault();
                                    submitRename();
                                }}
                            >
                                <Dialog.Title class="text-sm font-semibold text-text">
                                    重命名会话
                                </Dialog.Title>
                                <input
                                    class="mt-3 h-9 w-full rounded-control border border-border bg-bg px-3 text-sm text-text"
                                    value={renameTitle()}
                                    aria-label="会话标题"
                                    onInput={(event) => setRenameTitle(event.currentTarget.value)}
                                />
                                <div class="mt-4 flex justify-end gap-2">
                                    <Button
                                        type="button"
                                        variant="secondary"
                                        onClick={() => setRenameTarget(null)}
                                    >
                                        取消
                                    </Button>
                                    <Button
                                        type="submit"
                                        variant="primary"
                                        disabled={
                                            renameSession.isPending ||
                                            renameTitle().trim().length === 0
                                        }
                                    >
                                        保存
                                    </Button>
                                </div>
                            </form>
                        </Dialog.Content>
                    </div>
                </Dialog.Portal>
            </Dialog>

            <ConfirmDialog
                open={deleting() !== null}
                title="删除会话？"
                description={`将从本地数据库永久删除“${deleting()?.title ?? ""}”，此操作无法撤销。`}
                confirmLabel="删除"
                danger
                onCancel={() => setDeleting(null)}
                onConfirm={() => {
                    const target = deleting();

                    if (target) {
                        deleteSession.mutate(target.id);
                    }
                }}
            />
        </div>
    );
}
