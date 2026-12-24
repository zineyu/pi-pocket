import { Dialog } from "@kobalte/core/dialog";
import { Button } from "./Button";

export interface ConfirmDialogProps {
    open: boolean;
    title: string;
    description: string;
    confirmLabel?: string;
    danger?: boolean;
    onCancel: () => void;
    onConfirm: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
    return (
        <Dialog open={props.open} onOpenChange={(next) => !next && props.onCancel()}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-black/45" />
                <div class="fixed inset-0 z-50 flex items-center justify-center p-4">
                    <Dialog.Content class="w-full max-w-sm rounded-lg border border-border bg-surface p-5 shadow-xl">
                        <Dialog.Title class="text-base font-semibold text-text">
                            {props.title}
                        </Dialog.Title>
                        <Dialog.Description class="mt-2 text-sm text-muted">
                            {props.description}
                        </Dialog.Description>
                        <div class="mt-5 flex justify-end gap-2">
                            <Button variant="secondary" onClick={props.onCancel}>
                                Cancel
                            </Button>
                            <Button
                                variant={props.danger ? "danger" : "primary"}
                                onClick={props.onConfirm}
                            >
                                {props.confirmLabel ?? "Confirm"}
                            </Button>
                        </div>
                    </Dialog.Content>
                </div>
            </Dialog.Portal>
        </Dialog>
    );
}
