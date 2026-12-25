import { Dialog } from "@kobalte/core/dialog";
import { Show, type JSX } from "solid-js";
import { X } from "lucide-solid";

export interface ModalProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: string;
    closeLabel?: string;
    variant?: "dialog" | "drawer";
    maxWidthClass?: string;
    bodyClass?: string;
    contentClass?: string;
    children: JSX.Element;
}

export function Modal(props: ModalProps) {
    const isDrawer = () => props.variant === "drawer";

    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px]" />
                <div
                    class={
                        isDrawer()
                            ? "fixed inset-0 z-50 flex justify-end"
                            : "fixed inset-0 z-50 flex items-center justify-center p-4"
                    }
                >
                    <Dialog.Content
                        class={
                            isDrawer()
                                ? `flex h-full w-full ${props.maxWidthClass ?? "max-w-md"} flex-col border-l border-border bg-surface-elevated shadow-elevated${props.contentClass ? ` ${props.contentClass}` : ""}`
                                : `flex max-h-[86vh] w-full ${props.maxWidthClass ?? "max-w-lg"} flex-col rounded-panel border border-border bg-surface-elevated shadow-elevated${props.contentClass ? ` ${props.contentClass}` : ""}`
                        }
                    >
                        <div class="flex items-start justify-between gap-3 border-b border-border-subtle px-4 py-3">
                            <div class="min-w-0">
                                <Dialog.Title class="truncate text-sm font-semibold text-text">
                                    {props.title}
                                </Dialog.Title>
                                <Show when={props.description}>
                                    <Dialog.Description class="mt-0.5 truncate text-xs text-muted">
                                        {props.description}
                                    </Dialog.Description>
                                </Show>
                            </div>
                            <Dialog.CloseButton
                                class="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-muted transition hover:bg-surface-subtle hover:text-text"
                                aria-label={props.closeLabel ?? "关闭"}
                            >
                                <X class="h-4 w-4" />
                            </Dialog.CloseButton>
                        </div>
                        <div
                            class={
                                props.bodyClass ??
                                "flex min-h-0 flex-1 flex-col overflow-y-auto p-4"
                            }
                        >
                            {props.children}
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
