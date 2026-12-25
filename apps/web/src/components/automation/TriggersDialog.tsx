import { Dialog } from "@kobalte/core/dialog";
import { Tabs } from "@kobalte/core/tabs";
import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import type { Schedule, Watch, Webhook, WebhookWithToken } from "@pi-pocket/shared";
import { Clock, Eye, Link2, Loader2, Pause, Play, Plus, RotateCw, Trash2, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "@pi-pocket/shared";
import { Button } from "../ui/Button";

export interface TriggersDialogProps {
    sessionId: string;
}

const INPUT_CLASS = "w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text";

export function TriggersDialog(props: TriggersDialogProps) {
    const queryClient = useQueryClient();
    const [open, setOpen] = createSignal(false);
    const [scheduleCron, setScheduleCron] = createSignal("");
    const [schedulePrompt, setSchedulePrompt] = createSignal("");
    const [hookName, setHookName] = createSignal("");
    const [hookInstructions, setHookInstructions] = createSignal("");
    const [watchKind, setWatchKind] = createSignal<"pr" | "repo">("pr");
    const [watchRepo, setWatchRepo] = createSignal("");
    const [watchNumber, setWatchNumber] = createSignal("");
    const [watchEvents, setWatchEvents] = createSignal("issues,prs,ci,releases,mentions");
    const [watchInstructions, setWatchInstructions] = createSignal("");
    const [revealedToken, setRevealedToken] = createSignal<{
        id: string;
        token: string;
    } | null>(null);
    const [error, setError] = createSignal<string | null>(null);

    const schedulesQuery = createQuery(() => ({
        queryKey: ["schedules", props.sessionId],
        queryFn: async () =>
            unwrap<Schedule[]>(
                await api.sessions[":id"].schedules.$get({ param: { id: props.sessionId } }),
            ),
        enabled: open(),
    }));

    const webhooksQuery = createQuery(() => ({
        queryKey: ["webhooks", props.sessionId],
        queryFn: async () =>
            unwrap<Webhook[]>(
                await api.sessions[":id"].webhooks.$get({ param: { id: props.sessionId } }),
            ),
        enabled: open(),
    }));

    const watchesQuery = createQuery(() => ({
        queryKey: ["watches", props.sessionId],
        queryFn: async () =>
            unwrap<Watch[]>(
                await api.sessions[":id"].watches.$get({ param: { id: props.sessionId } }),
            ),
        enabled: open(),
    }));

    const invalidate = (kind: "schedules" | "webhooks" | "watches") => {
        void queryClient.invalidateQueries({ queryKey: [kind, props.sessionId] });
    };

    const createSchedule = createMutation(() => ({
        mutationFn: async () =>
            unwrap<Schedule>(
                await api.sessions[":id"].schedules.$post({
                    param: { id: props.sessionId },
                    json: {
                        cronOrAt: scheduleCron().trim(),
                        prompt: schedulePrompt().trim(),
                    },
                }),
            ),
        onSuccess() {
            setError(null);
            setScheduleCron("");
            setSchedulePrompt("");
            invalidate("schedules");
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const scheduleAction = createMutation(() => ({
        mutationFn: async (input: { id: string; action: "pause" | "resume" | "delete" }) => {
            if (input.action === "delete") {
                return unwrap(
                    await api.schedules[":id"].$delete({
                        param: { id: input.id },
                    }),
                );
            }

            return unwrap(
                await api.schedules[":id"][input.action].$post({
                    param: { id: input.id },
                }),
            );
        },
        onSuccess() {
            setError(null);
            invalidate("schedules");
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const createWebhook = createMutation(() => ({
        mutationFn: async () =>
            unwrap<WebhookWithToken>(
                await api.sessions[":id"].webhooks.$post({
                    param: { id: props.sessionId },
                    json: {
                        name: hookName().trim(),
                        instructions: hookInstructions(),
                    },
                }),
            ),
        onSuccess(webhook) {
            setError(null);
            setHookName("");
            setHookInstructions("");
            setRevealedToken({ id: webhook.id, token: webhook.token });
            invalidate("webhooks");
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const webhookAction = createMutation(() => ({
        mutationFn: async (input: {
            id: string;
            action: "rotate" | "delete" | "toggle";
            enabled?: boolean;
        }) => {
            if (input.action === "rotate") {
                return unwrap<WebhookWithToken>(
                    await api.webhooks[":id"]["rotate-secret"].$post({
                        param: { id: input.id },
                    }),
                );
            }

            if (input.action === "delete") {
                return unwrap(
                    await api.webhooks[":id"].$delete({
                        param: { id: input.id },
                    }),
                );
            }

            return unwrap(
                await api.webhooks[":id"].$patch({
                    param: { id: input.id },
                    json: { enabled: input.enabled },
                }),
            );
        },
        onSuccess(result) {
            setError(null);

            if (result && typeof result === "object" && "token" in result) {
                const rotated = result as WebhookWithToken;

                setRevealedToken({ id: rotated.id, token: rotated.token });
            }

            invalidate("webhooks");
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const createWatch = createMutation(() => ({
        mutationFn: async () => {
            const kind = watchKind();
            const target =
                kind === "pr"
                    ? { number: Number(watchNumber()) }
                    : {
                          events: watchEvents()
                              .split(",")
                              .map((event) => event.trim())
                              .filter((event) => event.length > 0),
                      };

            return unwrap<Watch>(
                await api.sessions[":id"].watches.$post({
                    param: { id: props.sessionId },
                    json: {
                        kind,
                        repo: watchRepo().trim(),
                        target,
                        instructions: watchInstructions(),
                    },
                }),
            );
        },
        onSuccess() {
            setError(null);
            setWatchRepo("");
            setWatchNumber("");
            setWatchInstructions("");
            invalidate("watches");
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const watchAction = createMutation(() => ({
        mutationFn: async (input: { id: string; action: "poll" | "delete" }) => {
            if (input.action === "poll") {
                return unwrap(
                    await api.watches[":id"].poll.$post({
                        param: { id: input.id },
                    }),
                );
            }

            return unwrap(
                await api.watches[":id"].$delete({
                    param: { id: input.id },
                }),
            );
        },
        onSuccess() {
            setError(null);
            invalidate("watches");
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    return (
        <>
            <Button
                variant="ghost"
                class="gap-1 px-1.5 py-1 text-xs"
                aria-label="Triggers"
                onClick={() => setOpen(true)}
            >
                <Clock class="h-3.5 w-3.5" />
                Triggers
            </Button>
            <Dialog
                open={open()}
                onOpenChange={(next) => {
                    setOpen(next);

                    if (!next) {
                        setError(null);
                    }
                }}
            >
                <Dialog.Portal>
                    <Dialog.Overlay class="fixed inset-0 z-40 bg-black/45" />
                    <Dialog.Content class="fixed inset-x-4 top-16 z-50 flex max-h-[80vh] flex-col rounded-lg border border-border bg-surface shadow-xl md:inset-x-auto md:right-6 md:w-[min(34rem,calc(100vw-3rem))]">
                        <div class="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
                            <div>
                                <Dialog.Title class="text-sm font-semibold text-text">
                                    Triggers
                                </Dialog.Title>
                                <Dialog.Description class="mt-0.5 text-xs text-muted">
                                    Schedules, incoming webhooks and GitHub watches for this
                                    session.
                                </Dialog.Description>
                            </div>
                            <Dialog.CloseButton
                                class="rounded p-1 text-muted hover:bg-bg hover:text-text"
                                aria-label="Close triggers"
                            >
                                <X class="h-4 w-4" />
                            </Dialog.CloseButton>
                        </div>

                        <Show when={error()}>
                            <p
                                role="alert"
                                class="mx-4 mt-3 rounded-md border border-danger/40 bg-danger/10 px-2 py-1.5 text-xs text-danger"
                            >
                                {error()}
                            </p>
                        </Show>

                        <Tabs defaultValue="schedules" class="flex min-h-0 flex-1 flex-col">
                            <Tabs.List class="flex gap-1 border-b border-border px-4 pt-2">
                                <Tabs.Trigger
                                    value="schedules"
                                    class="rounded-t-md px-2.5 py-1.5 text-xs text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                                >
                                    Schedules
                                </Tabs.Trigger>
                                <Tabs.Trigger
                                    value="webhooks"
                                    class="rounded-t-md px-2.5 py-1.5 text-xs text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                                >
                                    Webhooks
                                </Tabs.Trigger>
                                <Tabs.Trigger
                                    value="watches"
                                    class="rounded-t-md px-2.5 py-1.5 text-xs text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                                >
                                    Watches
                                </Tabs.Trigger>
                            </Tabs.List>

                            <div class="min-h-0 flex-1 overflow-y-auto p-4">
                                <Tabs.Content value="schedules">
                                    <div class="mb-3 space-y-2 rounded-md border border-border bg-bg p-2.5">
                                        <div class="flex items-center gap-1.5 text-xs font-medium text-text">
                                            <Clock class="h-3.5 w-3.5" />
                                            New schedule
                                        </div>
                                        <input
                                            value={scheduleCron()}
                                            onInput={(event) =>
                                                setScheduleCron(event.currentTarget.value)
                                            }
                                            placeholder="in 30m, 0 9 * * *, or an ISO time"
                                            class={INPUT_CLASS}
                                        />
                                        <textarea
                                            value={schedulePrompt()}
                                            onInput={(event) =>
                                                setSchedulePrompt(event.currentTarget.value)
                                            }
                                            rows={2}
                                            placeholder="Prompt to send when the schedule fires"
                                            class={INPUT_CLASS}
                                        />
                                        <Button
                                            variant="primary"
                                            class="gap-1 px-2 py-1 text-xs"
                                            disabled={
                                                scheduleCron().trim().length === 0 ||
                                                schedulePrompt().trim().length === 0 ||
                                                createSchedule.isPending
                                            }
                                            onClick={() => createSchedule.mutate()}
                                        >
                                            <Plus class="h-3.5 w-3.5" />
                                            Add schedule
                                        </Button>
                                    </div>

                                    <Show
                                        when={(schedulesQuery.data?.length ?? 0) > 0}
                                        fallback={
                                            <p class="text-xs text-muted">No schedules yet.</p>
                                        }
                                    >
                                        <For each={schedulesQuery.data ?? []}>
                                            {(schedule) => (
                                                <div class="mb-2 rounded-md border border-border bg-bg p-2.5">
                                                    <div class="flex items-start justify-between gap-2">
                                                        <div class="min-w-0">
                                                            <p class="truncate text-xs text-text">
                                                                {schedule.prompt}
                                                            </p>
                                                            <p class="mt-0.5 font-mono text-[11px] text-muted">
                                                                {schedule.cronOrAt}
                                                                {schedule.paused ? " · paused" : ""}
                                                                {schedule.skippedCount > 0
                                                                    ? ` · skipped ${schedule.skippedCount}`
                                                                    : ""}
                                                            </p>
                                                        </div>
                                                        <div class="flex shrink-0 gap-1">
                                                            <Button
                                                                variant="ghost"
                                                                class="p-1"
                                                                aria-label={
                                                                    schedule.paused
                                                                        ? "Resume schedule"
                                                                        : "Pause schedule"
                                                                }
                                                                onClick={() =>
                                                                    scheduleAction.mutate({
                                                                        id: schedule.id,
                                                                        action: schedule.paused
                                                                            ? "resume"
                                                                            : "pause",
                                                                    })
                                                                }
                                                            >
                                                                <Show
                                                                    when={schedule.paused}
                                                                    fallback={
                                                                        <Pause class="h-3.5 w-3.5" />
                                                                    }
                                                                >
                                                                    <Play class="h-3.5 w-3.5" />
                                                                </Show>
                                                            </Button>
                                                            <Button
                                                                variant="ghost"
                                                                class="p-1 text-danger"
                                                                aria-label="Remove schedule"
                                                                onClick={() =>
                                                                    scheduleAction.mutate({
                                                                        id: schedule.id,
                                                                        action: "delete",
                                                                    })
                                                                }
                                                            >
                                                                <Trash2 class="h-3.5 w-3.5" />
                                                            </Button>
                                                        </div>
                                                    </div>
                                                </div>
                                            )}
                                        </For>
                                    </Show>
                                </Tabs.Content>

                                <Tabs.Content value="webhooks">
                                    <Show when={revealedToken()}>
                                        {(revealed) => (
                                            <div class="mb-3 rounded-md border border-accent/50 bg-accent/10 p-2.5 text-xs">
                                                <p class="font-medium text-text">
                                                    Webhook secret (shown once)
                                                </p>
                                                <p class="mt-1 break-all font-mono text-[11px] text-text">
                                                    /hooks/{revealed().id}/{revealed().token}
                                                </p>
                                                <p class="mt-1 text-muted">
                                                    Store this token now; rotating it invalidates
                                                    the previous one.
                                                </p>
                                            </div>
                                        )}
                                    </Show>
                                    <div class="mb-3 space-y-2 rounded-md border border-border bg-bg p-2.5">
                                        <div class="flex items-center gap-1.5 text-xs font-medium text-text">
                                            <Link2 class="h-3.5 w-3.5" />
                                            New webhook
                                        </div>
                                        <input
                                            value={hookName()}
                                            onInput={(event) =>
                                                setHookName(event.currentTarget.value)
                                            }
                                            placeholder="Name"
                                            class={INPUT_CLASS}
                                        />
                                        <textarea
                                            value={hookInstructions()}
                                            onInput={(event) =>
                                                setHookInstructions(event.currentTarget.value)
                                            }
                                            rows={2}
                                            placeholder="Instructions for handling payloads"
                                            class={INPUT_CLASS}
                                        />
                                        <Button
                                            variant="primary"
                                            class="gap-1 px-2 py-1 text-xs"
                                            disabled={
                                                hookName().trim().length === 0 ||
                                                createWebhook.isPending
                                            }
                                            onClick={() => createWebhook.mutate()}
                                        >
                                            <Plus class="h-3.5 w-3.5" />
                                            Add webhook
                                        </Button>
                                    </div>

                                    <Show
                                        when={(webhooksQuery.data?.length ?? 0) > 0}
                                        fallback={
                                            <p class="text-xs text-muted">No webhooks yet.</p>
                                        }
                                    >
                                        <For each={webhooksQuery.data ?? []}>
                                            {(webhook) => (
                                                <div class="mb-2 rounded-md border border-border bg-bg p-2.5">
                                                    <div class="flex items-start justify-between gap-2">
                                                        <div class="min-w-0">
                                                            <p class="truncate text-xs text-text">
                                                                {webhook.name}
                                                            </p>
                                                            <p class="mt-0.5 text-[11px] text-muted">
                                                                {webhook.enabled
                                                                    ? "enabled"
                                                                    : "disabled"}
                                                                {webhook.instructions
                                                                    ? ` · ${webhook.instructions}`
                                                                    : ""}
                                                            </p>
                                                        </div>
                                                        <div class="flex shrink-0 gap-1">
                                                            <Button
                                                                variant="ghost"
                                                                class="p-1"
                                                                aria-label={
                                                                    webhook.enabled
                                                                        ? "Disable webhook"
                                                                        : "Enable webhook"
                                                                }
                                                                onClick={() =>
                                                                    webhookAction.mutate({
                                                                        id: webhook.id,
                                                                        action: "toggle",
                                                                        enabled: !webhook.enabled,
                                                                    })
                                                                }
                                                            >
                                                                <Eye class="h-3.5 w-3.5" />
                                                            </Button>
                                                            <Button
                                                                variant="ghost"
                                                                class="p-1"
                                                                aria-label="Rotate webhook secret"
                                                                onClick={() =>
                                                                    webhookAction.mutate({
                                                                        id: webhook.id,
                                                                        action: "rotate",
                                                                    })
                                                                }
                                                            >
                                                                <RotateCw class="h-3.5 w-3.5" />
                                                            </Button>
                                                            <Button
                                                                variant="ghost"
                                                                class="p-1 text-danger"
                                                                aria-label="Remove webhook"
                                                                onClick={() =>
                                                                    webhookAction.mutate({
                                                                        id: webhook.id,
                                                                        action: "delete",
                                                                    })
                                                                }
                                                            >
                                                                <Trash2 class="h-3.5 w-3.5" />
                                                            </Button>
                                                        </div>
                                                    </div>
                                                </div>
                                            )}
                                        </For>
                                    </Show>
                                </Tabs.Content>

                                <Tabs.Content value="watches">
                                    <div class="mb-3 space-y-2 rounded-md border border-border bg-bg p-2.5">
                                        <div class="flex items-center gap-1.5 text-xs font-medium text-text">
                                            <Eye class="h-3.5 w-3.5" />
                                            New GitHub watch
                                        </div>
                                        <div class="flex gap-2">
                                            <select
                                                value={watchKind()}
                                                onChange={(event) =>
                                                    setWatchKind(
                                                        event.currentTarget.value === "repo"
                                                            ? "repo"
                                                            : "pr",
                                                    )
                                                }
                                                class={INPUT_CLASS}
                                                aria-label="Watch kind"
                                            >
                                                <option value="pr">Pull request</option>
                                                <option value="repo">Repository</option>
                                            </select>
                                            <input
                                                value={watchRepo()}
                                                onInput={(event) =>
                                                    setWatchRepo(event.currentTarget.value)
                                                }
                                                placeholder="owner/repo"
                                                class={INPUT_CLASS}
                                            />
                                        </div>
                                        <Show
                                            when={watchKind() === "pr"}
                                            fallback={
                                                <input
                                                    value={watchEvents()}
                                                    onInput={(event) =>
                                                        setWatchEvents(event.currentTarget.value)
                                                    }
                                                    placeholder="events: issues,prs,ci,releases,mentions"
                                                    class={INPUT_CLASS}
                                                />
                                            }
                                        >
                                            <input
                                                value={watchNumber()}
                                                onInput={(event) =>
                                                    setWatchNumber(event.currentTarget.value)
                                                }
                                                type="number"
                                                min={1}
                                                placeholder="PR number"
                                                class={INPUT_CLASS}
                                            />
                                        </Show>
                                        <textarea
                                            value={watchInstructions()}
                                            onInput={(event) =>
                                                setWatchInstructions(event.currentTarget.value)
                                            }
                                            rows={2}
                                            placeholder="Instructions"
                                            class={INPUT_CLASS}
                                        />
                                        <Button
                                            variant="primary"
                                            class="gap-1 px-2 py-1 text-xs"
                                            disabled={
                                                watchRepo().trim().length === 0 ||
                                                (watchKind() === "pr" &&
                                                    watchNumber().trim().length === 0) ||
                                                createWatch.isPending
                                            }
                                            onClick={() => createWatch.mutate()}
                                        >
                                            <Plus class="h-3.5 w-3.5" />
                                            Add watch
                                        </Button>
                                    </div>

                                    <Show
                                        when={(watchesQuery.data?.length ?? 0) > 0}
                                        fallback={<p class="text-xs text-muted">No watches yet.</p>}
                                    >
                                        <For each={watchesQuery.data ?? []}>
                                            {(watch) => (
                                                <div class="mb-2 rounded-md border border-border bg-bg p-2.5">
                                                    <div class="flex items-start justify-between gap-2">
                                                        <div class="min-w-0">
                                                            <p class="truncate text-xs text-text">
                                                                {watch.kind} · {watch.repo}
                                                            </p>
                                                            <p class="mt-0.5 truncate font-mono text-[11px] text-muted">
                                                                {JSON.stringify(watch.target)}
                                                            </p>
                                                        </div>
                                                        <div class="flex shrink-0 gap-1">
                                                            <Button
                                                                variant="ghost"
                                                                class="p-1"
                                                                aria-label="Poll watch now"
                                                                disabled={watchAction.isPending}
                                                                onClick={() =>
                                                                    watchAction.mutate({
                                                                        id: watch.id,
                                                                        action: "poll",
                                                                    })
                                                                }
                                                            >
                                                                <Show
                                                                    when={!watchAction.isPending}
                                                                    fallback={
                                                                        <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                                                    }
                                                                >
                                                                    <Play class="h-3.5 w-3.5" />
                                                                </Show>
                                                            </Button>
                                                            <Button
                                                                variant="ghost"
                                                                class="p-1 text-danger"
                                                                aria-label="Remove watch"
                                                                onClick={() =>
                                                                    watchAction.mutate({
                                                                        id: watch.id,
                                                                        action: "delete",
                                                                    })
                                                                }
                                                            >
                                                                <Trash2 class="h-3.5 w-3.5" />
                                                            </Button>
                                                        </div>
                                                    </div>
                                                </div>
                                            )}
                                        </For>
                                    </Show>
                                </Tabs.Content>
                            </div>
                        </Tabs>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog>
        </>
    );
}
