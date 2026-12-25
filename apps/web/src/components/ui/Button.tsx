import { splitProps, type JSX } from "solid-js";

type Variant = "primary" | "secondary" | "danger" | "ghost";
type Size = "default" | "icon" | "icon-sm";

const STYLES: Record<Variant, string> = {
    primary: "bg-accent text-accent-text shadow-card hover:opacity-88 active:opacity-95",
    secondary:
        "border border-border bg-surface text-text shadow-card hover:bg-surface-subtle active:opacity-95",
    danger: "bg-danger text-danger-text shadow-card hover:opacity-90 active:opacity-95",
    ghost: "text-muted hover:bg-surface-subtle hover:text-text",
};

const SIZES: Record<Size, string> = {
    default: "min-h-8 px-2.5 py-1 text-xs",
    icon: "h-8 w-8 shrink-0 p-0",
    "icon-sm": "h-7 w-7 shrink-0 p-0",
};

export interface ButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: Variant;
    size?: Size;
}

export function Button(props: ButtonProps) {
    const [local, rest] = splitProps(props, ["variant", "size", "class"]);
    const variant = () => local.variant ?? "secondary";
    const size = () => local.size ?? "default";

    return (
        <button
            {...rest}
            class={`inline-flex cursor-pointer items-center justify-center rounded-control font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50 ${SIZES[size()]} ${STYLES[variant()]} ${local.class ?? ""}`}
        />
    );
}
