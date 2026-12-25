import type { JSX } from "solid-js";

export interface AlertBannerProps {
    class?: string;
    children: JSX.Element;
}

export function AlertBanner(props: AlertBannerProps) {
    return (
        <p
            role="alert"
            class={`rounded-control border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger${
                props.class ? ` ${props.class}` : ""
            }`}
        >
            {props.children}
        </p>
    );
}
