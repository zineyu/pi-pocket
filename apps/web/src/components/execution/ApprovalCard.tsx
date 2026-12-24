import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createSignal, Show } from "solid-js";
import type { Approval, ApprovalDecision } from "@pi-pocket/shared";
import { Check, Loader2, ShieldAlert, X } from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { describeError } from "../../lib/errors";
import { Button } from "../ui/Button";

export interface ApprovalCardProps {
    approval: Approval;
    onDecided?: (approval: Approval) => void;
}

export function ApprovalCard(props: ApprovalCardProps) {
    const queryClient = useQueryClient();
    const [error, setError] = createSignal<string | null>(null);

    const mutation = createMutation(() => ({
        mutationFn: async (decision: ApprovalDecision) =>
            unwrap<Approval>(
                await api.approvals[":id"].$post({
                    param: { id: props.approval.id },
                    json: { decision, decidedBy: "local" },
                }),
            ),
        onSuccess(approval) {
            setError(null);
            props.onDecided?.(approval);
            void queryClient.invalidateQueries({ queryKey: ["approvals"] });
        },
        onError(mutationError) {
            setError(describeError(mutationError));
        },
    }));

    const payloadText = () => {
        const payload = props.approval.payload;

        if (payload === null || payload === undefined) {
            return null;
        }

        try {
            return JSON.stringify(payload, null, 2);
        } catch {
            return String(payload);
        }
    };

    return (
        <div
            role="group"
            aria-label={`Approval request: ${props.approval.summary}`}
            class="rounded-lg border border-warning/50 bg-surface p-3 shadow-lg"
        >
            <div class="flex items-start gap-2">
                <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                <div class="min-w-0 flex-1">
                    <p class="text-[11px] font-semibold uppercase tracking-wide text-warning">
                        Approval needed
                    </p>
                    <p class="mt-0.5 text-sm text-text">{props.approval.summary}</p>
                    <p class="mt-0.5 font-mono text-[11px] text-muted">
                        tool: {props.approval.tool}
                    </p>
                </div>
            </div>

            <Show when={payloadText()}>
                {(text) => (
                    <pre class="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-bg p-2 font-mono text-[10px] text-muted">
                        {text()}
                    </pre>
                )}
            </Show>

            <Show when={error()}>
                <p role="alert" class="mt-2 text-xs text-danger">
                    {error()}
                </p>
            </Show>

            <div class="mt-3 flex items-center justify-end gap-2">
                <Button
                    variant="secondary"
                    class="gap-1 px-2.5 py-1 text-xs"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate("deny")}
                >
                    <X class="h-3.5 w-3.5" />
                    Deny
                </Button>
                <Button
                    variant="primary"
                    class="gap-1 px-2.5 py-1 text-xs"
                    disabled={mutation.isPending}
                    onClick={() => mutation.mutate("approve")}
                >
                    <Show
                        when={!mutation.isPending}
                        fallback={<Loader2 class="h-3.5 w-3.5 animate-spin" />}
                    >
                        <Check class="h-3.5 w-3.5" />
                    </Show>
                    Approve
                </Button>
            </div>
        </div>
    );
}
