import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import type { Bootstrap, Session, ThemeId } from "@pi-pocket/shared";
import { SettingsDialog } from "./components/settings/SettingsDialog";
import { Button } from "./components/ui/Button";
import { ConfirmDialog } from "./components/ui/ConfirmDialog";
import { api, unwrap } from "./lib/api";
import { createSyncClient } from "./lib/sync";

export function App() {
    const queryClient = useQueryClient();
    const [selectedId, setSelectedId] = createSignal<string | null>(null);
    const [newTitle, setNewTitle] = createSignal("");
    const [deleting, setDeleting] = createSignal<Session | null>(null);
    const [settingsOpen, setSettingsOpen] = createSignal(false);

    const bootstrap = createQuery(() => ({
        queryKey: ["bootstrap"],
        queryFn: async () => unwrap<Bootstrap>(await api.bootstrap.$get()),
    }));

    const ws = createSyncClient({
        queryClient,
        onEvent(event) {
            if (event.type === "settings.updated") {
                queryClient.setQueryData<Bootstrap>(["bootstrap"], (prev) =>
                    prev ? { ...prev, settings: event.settings, latestSeq: event.seq } : prev,
                );
            } else if (event.type === "session.created") {
                queryClient.setQueryData<Bootstrap>(["bootstrap"], (prev) => {
                    if (!prev) {
                        return prev;
                    }

                    const exists = prev.sessions.some((s) => s.id === event.session.id);

                    return {
                        ...prev,
                        latestSeq: event.seq,
                        sessions: exists ? prev.sessions : [event.session, ...prev.sessions],
                    };
                });
            } else if (event.type === "session.updated") {
                queryClient.setQueryData<Bootstrap>(["bootstrap"], (prev) =>
                    prev
                        ? {
                              ...prev,
                              latestSeq: event.seq,
                              sessions: prev.sessions.map((s) =>
                                  s.id === event.session.id ? event.session : s,
                              ),
                          }
                        : prev,
                );
            } else if (event.type === "session.deleted") {
                queryClient.setQueryData<Bootstrap>(["bootstrap"], (prev) =>
                    prev
                        ? {
                              ...prev,
                              latestSeq: event.seq,
                              sessions: prev.sessions.filter((s) => s.id !== event.id),
                          }
                        : prev,
                );

                if (selectedId() === event.id) {
                    setSelectedId(null);
                }
            }
        },
    });

    const theme = createMemo<ThemeId>(() => bootstrap.data?.settings.theme ?? "pocket");
    const sessions = createMemo<Session[]>(() => bootstrap.data?.sessions ?? []);
    const activeSession = createMemo<Session | undefined>(() =>
        sessions().find((session) => session.id === selectedId()),
    );

    createEffect(() => {
        document.documentElement.dataset.theme = theme();
    });

    const createSession = createMutation(() => ({
        mutationFn: async (title: string) =>
            unwrap<Session>(await api.sessions.$post({ json: { title, cwd: "." } })),
        onSuccess(created) {
            setNewTitle("");
            setSelectedId(created.id);
        },
    }));

    const deleteSession = createMutation(() => ({
        mutationFn: async (id: string) =>
            unwrap<{ ok: true }>(await api.sessions[":id"].$delete({ param: { id } })),
        onSuccess() {
            setDeleting(null);
        },
    }));

    const submitNewSession = (event: SubmitEvent) => {
        event.preventDefault();
        const trimmed = newTitle().trim();

        if (!trimmed) {
            return;
        }

        createSession.mutate(trimmed);
    };

    return (
        <div class="flex h-full flex-col bg-bg text-text md:flex-row">
            <aside class="flex w-full shrink-0 flex-col border-b border-border bg-surface md:w-72 md:border-r md:border-b-0">
                <header class="flex items-center justify-between border-b border-border px-4 py-3">
                    <div>
                        <h1 class="text-sm font-semibold">Pi Pocket v2</h1>
                        <p class="text-xs text-muted">
                            WS: {ws.status()} · seq {ws.lastSeq()}
                        </p>
                    </div>
                    <Button variant="ghost" onClick={() => setSettingsOpen(true)}>
                        Settings
                    </Button>
                </header>

                <form class="flex gap-2 border-b border-border p-3" onSubmit={submitNewSession}>
                    <input
                        class="min-w-0 flex-1 rounded-md border border-border bg-bg px-2.5 py-1.5 text-sm text-text outline-none focus:border-accent"
                        placeholder="New session title"
                        value={newTitle()}
                        onInput={(e) => setNewTitle(e.currentTarget.value)}
                    />
                    <Button type="submit" variant="primary" disabled={createSession.isPending}>
                        New
                    </Button>
                </form>

                <nav class="flex-1 overflow-y-auto p-2">
                    <Show
                        when={sessions().length > 0}
                        fallback={<p class="px-2 py-4 text-xs text-muted">No sessions yet.</p>}
                    >
                        <ul class="space-y-1">
                            <For each={sessions()}>
                                {(session) => (
                                    <li class="flex items-center gap-1">
                                        <button
                                            type="button"
                                            class={`min-w-0 flex-1 truncate rounded-md px-2.5 py-2 text-left text-sm transition ${
                                                selectedId() === session.id
                                                    ? "bg-surface-subtle font-medium text-text"
                                                    : "text-muted hover:bg-surface-subtle hover:text-text"
                                            }`}
                                            onClick={() => setSelectedId(session.id)}
                                        >
                                            {session.title}
                                        </button>
                                        <Button
                                            variant="ghost"
                                            class="px-2 py-1 text-xs"
                                            onClick={() => setDeleting(session)}
                                        >
                                            Delete
                                        </Button>
                                    </li>
                                )}
                            </For>
                        </ul>
                    </Show>
                </nav>
            </aside>

            <main class="flex flex-1 flex-col p-6">
                <Show
                    when={activeSession()}
                    fallback={
                        <div class="m-auto max-w-md text-center">
                            <h2 class="text-lg font-semibold">v2 Scaffold Ready</h2>
                            <p class="mt-2 text-sm text-muted">
                                Hono 5 + node:sqlite WAL + WebSocket seq replay + SolidJS 1.9 +
                                Tailwind v4 + Kobalte. Create or select a session to verify live
                                sync.
                            </p>
                            <div class="mt-5 flex flex-wrap justify-center gap-2">
                                <For each={bootstrap.data?.features ?? []}>
                                    {(feature) => (
                                        <span class="rounded-full border border-border bg-surface px-2.5 py-1 text-xs text-muted">
                                            {feature.title}
                                            {(bootstrap.data?.settings.features[feature.id] ??
                                            feature.enabled)
                                                ? " ✓"
                                                : " (off)"}
                                        </span>
                                    )}
                                </For>
                            </div>
                        </div>
                    }
                >
                    {(session) => (
                        <div class="max-w-2xl space-y-3">
                            <h2 class="text-xl font-semibold">{session().title}</h2>
                            <p class="text-sm text-muted">ID: {session().id}</p>
                            <p class="text-sm text-muted">CWD: {session().cwd}</p>
                            <p class="rounded-md border border-border bg-surface p-4 text-sm text-muted">
                                Agent loop, transcript streaming, and composer arrive in tickets
                                04–06.
                            </p>
                        </div>
                    )}
                </Show>
            </main>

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
