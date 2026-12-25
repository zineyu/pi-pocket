import { Tabs } from "@kobalte/core/tabs";
import { createSignal, Show } from "solid-js";
import { Clock } from "lucide-solid";
import { AlertBanner } from "../ui/AlertBanner";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";
import { SchedulesTab } from "./SchedulesTab";
import { WatchesTab } from "./WatchesTab";
import { WebhooksTab } from "./WebhooksTab";

export interface TriggersDialogProps {
    sessionId: string;
}

export function TriggersDialog(props: TriggersDialogProps) {
    const [open, setOpen] = createSignal(false);
    const [error, setError] = createSignal<string | null>(null);

    return (
        <>
            <Button
                variant="ghost"
                class="gap-1 px-1.5 py-1 text-xs"
                aria-label="触发器"
                onClick={() => setOpen(true)}
            >
                <Clock class="h-3.5 w-3.5" />
                触发器
            </Button>
            <Modal
                open={open()}
                onOpenChange={(next) => {
                    setOpen(next);

                    if (!next) {
                        setError(null);
                    }
                }}
                title="触发器"
                description="管理当前会话的定时任务、Webhook 与 GitHub 监听。"
                closeLabel="关闭触发器"
                maxWidthClass="max-w-xl"
                bodyClass="flex min-h-0 flex-1 flex-col overflow-hidden"
            >
                <Show when={error()}>
                    <AlertBanner class="mx-4 mt-3">{error()}</AlertBanner>
                </Show>

                <Tabs defaultValue="schedules" class="flex min-h-0 flex-1 flex-col">
                    <Tabs.List class="flex gap-1 border-b border-border px-4 pt-2">
                        <Tabs.Trigger
                            value="schedules"
                            class="rounded-t-md px-2.5 py-1.5 text-xs text-muted data-[selected]:border-b-2 data-[selected]:border-accent data-[selected]:text-text"
                        >
                            定时任务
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
                            监听
                        </Tabs.Trigger>
                    </Tabs.List>

                    <div class="min-h-0 flex-1 overflow-y-auto p-4">
                        <Tabs.Content value="schedules">
                            <SchedulesTab
                                sessionId={props.sessionId}
                                open={open()}
                                onError={setError}
                            />
                        </Tabs.Content>

                        <Tabs.Content value="webhooks">
                            <WebhooksTab
                                sessionId={props.sessionId}
                                open={open()}
                                onError={setError}
                            />
                        </Tabs.Content>

                        <Tabs.Content value="watches">
                            <WatchesTab
                                sessionId={props.sessionId}
                                open={open()}
                                onError={setError}
                            />
                        </Tabs.Content>
                    </div>
                </Tabs>
            </Modal>
        </>
    );
}
