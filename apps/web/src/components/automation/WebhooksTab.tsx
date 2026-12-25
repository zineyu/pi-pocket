import { createMutation, createQuery, useQueryClient } from "@tanstack/solid-query";
import { createSignal, For, Show } from "solid-js";
import { describeError, type Webhook, type WebhookWithToken } from "@pi-pocket/shared";
import { Eye, Link2, Plus, RotateCw, Trash2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { Button } from "../ui/Button";

const INPUT_CLASS = "w-full rounded-md border border-border bg-bg px-2.5 py-1.5 text-xs text-text";

export interface WebhooksTabProps {
    sessionId: string;
    open: boolean;
    onError: (message: string | null) => void;
}

export function WebhooksTab(props: WebhooksTabProps) {
    const queryClient = useQueryClient();
    const [hookName, setHookName] = createSignal("");
    const [hookInstructions, setHookInstructions] = createSignal("");
    const [revealedToken, setRevealedToken] = createSignal<{
        id: string;
        token: string;
    } | null>(null);

    const webhooksQuery = createQuery(() => ({
        queryKey: queryKeys.webhooks(props.sessionId),
        queryFn: async () =>
            unwrap<Webhook[]>(
                await api.sessions[":id"].webhooks.$get({ param: { id: props.sessionId } }),
            ),
        enabled: props.open,
    }));

    const invalidate = () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.webhooks(props.sessionId) });
    };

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
            props.onError(null);
            setHookName("");
            setHookInstructions("");
            setRevealedToken({ id: webhook.id, token: webhook.token });
            invalidate();
        },
        onError(mutationError) {
            props.onError(describeError(mutationError));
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
            props.onError(null);

            if (result && typeof result === "object" && "token" in result) {
                const rotated = result as WebhookWithToken;

                setRevealedToken({ id: rotated.id, token: rotated.token });
            }

            invalidate();
        },
        onError(mutationError) {
            props.onError(describeError(mutationError));
        },
    }));

    return (
        <>
            <Show when={revealedToken()}>
                {(revealed) => (
                    <div class="mb-3 rounded-md border border-accent/50 bg-accent/10 p-2.5 text-xs">
                        <p class="font-medium text-text">Webhook 密钥（仅显示一次）</p>
                        <p class="mt-1 break-all font-mono text-[11px] text-text">
                            /hooks/{revealed().id}/{revealed().token}
                        </p>
                        <p class="mt-1 text-muted">请立即保存该令牌，轮换后旧令牌将立即失效。</p>
                    </div>
                )}
            </Show>
            <div class="mb-3 space-y-2 rounded-md border border-border bg-bg p-2.5">
                <div class="flex items-center gap-1.5 text-xs font-medium text-text">
                    <Link2 class="h-3.5 w-3.5" />
                    新建 Webhook
                </div>
                <input
                    value={hookName()}
                    onInput={(event) => setHookName(event.currentTarget.value)}
                    placeholder="名称"
                    class={INPUT_CLASS}
                />
                <textarea
                    value={hookInstructions()}
                    onInput={(event) => setHookInstructions(event.currentTarget.value)}
                    rows={2}
                    placeholder="载荷处理说明"
                    class={INPUT_CLASS}
                />
                <Button
                    variant="primary"
                    class="gap-1 px-2 py-1 text-xs"
                    disabled={hookName().trim().length === 0 || createWebhook.isPending}
                    onClick={() => createWebhook.mutate()}
                >
                    <Plus class="h-3.5 w-3.5" />
                    添加 Webhook
                </Button>
            </div>

            <Show
                when={(webhooksQuery.data?.length ?? 0) > 0}
                fallback={<p class="text-xs text-muted">暂无 Webhook。</p>}
            >
                <For each={webhooksQuery.data ?? []}>
                    {(webhook) => (
                        <div class="mb-2 rounded-md border border-border bg-bg p-2.5">
                            <div class="flex items-start justify-between gap-2">
                                <div class="min-w-0">
                                    <p class="truncate text-xs text-text">{webhook.name}</p>
                                    <p class="mt-0.5 text-[11px] text-muted">
                                        {webhook.enabled ? "已启用" : "已禁用"}
                                        {webhook.instructions ? ` · ${webhook.instructions}` : ""}
                                    </p>
                                </div>
                                <div class="flex shrink-0 gap-1">
                                    <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label={
                                            webhook.enabled ? "禁用 Webhook" : "启用 Webhook"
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
                                        size="icon-sm"
                                        aria-label="轮换 Webhook 密钥"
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
                                        size="icon-sm"
                                        class="text-danger"
                                        aria-label="移除 Webhook"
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
        </>
    );
}
