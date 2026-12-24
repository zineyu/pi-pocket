import { Dialog } from "@kobalte/core/dialog";
import { Show } from "solid-js";
import { X } from "lucide-solid";
import { WorkspacePanel } from "./WorkspacePanel";

export interface WorkspaceDrawerProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    sessionId: string;
    cwd: string;
}

export function WorkspaceDrawer(props: WorkspaceDrawerProps) {
    return (
        <Dialog open={props.open} onOpenChange={props.onOpenChange}>
            <Dialog.Portal>
                <Dialog.Overlay class="fixed inset-0 z-50 bg-black/45" />
                <Dialog.Content class="fixed inset-y-0 right-0 z-50 flex w-full max-w-md flex-col border-l border-border bg-surface shadow-xl">
                    <div class="flex items-center justify-between border-b border-border px-4 py-2.5">
                        <Dialog.Title class="text-sm font-semibold text-text">
                            Workspace
                        </Dialog.Title>
                        <Dialog.CloseButton
                            class="rounded p-1 text-muted hover:bg-bg hover:text-text"
                            aria-label="Close workspace"
                        >
                            <X class="h-4 w-4" />
                        </Dialog.CloseButton>
                    </div>
                    <div class="min-h-0 flex-1">
                        <Show when={props.open}>
                            <WorkspacePanel sessionId={props.sessionId} cwd={props.cwd} />
                        </Show>
                    </div>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog>
    );
}
