import { DropdownMenu } from "@kobalte/core/dropdown-menu";
import { Dialog } from "@kobalte/core/dialog";
import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { Session } from "@pi-pocket/shared";
import { Archive, Loader2, MoreHorizontal, Pencil, Plus, Search, Trash2, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { removeSession, upsertSession } from "../../lib/cache";
import { describeError } from "../../lib/errors";
import type { WsStatus } from "../../lib/ws";
import { Button } from "../ui/Button";
import { ConfirmDialog } from "../ui/ConfirmDialog";

const DAY_MS = 24 * 60 * 60 * 1000;
const BUCKET_ORDER = ["Today", "Yesterday", "Previous 7 days", "Older"] as const;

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
        return "Today";
    }

    if (timestamp >= startOfToday - DAY_MS) {
        return "Yesterday";
    }

    if (timestamp >= startOfToday - 7 * DAY_MS) {
        return "Previous 7 days";
    }

    return "Older";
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
        <div class="flex h-full min-h-0 flex-col">
            <header class="flex items-center justify-between border-b border-border px-4 py-3">
                <div>
                    <h1 class="text-sm font-semibold">Pi Pocket</h1>
                    <p class="text-xs text-muted">Coding agent workbench</p>
                </div>
                <Show when={props.onClose}>
                    <Button
                        variant="ghost"
                        class="px-2 py-1 md:hidden"
                        aria-label="Close sessions"
                        onClick={() => props.onClose?.()}
                    >
                        <X class="h-4 w-4" />
                    </Button>
                </Show>
            </header>

            <form class="border-b border-border p-3" onSubmit={submitNew}>
                <div class="flex gap-2">
                    <input
                        class="min-h-11 min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-text placeholder:text-muted focus:border-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                        placeholder="New session title"
                        aria-label="New session title"
                        value={newTitle()}
                        onInput={(event) => setNewTitle(event.currentTarget.value)}
                    />
                    <Button
                        type="submit"
                        variant="primary"
                        class="gap-1 px-2.5"
                        disabled={props.creating || newTitle().trim().length === 0}
                    >
                        <Plus class="h-4 w-4" />
                        New
                    </Button>
                </div>
                <Show when={props.createError()}>
                    <p role="alert" class="mt-2 text-xs text-danger">
                        {props.createError()}
                    </p>
                </Show>
            </form>

            <div class="border-b border-border px-3 py-2.5">
                <div class="relative">
                    <Search class="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
                    <input
                        type="search"
                        class={`min-h-11 w-full rounded-md border border-border bg-bg py-1.5 pl-8 text-sm text-text placeholder:text-muted focus:border-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${
                            search().length > 0 ? "pr-11" : "pr-2.5"
                        }`}
                        placeholder="Search sessions"
                        aria-label="Search sessions"
                        value={search()}
                        onInput={(event) => setSearch(event.currentTarget.value)}
                    />
                    <Show when={search().length > 0}>
                        <button
                            type="button"
                            class="absolute top-1/2 right-0 inline-flex min-h-11 min-w-11 -translate-y-1/2 items-center justify-center rounded-md text-muted transition hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                            aria-label="Clear search"
                            onClick={() => setSearch("")}
                        >
                            <X class="h-4 w-4" />
                        </button>
                    </Show>
                </div>
                <div
                    role="tablist"
                    aria-label="Session filter"
                    class="mt-2 grid grid-cols-2 gap-0.5 rounded-md bg-surface-subtle p-0.5"
                >
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab() === "active"}
                        class={`min-h-11 rounded px-2 py-1 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${
                            tab() === "active"
                                ? "bg-surface text-text shadow-sm"
                                : "text-muted hover:text-text"
                        }`}
                        onClick={() => setTab("active")}
                    >
                        Active ({activeCount()})
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab() === "archived"}
                        class={`min-h-11 rounded px-2 py-1 text-xs font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring ${
                            tab() === "archived"
                                ? "bg-surface text-text shadow-sm"
                                : "text-muted hover:text-text"
                        }`}
                        onClick={() => setTab("archived")}
                    >
                        Archived ({archivedCount()})
                    </button>
                </div>
            </div>

            <nav class="min-h-0 flex-1 overflow-y-auto p-2" aria-label="Sessions">
                <Show when={error()}>
                    <p
                        role="alert"
                        class="mb-2 rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-xs text-danger"
                    >
                        {error()}
                    </p>
                </Show>
                <Show
                    when={groups().length > 0}
                    fallback={
                        <p class="px-2 py-4 text-xs text-muted">
                            {search().trim()
                                ? "No sessions match your search."
                                : tab() === "archived"
                                  ? "No archived sessions."
                                  : "No sessions yet."}
                        </p>
                    }
                >
                    <For each={groups()}>
                        {(group) => (
                            <section class="mb-3">
                                <h2 class="px-2 py-1 text-[11px] font-semibold uppercase tracking-wide text-muted">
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
                                                    class={`flex items-center gap-0.5 rounded-md pr-0.5 ${
                                                        selected()
                                                            ? "bg-surface-subtle"
                                                            : "hover:bg-surface-subtle"
                                                    }`}
                                                >
                                                    <button
                                                        type="button"
                                                        class={`min-w-0 flex-1 rounded-md px-2.5 py-2 text-left transition ${
                                                            selected()
                                                                ? "font-medium text-text"
                                                                : "text-muted hover:text-text"
                                                        }`}
                                                        aria-current={
                                                            selected() ? "page" : undefined
                                                        }
                                                        onClick={() => props.onSelect(session.id)}
                                                    >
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
                                                            <span class="truncate text-sm">
                                                                {session.title}
                                                            </span>
                                                        </span>
                                                        <span class="mt-0.5 block truncate text-xs text-muted">
                                                            {session.cwd}
                                                        </span>
                                                    </button>
                                                    <DropdownMenu>
                                                        <DropdownMenu.Trigger
                                                            as="button"
                                                            type="button"
                                                            class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-muted hover:bg-bg hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring data-[expanded]:bg-bg"
                                                            aria-label={`Actions for ${session.title}`}
                                                        >
                                                            <MoreHorizontal class="h-4 w-4" />
                                                        </DropdownMenu.Trigger>
                                                        <DropdownMenu.Portal>
                                                            <DropdownMenu.Content class="z-50 min-w-40 rounded-lg border border-border bg-surface p-1 shadow-xl">
                                                                <DropdownMenu.Item
                                                                    class="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text hover:bg-surface-subtle focus:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                                                                    onSelect={() =>
                                                                        openRename(session)
                                                                    }
                                                                >
                                                                    <Pencil class="h-3.5 w-3.5" />
                                                                    Rename
                                                                </DropdownMenu.Item>
                                                                <DropdownMenu.Item
                                                                    class="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text hover:bg-surface-subtle focus:bg-surface-subtle focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                                                                    onSelect={() =>
                                                                        archiveSession.mutate({
                                                                            id: session.id,
                                                                            archived:
                                                                                !session.archived,
                                                                        })
                                                                    }
                                                                >
                                                                    <Archive class="h-3.5 w-3.5" />
                                                                    {session.archived
                                                                        ? "Unarchive"
                                                                        : "Archive"}
                                                                </DropdownMenu.Item>
                                                                <DropdownMenu.Item
                                                                    class="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-danger hover:bg-danger/10 focus:bg-danger/10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring"
                                                                    onSelect={() =>
                                                                        setDeleting(session)
                                                                    }
                                                                >
                                                                    <Trash2 class="h-3.5 w-3.5" />
                                                                    Delete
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

            <footer class="flex items-center justify-between border-t border-border px-4 py-2 text-[11px] text-muted">
                <span class="inline-flex items-center gap-1.5">
                    <span class={`h-2 w-2 rounded-full ${wsDotClass()}`} />
                    {wsLabel()}
                </span>
                <span>seq {props.lastSeq()}</span>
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
                    <Dialog.Overlay class="fixed inset-0 z-50 bg-black/45" />
                    <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                        <Dialog.Content class="w-full max-w-sm rounded-lg border border-border bg-surface p-5 shadow-xl">
                            <form
                                onSubmit={(event) => {
                                    event.preventDefault();
                                    submitRename();
                                }}
                            >
                                <Dialog.Title class="text-base font-semibold text-text">
                                    Rename session
                                </Dialog.Title>
                                <input
                                    class="mt-3 min-h-11 w-full rounded-md border border-border bg-bg px-3 py-2 text-sm text-text focus:border-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                    value={renameTitle()}
                                    aria-label="Session title"
                                    onInput={(event) => setRenameTitle(event.currentTarget.value)}
                                />
                                <div class="mt-5 flex justify-end gap-2">
                                    <Button
                                        type="button"
                                        variant="secondary"
                                        onClick={() => setRenameTarget(null)}
                                    >
                                        Cancel
                                    </Button>
                                    <Button
                                        type="submit"
                                        variant="primary"
                                        disabled={
                                            renameSession.isPending ||
                                            renameTitle().trim().length === 0
                                        }
                                    >
                                        Save
                                    </Button>
                                </div>
                            </form>
                        </Dialog.Content>
                    </div>
                </Dialog.Portal>
            </Dialog>

            <ConfirmDialog
                open={deleting() !== null}
                title="Delete session?"
                description={`Remove "${deleting()?.title ?? ""}" permanently from pocket.db?`}
                confirmLabel="Delete"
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
