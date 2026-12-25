import { Popover } from "@kobalte/core/popover";
import { createQuery } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show } from "solid-js";
import { Loader2 } from "lucide-solid";
import {
    ThinkingLevelSchema,
    type ModelSpec,
    type ProviderInfo,
    type ThinkingLevel,
} from "@pi-pocket/shared";
import { api, unwrap } from "../../lib/api";
import { Button } from "../ui/Button";

export interface ModelPickerProps {
    id?: string;
    value: ModelSpec | null;
    active: boolean;
    disabled?: boolean;
    onChange: (next: ModelSpec) => void;
}

const THINKING_LEVELS = ThinkingLevelSchema.options;

export function ModelPicker(props: ModelPickerProps) {
    const [open, setOpen] = createSignal(false);
    const providers = createQuery(() => ({
        queryKey: ["providers"],
        queryFn: async () => unwrap<ProviderInfo[]>(await api.providers.$get()),
        enabled: props.active,
    }));
    const models = createMemo(() => {
        const list: {
            provider: string;
            providerName: string;
            modelId: string;
            modelName: string;
            reasoning: boolean;
        }[] = [];

        for (const provider of providers.data ?? []) {
            for (const model of provider.models) {
                list.push({
                    provider: provider.id,
                    providerName: provider.name,
                    modelId: model.id,
                    modelName: model.name,
                    reasoning: model.reasoning,
                });
            }
        }

        return list;
    });
    const current = createMemo(() =>
        models().find(
            (model) =>
                model.provider === props.value?.provider && model.modelId === props.value?.modelId,
        ),
    );
    const currentThinking = createMemo<ThinkingLevel>(() => {
        const parsed = ThinkingLevelSchema.safeParse(props.value?.thinkingLevel);

        return parsed.success ? parsed.data : "off";
    });

    const choose = (provider: string, modelId: string, thinking: ThinkingLevel) => {
        props.onChange({ provider, modelId, thinkingLevel: thinking });
    };

    const label = () => {
        if (props.value === null) {
            return "Select model";
        }

        const match = current();
        const name = match
            ? `${match.providerName} / ${match.modelName}`
            : `${props.value.provider} / ${props.value.modelId}`;
        const thinking = currentThinking();

        return thinking === "off" ? name : `${name} · ${thinking}`;
    };

    return (
        <Popover open={open()} onOpenChange={setOpen}>
            <Popover.Trigger
                as="button"
                id={props.id}
                type="button"
                class="flex min-h-11 w-full items-center justify-between gap-2 rounded-md border border-border bg-bg px-3 py-1.5 text-left text-sm text-text hover:border-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-50"
                disabled={props.disabled}
            >
                <span class="truncate">{label()}</span>
                <span class="text-xs text-muted">▾</span>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content class="z-50 mt-1 max-h-96 w-80 overflow-y-auto rounded-lg border border-border bg-surface p-2 shadow-xl">
                    <div class="mb-2 flex items-center justify-between gap-2 border-b border-border pb-2">
                        <label class="text-xs text-muted" for="model-picker-thinking">
                            Thinking level
                        </label>
                        <select
                            id="model-picker-thinking"
                            class="min-h-11 rounded-md border border-border bg-bg px-2 py-1 text-xs text-text focus:border-focus-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                            value={currentThinking()}
                            onChange={(event) => {
                                const level = event.currentTarget.value as ThinkingLevel;

                                if (props.value === null) {
                                    return;
                                }

                                choose(props.value.provider, props.value.modelId, level);
                            }}
                        >
                            <For each={THINKING_LEVELS}>
                                {(level) => <option value={level}>{level}</option>}
                            </For>
                        </select>
                    </div>
                    <Show
                        when={!providers.isPending}
                        fallback={
                            <div class="flex items-center gap-2 px-2 py-3 text-xs text-muted">
                                <Loader2 class="h-3.5 w-3.5 animate-spin" />
                                Loading models…
                            </div>
                        }
                    >
                        <Show
                            when={!providers.isError}
                            fallback={
                                <div
                                    role="alert"
                                    class="flex flex-col items-start gap-2 rounded-md border border-danger/40 bg-danger/10 p-2.5 text-xs text-danger"
                                >
                                    <p>Could not load models.</p>
                                    <Button
                                        variant="secondary"
                                        class="text-xs"
                                        onClick={() => void providers.refetch()}
                                    >
                                        Retry
                                    </Button>
                                </div>
                            }
                        >
                            <Show
                                when={models().length > 0}
                                fallback={
                                    <p class="px-2 py-3 text-xs text-muted">No models available.</p>
                                }
                            >
                                <ul class="space-y-0.5">
                                    <For each={models()}>
                                        {(model) => (
                                            <li>
                                                <button
                                                    type="button"
                                                    class={`flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm transition focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring ${
                                                        current()?.provider === model.provider &&
                                                        current()?.modelId === model.modelId
                                                            ? "bg-surface-subtle font-medium text-text"
                                                            : "text-muted hover:bg-surface-subtle hover:text-text"
                                                    }`}
                                                    onClick={() => {
                                                        choose(
                                                            model.provider,
                                                            model.modelId,
                                                            currentThinking(),
                                                        );
                                                        setOpen(false);
                                                    }}
                                                >
                                                    <span class="min-w-0">
                                                        <span class="block truncate text-text">
                                                            {model.modelName}
                                                        </span>
                                                        <span class="block truncate text-xs text-muted">
                                                            {model.providerName} / {model.modelId}
                                                        </span>
                                                    </span>
                                                    <Show when={model.reasoning}>
                                                        <span class="shrink-0 rounded border border-border px-1 text-[10px] text-muted">
                                                            reasoning
                                                        </span>
                                                    </Show>
                                                </button>
                                            </li>
                                        )}
                                    </For>
                                </ul>
                            </Show>
                        </Show>
                    </Show>
                </Popover.Content>
            </Popover.Portal>
        </Popover>
    );
}
