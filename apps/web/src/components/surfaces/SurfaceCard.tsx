import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createMemo, createSignal, For, Show, type JSX } from "solid-js";
import { AppError, evaluate, evaluateComputed, type Scope, type Surface } from "@pi-pocket/shared";
import { Loader2 } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

export interface SurfaceCardProps {
    surface: Surface;
    onUpdated?: (surface: Surface) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rowField(row: unknown, name: string): unknown {
    let at: unknown = row;

    for (const part of name.split(".")) {
        if (isRecord(at) && Object.hasOwn(at, part)) {
            at = at[part];
        } else {
            return undefined;
        }
    }

    return at;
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
        onSuccess(result) {
            setError(null);
            setLocal({});
            queryClient.setQueryData<Surface[]>(["surfaces", props.surface.sessionId], (current) =>
                current?.map((item) => (item.id === result.surface.id ? result.surface : item)),
            );
            void queryClient.invalidateQueries({
                queryKey: ["surfaces", props.surface.sessionId],
            });
            props.onUpdated?.(result.surface);
        },
        onError(mutationError) {
            const conflict = mutationError instanceof AppError && mutationError.code === "conflict";

            setError(
                conflict
                    ? "This card changed elsewhere: refresh to see the latest version."
                    : describeError(mutationError),
            );

            if (conflict) {
                setLocal({});
                void queryClient.invalidateQueries({
                    queryKey: ["surfaces", props.surface.sessionId],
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

    const sendSet = (path: string, value: unknown) => {
        setLocal((current) => ({ ...current, [path]: value }));
        mutation.mutate({ set: { [path]: value } });
    };

    const sendEvent = (name: string) => {
        mutation.mutate({ event: name });
    };

    const renderComponent = (id: string, depth: number): JSX.Element => {
        const components = props.surface.components;

        if (depth > 40) {
            return <span />;
        }

        const component = components[id];

        if (!isRecord(component)) {
            return <span />;
        }

        const type = String(component.type ?? "");
        const children = Array.isArray(component.children) ? (component.children as string[]) : [];
        const disabled =
            component.disabled !== undefined && Boolean(evaluate(component.disabled, scope()));

        switch (type) {
            case "Column": {
                return (
                    <div class="flex flex-col gap-2">
                        <For each={children}>{(child) => renderComponent(child, depth + 1)}</For>
                    </div>
                );
            }

            case "Row": {
                return (
                    <div
                        class={`flex items-start gap-2 ${component.wrap === true ? "flex-wrap" : ""}`}
                    >
                        <For each={children}>{(child) => renderComponent(child, depth + 1)}</For>
                    </div>
                );
            }

            case "Card": {
                return (
                    <div class="rounded-lg border border-border bg-surface p-2.5">
                        <Show when={typeof component.title === "string" && component.title !== ""}>
                            <h4 class="mb-1.5 text-xs font-semibold text-text">
                                {String(component.title)}
                            </h4>
                        </Show>
                        <For each={children}>{(child) => renderComponent(child, depth + 1)}</For>
                    </div>
                );
            }

            case "Text": {
                const text = String(evaluate(component.text, scope()) ?? "");

                return (
                    <p
                        class={
                            component.style === "title"
                                ? "text-sm font-semibold text-text"
                                : component.style === "caption"
                                  ? "text-[11px] text-muted"
                                  : component.style === "mono"
                                    ? "font-mono text-xs text-text"
                                    : "text-xs text-text"
                        }
                    >
                        {text}
                    </p>
                );
            }

            case "Divider": {
                return <hr class="border-border" />;
            }

            case "Image": {
                return (
                    <img
                        src={typeof component.url === "string" ? component.url : ""}
                        alt={typeof component.alt === "string" ? component.alt : ""}
                        class="max-h-60 rounded-md border border-border object-contain"
                    />
                );
            }

            case "Button": {
                const action = isRecord(component.action) ? component.action : {};
                const event = isRecord(action.event) ? action.event : undefined;
                const open = isRecord(action.open) ? action.open : undefined;
                const style =
                    component.style === "primary"
                        ? "primary"
                        : component.style === "danger"
                          ? "danger"
                          : "secondary";

                return (
                    <Button
                        variant={style}
                        class="px-2.5 py-1 text-xs"
                        disabled={disabled || mutation.isPending || props.surface.status !== "open"}
                        onClick={() => {
                            if (open !== undefined && typeof open.url === "string") {
                                window.open(open.url, "_blank", "noopener,noreferrer");
                                return;
                            }

                            if (event !== undefined && typeof event.name === "string") {
                                sendEvent(event.name);
                            }
                        }}
                    >
                        {String(component.label ?? "Action")}
                    </Button>
                );
            }

            case "TextField": {
                const path = String(component.bind ?? "");
                const value = valueAt(path);

                return (
                    <label class="flex flex-col gap-1 text-[11px] text-muted">
                        {String(component.label ?? "")}
                        <Show
                            when={component.multiline === true}
                            fallback={
                                <input
                                    type="text"
                                    value={typeof value === "string" ? value : ""}
                                    disabled={disabled || props.surface.status !== "open"}
                                    placeholder={
                                        typeof component.placeholder === "string"
                                            ? component.placeholder
                                            : undefined
                                    }
                                    onInput={(event) =>
                                        setLocal((current) => ({
                                            ...current,
                                            [path]: event.currentTarget.value,
                                        }))
                                    }
                                    onChange={(event) => sendSet(path, event.currentTarget.value)}
                                    class="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text outline-none focus:border-accent"
                                />
                            }
                        >
                            <textarea
                                rows={3}
                                value={typeof value === "string" ? value : ""}
                                disabled={disabled || props.surface.status !== "open"}
                                placeholder={
                                    typeof component.placeholder === "string"
                                        ? component.placeholder
                                        : undefined
                                }
                                onInput={(event) =>
                                    setLocal((current) => ({
                                        ...current,
                                        [path]: event.currentTarget.value,
                                    }))
                                }
                                onChange={(event) => sendSet(path, event.currentTarget.value)}
                                class="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text outline-none focus:border-accent"
                            />
                        </Show>
                    </label>
                );
            }

            case "CheckBox": {
                const path = String(component.bind ?? "");
                const checked = valueAt(path) === true;

                return (
                    <label class="flex items-center gap-2 text-xs text-text">
                        <input
                            type="checkbox"
                            checked={checked}
                            disabled={disabled || props.surface.status !== "open"}
                            onChange={(event) => sendSet(path, event.currentTarget.checked)}
                            class="h-3.5 w-3.5 accent-accent"
                        />
                        {String(component.label ?? "")}
                    </label>
                );
            }

            case "ChoicePicker": {
                const path = String(component.bind ?? "");
                const options = Array.isArray(component.options) ? component.options : [];
                const raw = valueAt(path);
                const multiple = component.multiple === true;

                return (
                    <label class="flex flex-col gap-1 text-[11px] text-muted">
                        {String(component.label ?? "")}
                        <select
                            multiple={multiple}
                            disabled={disabled || props.surface.status !== "open"}
                            value={
                                multiple
                                    ? Array.isArray(raw)
                                        ? raw.map(String)
                                        : []
                                    : String(raw ?? "")
                            }
                            onChange={(event) => {
                                if (multiple) {
                                    sendSet(
                                        path,
                                        Array.from(event.currentTarget.selectedOptions).map(
                                            (option) => option.value,
                                        ),
                                    );
                                } else {
                                    sendSet(path, event.currentTarget.value);
                                }
                            }}
                            class="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text outline-none focus:border-accent"
                        >
                            <For each={options}>
                                {(option) => {
                                    const item = isRecord(option)
                                        ? {
                                              label: String(option.label ?? option.value ?? ""),
                                              value: String(option.value ?? ""),
                                          }
                                        : { label: String(option), value: String(option) };

                                    return <option value={item.value}>{item.label}</option>;
                                }}
                            </For>
                        </select>
                    </label>
                );
            }

            case "Table": {
                const rowsPath = String(component.rows ?? "");
                const rawRows = evaluate({ "@path": rowsPath }, scope());
                const rows = Array.isArray(rawRows) ? rawRows : [];
                const columns = Array.isArray(component.columns) ? component.columns : [];
                const select = typeof component.select === "string" ? component.select : undefined;

                return (
                    <div class="overflow-x-auto rounded-md border border-border">
                        <table class="w-full text-left text-[11px]">
                            <thead class="bg-surface-subtle text-muted">
                                <tr>
                                    <Show when={select !== undefined}>
                                        <th class="px-2 py-1" />
                                    </Show>
                                    <For each={columns}>
                                        {(column) => (
                                            <th class="px-2 py-1 font-medium">
                                                {isRecord(column) ? String(column.label ?? "") : ""}
                                            </th>
                                        )}
                                    </For>
                                </tr>
                            </thead>
                            <tbody>
                                <For each={rows}>
                                    {(row, index) => (
                                        <tr class="border-t border-border">
                                            <Show when={select !== undefined}>
                                                <td class="px-2 py-1">
                                                    <input
                                                        type="checkbox"
                                                        checked={rowField(row, select!) === true}
                                                        disabled={
                                                            disabled ||
                                                            props.surface.status !== "open"
                                                        }
                                                        onChange={(event) =>
                                                            sendSet(
                                                                `${rowsPath}/${index()}/${select}`,
                                                                event.currentTarget.checked,
                                                            )
                                                        }
                                                        class="h-3 w-3 accent-accent"
                                                    />
                                                </td>
                                            </Show>
                                            <For each={columns}>
                                                {(column) => {
                                                    if (
                                                        !isRecord(column) ||
                                                        typeof column.value !== "string"
                                                    ) {
                                                        return (
                                                            <td class="px-2 py-1 text-muted">—</td>
                                                        );
                                                    }

                                                    const value = rowField(row, column.value);

                                                    return (
                                                        <td class="px-2 py-1 text-text">
                                                            {column.format === "bytes"
                                                                ? String(
                                                                      evaluate(
                                                                          {
                                                                              "@call": "bytes",
                                                                              args: { value },
                                                                          },
                                                                          scope(),
                                                                      ),
                                                                  )
                                                                : value === undefined ||
                                                                    value === null
                                                                  ? ""
                                                                  : String(value)}
                                                        </td>
                                                    );
                                                }}
                                            </For>
                                        </tr>
                                    )}
                                </For>
                            </tbody>
                        </table>
                    </div>
                );
            }

            case "Status": {
                const state = String(evaluate(component.state, scope()) ?? "idle");
                const detail =
                    component.detail === undefined
                        ? ""
                        : String(evaluate(component.detail, scope()) ?? "");
                const progress =
                    component.progress === undefined
                        ? undefined
                        : Number(evaluate(component.progress, scope()));

                return (
                    <div class="rounded-md border border-border bg-bg px-2.5 py-1.5">
                        <div class="flex items-center justify-between gap-2 text-xs">
                            <span class="font-medium text-text">
                                {String(component.label ?? "")}
                            </span>
                            <span class="text-[11px] text-muted">{state}</span>
                        </div>
                        <Show when={detail !== ""}>
                            <p class="mt-0.5 text-[11px] text-muted">{detail}</p>
                        </Show>
                        <Show when={progress !== undefined && Number.isFinite(progress)}>
                            <div class="mt-1.5 h-1 overflow-hidden rounded-full bg-surface-subtle">
                                <div
                                    class="h-full rounded-full bg-accent"
                                    style={{
                                        width: `${Math.round(
                                            Math.max(0, Math.min(1, progress!)) * 100,
                                        )}%`,
                                    }}
                                />
                            </div>
                        </Show>
                    </div>
                );
            }

            default: {
                return <p class="text-[11px] text-muted">[{type}]</p>;
            }
        }
    };

    return (
        <article class="rounded-lg border border-border bg-surface p-3">
            <div class="flex items-start justify-between gap-2">
                <span class="text-[10px] uppercase tracking-wide text-muted">
                    Surface · pv {props.surface.pv}
                </span>
                <Show when={mutation.isPending}>
                    <Loader2 class="h-3.5 w-3.5 animate-spin text-muted" />
                </Show>
            </div>
            <div class="mt-2 space-y-2">{renderComponent(props.surface.root, 0)}</div>
            <Show when={error()}>
                <p
                    role="alert"
                    class="mt-2 rounded-md border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] text-danger"
                >
                    {error()}
                </p>
            </Show>
        </article>
    );
}
