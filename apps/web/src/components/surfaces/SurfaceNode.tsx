import { For, Show } from "solid-js";
import { evaluate, type Scope, type Surface } from "@pi-pocket/shared";
import { Button } from "../ui/Button";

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

export interface SurfaceNodeProps {
    surface: Surface;
    id: string;
    depth: number;
    scope: Scope;
    pending: boolean;
    valueAt: (path: string) => unknown;
    onLocalChange: (path: string, value: unknown) => void;
    onSet: (path: string, value: unknown) => void;
    onEvent: (name: string) => void;
}

export function SurfaceNode(props: SurfaceNodeProps) {
    const renderChild = (childId: string) => (
        <SurfaceNode
            surface={props.surface}
            id={childId}
            depth={props.depth + 1}
            scope={props.scope}
            pending={props.pending}
            valueAt={props.valueAt}
            onLocalChange={props.onLocalChange}
            onSet={props.onSet}
            onEvent={props.onEvent}
        />
    );

    const component = () => {
        if (props.depth > 40) {
            return null;
        }

        const raw = props.surface.components[props.id];

        return isRecord(raw) ? raw : null;
    };

    const disabled = () => {
        const current = component();

        return (
            current !== null &&
            current.disabled !== undefined &&
            Boolean(evaluate(current.disabled, props.scope))
        );
    };

    const children = () => {
        const current = component();

        return current !== null && Array.isArray(current.children)
            ? (current.children as string[])
            : [];
    };

    return (
        <Show when={component()} fallback={<span />}>
            {(node) => {
                const type = () => String(node().type ?? "");

                return (() => {
                    switch (type()) {
                        case "Column": {
                            return (
                                <div class="flex flex-col gap-2">
                                    <For each={children()}>{(child) => renderChild(child)}</For>
                                </div>
                            );
                        }

                        case "Row": {
                            return (
                                <div
                                    class={`flex items-start gap-2 ${node().wrap === true ? "flex-wrap" : ""}`}
                                >
                                    <For each={children()}>{(child) => renderChild(child)}</For>
                                </div>
                            );
                        }

                        case "Card": {
                            return (
                                <div class="rounded-lg border border-border bg-surface p-2.5">
                                    <Show
                                        when={
                                            typeof node().title === "string" && node().title !== ""
                                        }
                                    >
                                        <h4 class="mb-1.5 text-xs font-semibold text-text">
                                            {String(node().title)}
                                        </h4>
                                    </Show>
                                    <For each={children()}>{(child) => renderChild(child)}</For>
                                </div>
                            );
                        }

                        case "Text": {
                            const text = () => String(evaluate(node().text, props.scope) ?? "");
                            const style = () => node().style;

                            return (
                                <p
                                    class={
                                        style() === "title"
                                            ? "text-sm font-semibold text-text"
                                            : style() === "caption"
                                              ? "text-[11px] text-muted"
                                              : style() === "mono"
                                                ? "font-mono text-xs text-text"
                                                : "text-xs text-text"
                                    }
                                >
                                    {text()}
                                </p>
                            );
                        }

                        case "Divider": {
                            return <hr class="border-border" />;
                        }

                        case "Image": {
                            return (
                                <img
                                    src={typeof node().url === "string" ? String(node().url) : ""}
                                    alt={typeof node().alt === "string" ? String(node().alt) : ""}
                                    class="max-h-60 rounded-md border border-border object-contain"
                                />
                            );
                        }

                        case "Button": {
                            const action = () => (isRecord(node().action) ? node().action : {});
                            const event = () => {
                                const current = action() as Record<string, unknown>;

                                return isRecord(current.event) ? current.event : undefined;
                            };
                            const open = () => {
                                const current = action() as Record<string, unknown>;

                                return isRecord(current.open) ? current.open : undefined;
                            };
                            const variant = () =>
                                node().style === "primary"
                                    ? "primary"
                                    : node().style === "danger"
                                      ? "danger"
                                      : "secondary";

                            return (
                                <Button
                                    variant={variant()}
                                    class="px-2.5 py-1 text-xs"
                                    disabled={
                                        disabled() ||
                                        props.pending ||
                                        props.surface.status !== "open"
                                    }
                                    onClick={() => {
                                        const openAction = open();

                                        if (
                                            openAction !== undefined &&
                                            typeof openAction.url === "string"
                                        ) {
                                            window.open(
                                                openAction.url,
                                                "_blank",
                                                "noopener,noreferrer",
                                            );

                                            return;
                                        }

                                        const eventAction = event();

                                        if (
                                            eventAction !== undefined &&
                                            typeof eventAction.name === "string"
                                        ) {
                                            props.onEvent(eventAction.name);
                                        }
                                    }}
                                >
                                    {String(node().label ?? "操作")}
                                </Button>
                            );
                        }

                        case "TextField": {
                            const path = () => String(node().bind ?? "");
                            const value = () => props.valueAt(path());

                            return (
                                <label class="flex flex-col gap-1 text-[11px] text-muted">
                                    {String(node().label ?? "")}
                                    <Show
                                        when={node().multiline === true}
                                        fallback={
                                            <input
                                                type="text"
                                                value={
                                                    typeof value() === "string"
                                                        ? String(value())
                                                        : ""
                                                }
                                                disabled={
                                                    disabled() || props.surface.status !== "open"
                                                }
                                                placeholder={
                                                    typeof node().placeholder === "string"
                                                        ? String(node().placeholder)
                                                        : undefined
                                                }
                                                onInput={(event) =>
                                                    props.onLocalChange(
                                                        path(),
                                                        event.currentTarget.value,
                                                    )
                                                }
                                                onChange={(event) =>
                                                    props.onSet(path(), event.currentTarget.value)
                                                }
                                                class="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text"
                                            />
                                        }
                                    >
                                        <textarea
                                            rows={3}
                                            value={
                                                typeof value() === "string" ? String(value()) : ""
                                            }
                                            disabled={disabled() || props.surface.status !== "open"}
                                            placeholder={
                                                typeof node().placeholder === "string"
                                                    ? String(node().placeholder)
                                                    : undefined
                                            }
                                            onInput={(event) =>
                                                props.onLocalChange(
                                                    path(),
                                                    event.currentTarget.value,
                                                )
                                            }
                                            onChange={(event) =>
                                                props.onSet(path(), event.currentTarget.value)
                                            }
                                            class="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text"
                                        />
                                    </Show>
                                </label>
                            );
                        }

                        case "CheckBox": {
                            const path = () => String(node().bind ?? "");
                            const checked = () => props.valueAt(path()) === true;

                            return (
                                <label class="flex items-center gap-2 text-xs text-text">
                                    <input
                                        type="checkbox"
                                        checked={checked()}
                                        disabled={disabled() || props.surface.status !== "open"}
                                        onChange={(event) =>
                                            props.onSet(path(), event.currentTarget.checked)
                                        }
                                        class="h-3.5 w-3.5 accent-accent"
                                    />
                                    {String(node().label ?? "")}
                                </label>
                            );
                        }

                        case "ChoicePicker": {
                            const path = () => String(node().bind ?? "");
                            const options = () =>
                                Array.isArray(node().options) ? (node().options as unknown[]) : [];
                            const raw = () => props.valueAt(path());
                            const multiple = () => node().multiple === true;

                            return (
                                <label class="flex flex-col gap-1 text-[11px] text-muted">
                                    {String(node().label ?? "")}
                                    <select
                                        multiple={multiple()}
                                        disabled={disabled() || props.surface.status !== "open"}
                                        value={
                                            multiple()
                                                ? Array.isArray(raw())
                                                    ? (raw() as unknown[]).map(String)
                                                    : []
                                                : String(raw() ?? "")
                                        }
                                        onChange={(event) => {
                                            if (multiple()) {
                                                props.onSet(
                                                    path(),
                                                    Array.from(
                                                        event.currentTarget.selectedOptions,
                                                    ).map((option) => option.value),
                                                );
                                            } else {
                                                props.onSet(path(), event.currentTarget.value);
                                            }
                                        }}
                                        class="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text"
                                    >
                                        <For each={options()}>
                                            {(option) => {
                                                const item = isRecord(option)
                                                    ? {
                                                          label: String(
                                                              option.label ?? option.value ?? "",
                                                          ),
                                                          value: String(option.value ?? ""),
                                                      }
                                                    : {
                                                          label: String(option),
                                                          value: String(option),
                                                      };

                                                return (
                                                    <option value={item.value}>{item.label}</option>
                                                );
                                            }}
                                        </For>
                                    </select>
                                </label>
                            );
                        }

                        case "Table": {
                            const rowsPath = () => String(node().rows ?? "");
                            const rows = () => {
                                const rawRows = evaluate({ "@path": rowsPath() }, props.scope);

                                return Array.isArray(rawRows) ? rawRows : [];
                            };
                            const columns = () =>
                                Array.isArray(node().columns) ? (node().columns as unknown[]) : [];
                            const select = () =>
                                typeof node().select === "string"
                                    ? String(node().select)
                                    : undefined;

                            return (
                                <div class="overflow-x-auto rounded-md border border-border">
                                    <table class="w-full text-left text-[11px]">
                                        <thead class="bg-surface-subtle text-muted">
                                            <tr>
                                                <Show when={select() !== undefined}>
                                                    <th class="px-2 py-1" />
                                                </Show>
                                                <For each={columns()}>
                                                    {(column) => (
                                                        <th class="px-2 py-1 font-medium">
                                                            {isRecord(column)
                                                                ? String(column.label ?? "")
                                                                : ""}
                                                        </th>
                                                    )}
                                                </For>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            <For each={rows()}>
                                                {(row, index) => (
                                                    <tr class="border-t border-border">
                                                        <Show when={select() !== undefined}>
                                                            <td class="px-2 py-1">
                                                                <input
                                                                    type="checkbox"
                                                                    checked={
                                                                        rowField(row, select()!) ===
                                                                        true
                                                                    }
                                                                    disabled={
                                                                        disabled() ||
                                                                        props.surface.status !==
                                                                            "open"
                                                                    }
                                                                    onChange={(event) =>
                                                                        props.onSet(
                                                                            `${rowsPath()}/${index()}/${select()}`,
                                                                            event.currentTarget
                                                                                .checked,
                                                                        )
                                                                    }
                                                                    class="h-3 w-3 accent-accent"
                                                                />
                                                            </td>
                                                        </Show>
                                                        <For each={columns()}>
                                                            {(column) => {
                                                                if (
                                                                    !isRecord(column) ||
                                                                    typeof column.value !== "string"
                                                                ) {
                                                                    return (
                                                                        <td class="px-2 py-1 text-muted">
                                                                            —
                                                                        </td>
                                                                    );
                                                                }

                                                                const value = rowField(
                                                                    row,
                                                                    column.value,
                                                                );

                                                                return (
                                                                    <td class="px-2 py-1 text-text">
                                                                        {column.format === "bytes"
                                                                            ? String(
                                                                                  evaluate(
                                                                                      {
                                                                                          "@call":
                                                                                              "bytes",
                                                                                          args: {
                                                                                              value,
                                                                                          },
                                                                                      },
                                                                                      props.scope,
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
                            const state = () =>
                                String(evaluate(node().state, props.scope) ?? "idle");
                            const detail = () =>
                                node().detail === undefined
                                    ? ""
                                    : String(evaluate(node().detail, props.scope) ?? "");
                            const progress = () =>
                                node().progress === undefined
                                    ? undefined
                                    : Number(evaluate(node().progress, props.scope));

                            return (
                                <div class="rounded-md border border-border bg-bg px-2.5 py-1.5">
                                    <div class="flex items-center justify-between gap-2 text-xs">
                                        <span class="font-medium text-text">
                                            {String(node().label ?? "")}
                                        </span>
                                        <span class="text-[11px] text-muted">{state()}</span>
                                    </div>
                                    <Show when={detail() !== ""}>
                                        <p class="mt-0.5 text-[11px] text-muted">{detail()}</p>
                                    </Show>
                                    <Show
                                        when={
                                            progress() !== undefined && Number.isFinite(progress()!)
                                        }
                                    >
                                        <div class="mt-1.5 h-1 overflow-hidden rounded-full bg-surface-subtle">
                                            <div
                                                class="h-full rounded-full bg-accent"
                                                style={{
                                                    width: `${Math.round(
                                                        Math.max(0, Math.min(1, progress()!)) * 100,
                                                    )}%`,
                                                }}
                                            />
                                        </div>
                                    </Show>
                                </div>
                            );
                        }

                        default: {
                            return <p class="text-[11px] text-muted">[{type()}]</p>;
                        }
                    }
                })();
            }}
        </Show>
    );
}
