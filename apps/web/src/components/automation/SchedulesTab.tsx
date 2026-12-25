import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import { describeError, type Schedule } from "@pi-pocket/shared";
import { Clock, Pause, Play, Plus, Trash2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { Button } from "../ui/Button";

const INPUT_CLASS = "w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text";

export interface SchedulesTabProps {
    sessionId: string;
    open: boolean;
    onError: (message: string | null) => void;
}

export function SchedulesTab(props: SchedulesTabProps) {
    const queryClient = useQueryClient();
    const [scheduleCron, setScheduleCron] = createSignal("");
    const [schedulePrompt, setSchedulePrompt] = createSignal("");

    const schedulesQuery = createQuery(() => ({
        queryKey: queryKeys.schedules(props.sessionId),
        queryFn: async () =>
            unwrap<Schedule[]>(
                await api.sessions[":id"].schedules.$get({ param: { id: props.sessionId } }),
            ),
        enabled: props.open,
    }));

    const invalidate = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.schedules(props.sessionId) });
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
            props.onError(null);
            setScheduleCron("");
            setSchedulePrompt("");
            invalidate();
        },
        onError(mutationError) {
            props.onError(describeError(mutationError));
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
            props.onError(null);
            invalidate();
        },
        onError(mutationError) {
            props.onError(describeError(mutationError));
        },
    }));

    return (
        <>
            <div class="mb-3 space-y-2 rounded-md border border-border bg-bg p-2.5">
                <div class="flex items-center gap-1.5 text-xs font-medium text-text">
                    <Clock class="h-3.5 w-3.5" />
                    新建定时任务
                </div>
                <input
                    value={scheduleCron()}
                    onInput={(event) => setScheduleCron(event.currentTarget.value)}
                    placeholder="in 30m、0 9 * * * 或 ISO 时间"
                    class={INPUT_CLASS}
                />
                <textarea
                    value={schedulePrompt()}
                    onInput={(event) => setSchedulePrompt(event.currentTarget.value)}
                    rows={2}
                    placeholder="触发时发送的提示词"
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
                    添加定时任务
                </Button>
            </div>

            <Show
                when={(schedulesQuery.data?.length ?? 0) > 0}
                fallback={<p class="text-xs text-muted">暂无定时任务。</p>}
            >
                <For each={schedulesQuery.data ?? []}>
                    {(schedule) => (
                        <div class="mb-2 rounded-md border border-border bg-bg p-2.5">
                            <div class="flex items-start justify-between gap-2">
                                <div class="min-w-0">
                                    <p class="truncate text-xs text-text">{schedule.prompt}</p>
                                    <p class="mt-0.5 font-mono text-[11px] text-muted">
                                        {schedule.cronOrAt}
                                        {schedule.paused ? " · 已暂停" : ""}
                                        {schedule.skippedCount > 0
                                            ? ` · 已跳过 ${schedule.skippedCount} 次`
                                            : ""}
                                    </p>
                                </div>
                                <div class="flex shrink-0 gap-1">
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label={
                                            schedule.paused ? "恢复定时任务" : "暂停定时任务"
                                        }
                                        onClick={() =>
                                            scheduleAction.mutate({
                                                id: schedule.id,
                                                action: schedule.paused ? "resume" : "pause",
                                            })
                                        }
                                    >
                                        <Show
                                            when={schedule.paused}
                                            fallback={<Pause class="h-3.5 w-3.5" />}
                                        >
                                            <Play class="h-3.5 w-3.5" />
                                        </Show>
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        class="text-danger"
                                        aria-label="移除定时任务"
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
        </>
    );
}
