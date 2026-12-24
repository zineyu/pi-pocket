import type { JSX } from "solid-js";

type Variant = "primary" | "secondary" | "danger" | "ghost";

const STYLES: Record<Variant, string> = {
    primary: "bg-accent text-accent-text hover:opacity-90",
    secondary: "bg-surface-subtle text-text border border-border hover:opacity-90",
    danger: "bg-danger text-danger-text hover:opacity-90",
    ghost: "text-muted hover:text-text hover:bg-surface-subtle",
};

export interface ButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: Variant;
}

export function Button(props: ButtonProps) {
    const variant = () => props.variant ?? "secondary";

    return (
        <button
            {...props}
            class={`inline-flex items-center justify-center rounded-md px-3 py-1.5 text-sm font-medium transition disabled:opacity-50 ${STYLES[variant()]} ${props.class ?? ""}`}
        />
    );
}
