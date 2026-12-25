import { Dialog } from "@kobalte/core/dialog";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { Session } from "@pi-pocket/shared";
import { Archive, CornerDownLeft, Search } from "lucide-solid";

export interface QuickSwitcherProps {
    open: boolean;
    sessions: Session[];
    selectedId: string | null;
    onOpenChange: (open: boolean) => void;
    onSelect: (id: string) => void;
}

export function QuickSwitcher(props: QuickSwitcherProps) {
    const [query, setQuery] = createSignal("");
    const [activeIndex, setActiveIndex] = createSignal(0);
    let input: HTMLInputElement | undefined;

    const filtered = createMemo(() => {
        const needle = query().trim().toLowerCase();

        return props.sessions
            .filter((session) => {
                if (!needle) {
                    return true;
                }

                return (
                    session.title.toLowerCase().includes(needle) ||
                    session.cwd.toLowerCase().includes(needle)
                );
            })
            .sort((left, right) => {
                if (left.archived !== right.archived) {
                    return left.archived ? 1 : -1;
                }

                return right.updatedAt - left.updatedAt;
            });
    });

    createEffect(() => {
        if (!props.open) {
            return;
        }

        setQuery("");
        setActiveIndex(0);
        queueMicrotask(() => input?.focus());
    });

    createEffect(() => {
        void query();
        setActiveIndex(0);
    });

    const choose = (id: string) => {
        props.onSelect(id);
        props.onOpenChange(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === "ArrowDown") {
            event.preventDefault();

            const count = filtered().length;

            if (count === 0) {
                return;
            }

            setActiveIndex((index) => Math.min(count - 1, index + 1));

            return;
        }

        if (event.key === "ArrowUp") {
            event.preventDefault();
            setActiveIndex((index) => Math.max(0, index - 1));

            return;
        }

        if (event.key === "Enter") {
            event.preventDefault();
            const selected = filtered()[activeIndex()];

            if (selected) {
                choose(selected.id);
            }
        }
    };

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-black/45" />
                <div class="fixed inset-0 z-50 flex items-start justify-center p-4 pt-[12vh]">
                    <Dialog.Content class="w-full max-w-lg overflow-hidden rounded-xl border border-border bg-surface shadow-2xl">
                        <Dialog.Title class="sr-only">Quick session switcher</Dialog.Title>
                        <Dialog.Description class="sr-only">
                            Search sessions and press Enter to open one.
                        </Dialog.Description>
                        <div class="flex items-center gap-2 border-b border-border px-3 py-2.5">
                            <Search class="h-4 w-4 shrink-0 text-muted" />
                            <input
                                ref={(el) => {
                                    input = el;
                                }}
                                class="min-w-0 flex-1 bg-transparent text-sm text-text outline-none placeholder:text-muted"
                                placeholder="Jump to a session…"
                                aria-label="Search sessions"
                                value={query()}
                                onInput={(event) => setQuery(event.currentTarget.value)}
                                onKeyDown={handleKeyDown}
                            />
                        </div>
                        <div class="max-h-80 overflow-y-auto p-1.5">
                            <Show
                                when={filtered().length > 0}
                                fallback={
                                    <p class="px-3 py-6 text-center text-sm text-muted">
                                        No matching sessions.
                                    </p>
                                }
                            >
                                <ul role="listbox" aria-label="Sessions">
                                    <For each={filtered()}>
                                        {(session, index) => (
                                            <li>
                                                <button
                                                    type="button"
                                                    role="option"
                                                    aria-selected={activeIndex() === index()}
                                                    data-current={
                                                        props.selectedId === session.id
                                                            ? "true"
                                                            : undefined
                                                    }
                                                    class={`flex min-h-11 w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm transition focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring ${
                                                        activeIndex() === index()
                                                            ? "bg-surface-subtle text-text"
                                                            : "text-muted hover:bg-surface-subtle hover:text-text"
                                                    }`}
                                                    onMouseEnter={() => setActiveIndex(index())}
                                                    onClick={() => choose(session.id)}
                                                >
                                                    <span class="min-w-0 flex-1">
                                                        <span class="block truncate font-medium">
                                                            {session.title}
                                                        </span>
                                                        <span class="block truncate text-xs text-muted">
                                                            {session.cwd}
                                                        </span>
                                                    </span>
                                                    <Show when={session.archived}>
                                                        <span class="inline-flex shrink-0 items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted">
                                                            <Archive class="h-3 w-3" />
                                                            Archived
                                                        </span>
                                                    </Show>
                                                    <Show
                                                        when={
                                                            filtered()[activeIndex()]?.id ===
                                                            session.id
                                                        }
                                                    >
                                                        <CornerDownLeft class="h-3.5 w-3.5 shrink-0 text-muted" />
                                                    </Show>
                                                </button>
                                            </li>
                                        )}
                                    </For>
                                </ul>
                            </Show>
                        </div>
                        <div class="flex items-center justify-between border-t border-border bg-surface-subtle/50 px-4 py-2 text-[11px] text-muted">
                            <span>↑↓ navigate</span>
                            <span>Enter open · Esc close</span>
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
