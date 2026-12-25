import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, Show } from "solid-js";
import {
    AppError,
    describeError,
    evaluate,
    evaluateComputed,
    type Scope,
    type Surface,
} from "@pi-pocket/shared";
import { Loader2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { queryKeys } from "../../lib/query-keys";
import { AlertBanner } from "../ui/AlertBanner";
import { SurfaceNode } from "./SurfaceNode";

export interface SurfaceCardProps {
    surface: Surface;
    onUpdated?: (surface: Surface) => void;
}

export function SurfaceCard(props: SurfaceCardProps) {
    const queryClient = useQueryClient();
    const [local, setLocal] = createSignal<Record<string, unknown>>({});
    const [error, setError] = createSignal<string | null>(null);

    const scope = createMemo<Scope>(() => {
        const data = props.surface.data;

        return {
            data,
            computed: evaluateComputed(props.surface.computed, data),
        };
    });

    const mutation = createMutation(() => ({
        mutationFn: async (input: { set?: Record<string, unknown>; event?: string }) =>
            unwrap<{ surface: Surface }>(
                await api.surfaces[":id"].act.$post({
                    param: { id: props.surface.id },
                    json: {
                        pv: props.surface.pv,
                        ...(input.set === undefined ? {} : { set: input.set }),
                        ...(input.event === undefined ? {} : { event: input.event }),
                    },
                }),
            ),
        onSuccess(result, variables) {
            setError(null);

            if (variables.set !== undefined) {
                const committed = variables.set;

                setLocal((current) => {
                    let changed = false;
                    const next = { ...current };

                    for (const [path, value] of Object.entries(committed)) {
                        if (Object.hasOwn(next, path) && Object.is(next[path], value)) {
                            delete next[path];
                            changed = true;
                        }
                    }

                    return changed ? next : current;
                });
            }

            queryClient.setQueryData<Surface[]>(
                queryKeys.surfaces(props.surface.sessionId),
                (current) =>
                    current?.map((item) => (item.id === result.surface.id ? result.surface : item)),
            );
            props.onUpdated?.(result.surface);
        },
        onError(mutationError) {
            const conflict = mutationError instanceof AppError && mutationError.code === "conflict";

            setError(
                conflict
                    ? "此卡片已被其他操作更新，请刷新查看最新版本。"
                    : describeError(mutationError),
            );

            if (conflict) {
                setLocal({});
                void queryClient.invalidateQueries({
                    queryKey: queryKeys.surfaces(props.surface.sessionId),
                });
            }
        },
    }));

    const valueAt = (path: string): unknown => {
        const overrides = local();

        if (Object.hasOwn(overrides, path)) {
            return overrides[path];
        }

        return evaluate({ "@path": path }, scope());
    };

    const setLocalValue = (path: string, value: unknown) => {
        setLocal((current) => ({ ...current, [path]: value }));
    };

    const sendSet = (path: string, value: unknown) => {
        setLocalValue(path, value);
        mutation.mutate({ set: { [path]: value } });
    };

    const sendEvent = (name: string) => {
        mutation.mutate({ event: name });
    };

    return (
        <article class="rounded-lg border border-border bg-surface p-3">
            <div class="flex items-start justify-between gap-2">
                <span class="text-[10px] uppercase tracking-wide text-muted">
                    卡片 · pv {props.surface.pv}
                </span>
                <Show when={mutation.isPending}>
                    <Loader2 class="h-3.5 w-3.5 animate-spin text-muted" />
                </Show>
            </div>
            <div class="mt-2 space-y-2">
                <SurfaceNode
                    surface={props.surface}
                    id={props.surface.root}
                    depth={0}
                    scope={scope()}
                    pending={mutation.isPending}
                    valueAt={valueAt}
                    onLocalChange={setLocalValue}
                    onSet={sendSet}
                    onEvent={sendEvent}
                />
            </div>
            <Show when={error()}>
                <AlertBanner class="mt-2">{error()}</AlertBanner>
            </Show>
        </article>
    );
}
