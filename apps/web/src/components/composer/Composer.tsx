import { createMutation, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import {
    ThinkingLevelSchema,
    type Attachment,
    type ModelSpec,
    type PatchSession,
    type QueueItem,
    type Session,
    type StopResult,
    type SubmitPromptResult,
} from "@pi-pocket/shared";
import {
    ArrowDown,
    ArrowUp,
    ChevronDown,
    CornerDownLeft,
    CornerDownRight,
    ListPlus,
    Paperclip,
    Pencil,
    Square,
    Terminal,
    X,
    Zap,
} from "lucide-solid";
import { api, unwrap } from "../../lib/api";
import { upsertSession } from "../../lib/cache";
import { describeError } from "@pi-pocket/shared";
import { ModelPicker } from "../settings/ModelPicker";
import { Button } from "../ui/Button";

type SlashCommandName = "compact" | "new" | "model" | "stop";

const SLASH_COMMANDS: {
    name: SlashCommandName;
    description: string;
}[] = [
    { name: "compact", description: "压缩对话历史" },
    { name: "new", description: "新建会话" },
    { name: "model", description: "切换模型与思考等级" },
    { name: "stop", description: "停止当前运行" },
];

function createRequestId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }

    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatBytes(size: number): string {
    if (size < 1024) {
        return `${size} B`;
    }

    if (size < 1024 * 1024) {
        return `${(size / 1024).toFixed(1)} KB`;
    }

    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ComposerProps {
    sessionId: string;
    session: () => Session | undefined;
    defaultModel: () => ModelSpec | null;
    running: () => boolean;
    queue: () => QueueItem[];
    onQueueUpdated: (queue: QueueItem[]) => void;
    onSelectSession: (id: string) => void;
}

export function Composer(props: ComposerProps) {
    const queryClient = useQueryClient();
    const [draft, setDraft] = createSignal("");
    const [mode, setMode] = createSignal<"followUp" | "steer">("followUp");
    const [attachments, setAttachments] = createSignal<Attachment[]>([]);
    const [uploading, setUploading] = createSignal(0);
    const [sending, setSending] = createSignal(false);
    const [stopping, setStopping] = createSignal(false);
    const [error, setError] = createSignal<string | null>(null);
    const [notice, setNotice] = createSignal<string | null>(null);
    const [dragOver, setDragOver] = createSignal(false);
    const [queueOpen, setQueueOpen] = createSignal(false);
    const [queueBusy, setQueueBusy] = createSignal(false);
    const [editingId, setEditingId] = createSignal<number | null>(null);
    const [editText, setEditText] = createSignal("");
    const [slashIndex, setSlashIndex] = createSignal(0);
    const [textareaEl, setTextareaEl] = createSignal<HTMLTextAreaElement | null>(null);
    let fileInput: HTMLInputElement | undefined;

    const modelValue = createMemo<ModelSpec | null>(() => {
        const session = props.session();

        if (!session) {
            return null;
        }

        if (session.modelSpec) {
            const slash = session.modelSpec.indexOf("/");

            if (slash > 0 && slash < session.modelSpec.length - 1) {
                return {
                    provider: session.modelSpec.slice(0, slash),
                    modelId: session.modelSpec.slice(slash + 1),
                    thinkingLevel: session.thinkingLevel ?? undefined,
                };
            }
        }

        return props.defaultModel();
    });

    const patchSession = createMutation(() => ({
        mutationFn: async (patch: PatchSession) =>
            unwrap<Session>(
                await api.sessions[":id"].$patch({
                    param: { id: props.sessionId },
                    json: patch,
                }),
            ),
        onSuccess(updated) {
            upsertSession(queryClient, updated);
            setError(null);
        },
        onError(err) {
            setError(describeError(err));
        },
    }));

    const slashMatches = createMemo(() => {
        const value = draft();

        if (!value.startsWith("/") || value.includes("\n") || value.includes(" ")) {
            return [];
        }

        const query = value.slice(1).toLowerCase();

        return SLASH_COMMANDS.filter((command) => command.name.startsWith(query));
    });

    createEffect(() => {
        void draft();
        setSlashIndex(0);
    });

    createEffect(() => {
        const value = draft();
        const el = textareaEl();

        if (!el) {
            return;
        }

        el.style.height = "auto";
        el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
        void value;
    });

    const uploadFiles = async (files: File[]) => {
        if (files.length === 0) {
            return;
        }

        setError(null);
        setUploading((count) => count + files.length);

        await Promise.all(
            files.map(async (file) => {
                try {
                    const response = await fetch(
                        `/api/sessions/${encodeURIComponent(props.sessionId)}/attachments?name=${encodeURIComponent(file.name || "attachment")}`,
                        {
                            method: "POST",
                            headers: {
                                "X-Pocket": "1",
                                "Content-Type": file.type || "application/octet-stream",
                            },
                            body: file,
                        },
                    );
                    const attachment = await unwrap<Attachment>(response);

                    setAttachments((current) => [...current, attachment]);
                } catch (err) {
                    setError(describeError(err));
                } finally {
                    setUploading((count) => count - 1);
                }
            }),
        );
    };

    const stopRun = async () => {
        setError(null);
        setStopping(true);

        try {
            await unwrap<StopResult>(
                await api.sessions[":id"].stop.$post({
                    param: { id: props.sessionId },
                }),
            );
        } catch (err) {
            setError(describeError(err));
        } finally {
            setStopping(false);
        }
    };

    const submitPrompt = async (interrupt: boolean) => {
        const text = draft().trim();

        if (!text || sending()) {
            return;
        }

        const requestId = createRequestId();
        const attachmentIds = attachments().map((attachment) => attachment.id);

        setSending(true);
        setError(null);
        setNotice(null);

        try {
            if (interrupt) {
                await unwrap<SubmitPromptResult>(
                    await api.sessions[":id"].interrupt.$post({
                        param: { id: props.sessionId },
                        json: { requestId, text, attachments: attachmentIds },
                    }),
                );
            } else {
                await unwrap<SubmitPromptResult>(
                    await api.sessions[":id"].submit.$post({
                        param: { id: props.sessionId },
                        json: {
                            requestId,
                            text,
                            mode: mode(),
                            attachments: attachmentIds,
                        },
                    }),
                );
            }

            setDraft("");
            setAttachments([]);
        } catch (err) {
            setError(describeError(err));
        } finally {
            setSending(false);
        }
    };

    const applyCommand = async (command: SlashCommandName) => {
        setDraft("");
        setNotice(null);
        setError(null);

        if (command === "new") {
            try {
                const created = await unwrap<Session>(
                    await api.sessions.$post({
                        json: { title: "新建会话", cwd: "." },
                    }),
                );

                upsertSession(queryClient, created);
                props.onSelectSession(created.id);
            } catch (err) {
                setError(describeError(err));
            }

            return;
        }

        if (command === "stop") {
            await stopRun();

            return;
        }

        if (command === "model") {
            const trigger = document.getElementById("composer-model-picker") as HTMLElement | null;

            trigger?.focus();
            trigger?.click();

            return;
        }

        setNotice("暂不支持对话压缩。");
    };

    const updateModel = (next: ModelSpec) => {
        const thinking = ThinkingLevelSchema.safeParse(next.thinkingLevel);

        patchSession.mutate({
            modelSpec: `${next.provider}/${next.modelId}`,
            thinkingLevel: thinking.success ? thinking.data : "off",
        });
    };

    const handleKeyDown = (event: KeyboardEvent) => {
        const matches = slashMatches();

        if (matches.length > 0) {
            if (event.key === "ArrowDown") {
                event.preventDefault();
                setSlashIndex((index) => (index + 1) % matches.length);

                return;
            }

            if (event.key === "ArrowUp") {
                event.preventDefault();
                setSlashIndex((index) => (index - 1 + matches.length) % matches.length);

                return;
            }

            if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                const command = matches[Math.min(slashIndex(), matches.length - 1)];

                if (command) {
                    void applyCommand(command.name);
                }

                return;
            }
        }

        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            void submitPrompt(false);
        }
    };

    const handlePaste = (event: ClipboardEvent) => {
        const files = Array.from(event.clipboardData?.files ?? []);

        if (files.length === 0) {
            return;
        }

        event.preventDefault();
        void uploadFiles(files);
    };

    const handleDrop = (event: DragEvent) => {
        event.preventDefault();
        setDragOver(false);

        const files = Array.from(event.dataTransfer?.files ?? []);

        if (files.length > 0) {
            void uploadFiles(files);
        }
    };

    const withdrawItem = async (item: QueueItem) => {
        setQueueBusy(true);
        setError(null);

        try {
            await unwrap<{ ok: true }>(
                await api.sessions[":id"].queue[":queueId"].$delete({
                    param: {
                        id: props.sessionId,
                        queueId: String(item.id),
                    },
                }),
            );
            props.onQueueUpdated(props.queue().filter((entry) => entry.id !== item.id));
        } catch (err) {
            setError(describeError(err));
        } finally {
            setQueueBusy(false);
        }
    };

    const startEdit = (item: QueueItem) => {
        setEditingId(item.id);
        setEditText(item.text);
        setQueueOpen(true);
    };

    const saveEdit = async (item: QueueItem) => {
        const text = editText().trim();

        if (!text) {
            return;
        }

        setQueueBusy(true);
        setError(null);

        try {
            const updated = await unwrap<QueueItem>(
                await api.sessions[":id"].queue[":queueId"].$patch({
                    param: {
                        id: props.sessionId,
                        queueId: String(item.id),
                    },
                    json: { text },
                }),
            );

            props.onQueueUpdated(
                props.queue().map((entry) => (entry.id === item.id ? updated : entry)),
            );
            setEditingId(null);
        } catch (err) {
            setError(describeError(err));
        } finally {
            setQueueBusy(false);
        }
    };

    const moveItem = async (index: number, direction: -1 | 1) => {
        const list = props.queue();
        const target = index + direction;

        if (target < 0 || target >= list.length) {
            return;
        }

        const next = [...list];
        const selected = next[index];
        const swapped = next[target];

        if (!selected || !swapped) {
            return;
        }

        next[index] = swapped;
        next[target] = selected;
        setQueueBusy(true);
        setError(null);

        try {
            const updated = await unwrap<QueueItem[]>(
                await api.sessions[":id"].queue.reorder.$post({
                    param: { id: props.sessionId },
                    json: { ids: next.map((item) => item.id) },
                }),
            );

            props.onQueueUpdated(updated);
        } catch (err) {
            setError(describeError(err));
        } finally {
            setQueueBusy(false);
        }
    };

    return (
        <div
            class="min-w-0 overflow-hidden bg-surface px-3 pt-1 pb-3 md:px-4"
            onDragOver={(event) => {
                event.preventDefault();
                setDragOver(true);
            }}
            onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDragOver(false);
                }
            }}
            onDrop={handleDrop}
        >
            <div
                class={`mx-auto w-full min-w-0 max-w-3xl rounded-panel border bg-surface p-2 shadow-card ${
                    dragOver()
                        ? "border-focus-ring ring-2 ring-focus-ring/25 transition"
                        : "pp-focus-shell border-border"
                }`}
            >
                <Show when={dragOver()}>
                    <p class="mb-2 rounded-control border border-accent/30 bg-accent-soft px-2.5 py-1.5 text-xs font-medium text-accent">
                        松开鼠标以添加附件
                    </p>
                </Show>

                <Show when={error()}>
                    <p
                        role="alert"
                        class="mb-2 rounded-control border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-xs text-danger"
                    >
                        {error()}
                    </p>
                </Show>

                <Show when={notice()}>
                    <p class="mb-2 rounded-control border border-border-subtle bg-surface-subtle px-2.5 py-1.5 text-xs text-muted">
                        {notice()}
                    </p>
                </Show>

                <Show when={props.running() || props.queue().length > 0}>
                    <div class="mb-2 overflow-hidden rounded-card border border-border-subtle bg-bg">
                        <button
                            type="button"
                            class="flex min-h-9 w-full items-center justify-between px-3 py-1.5 text-xs font-medium text-muted transition hover:text-text"
                            aria-expanded={queueOpen()}
                            onClick={() => setQueueOpen((open) => !open)}
                        >
                            <span>等待队列 ({props.queue().length})</span>
                            <ChevronDown
                                class={`h-4 w-4 transition ${queueOpen() ? "rotate-180" : ""}`}
                            />
                        </button>
                        <Show when={queueOpen()}>
                            <ul class="max-h-48 space-y-1 overflow-y-auto border-t border-border-subtle p-2">
                                <Show
                                    when={props.queue().length > 0}
                                    fallback={
                                        <li class="px-1 py-1 text-xs text-muted">
                                            暂无排队中的提示词。
                                        </li>
                                    }
                                >
                                    <For each={props.queue()}>
                                        {(item, index) => (
                                            <li class="rounded-md border border-border bg-surface p-2">
                                                <Show
                                                    when={editingId() === item.id}
                                                    fallback={
                                                        <div class="flex items-start gap-2">
                                                            <div class="min-w-0 flex-1">
                                                                <p class="line-clamp-2 whitespace-pre-wrap text-xs text-text">
                                                                    {item.text}
                                                                </p>
                                                                <p class="mt-1 text-[11px] text-muted">
                                                                    {item.mode}
                                                                    {item.attachments.length > 0
                                                                        ? ` · ${item.attachments.length} attachment${item.attachments.length === 1 ? "" : "s"}`
                                                                        : ""}
                                                                </p>
                                                            </div>
                                                            <div class="flex shrink-0 items-center gap-0.5">
                                                                <button
                                                                    type="button"
                                                                    class="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-muted hover:bg-surface-subtle hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-40"
                                                                    aria-label="Move queued prompt up"
                                                                    disabled={
                                                                        queueBusy() || index() === 0
                                                                    }
                                                                    onClick={() =>
                                                                        void moveItem(index(), -1)
                                                                    }
                                                                >
                                                                    <ArrowUp class="h-3.5 w-3.5" />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    class="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-muted hover:bg-surface-subtle hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring disabled:opacity-40"
                                                                    aria-label="Move queued prompt down"
                                                                    disabled={
                                                                        queueBusy() ||
                                                                        index() ===
                                                                            props.queue().length - 1
                                                                    }
                                                                    onClick={() =>
                                                                        void moveItem(index(), 1)
                                                                    }
                                                                >
                                                                    <ArrowDown class="h-3.5 w-3.5" />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    class="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-muted hover:bg-surface-subtle hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                                                    aria-label="Edit queued prompt"
                                                                    disabled={queueBusy()}
                                                                    onClick={() => startEdit(item)}
                                                                >
                                                                    <Pencil class="h-3.5 w-3.5" />
                                                                </button>
                                                                <button
                                                                    type="button"
                                                                    class="inline-flex min-h-11 min-w-11 items-center justify-center rounded text-muted hover:bg-danger/10 hover:text-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                                                    aria-label="Withdraw queued prompt"
                                                                    disabled={queueBusy()}
                                                                    onClick={() =>
                                                                        void withdrawItem(item)
                                                                    }
                                                                >
                                                                    <X class="h-3.5 w-3.5" />
                                                                </button>
                                                            </div>
                                                        </div>
                                                    }
                                                >
                                                    <textarea
                                                        class="w-full resize-none rounded-control border border-border bg-bg px-2 py-1.5 text-xs text-text"
                                                        rows={2}
                                                        value={editText()}
                                                        aria-label="编辑排队提示词"
                                                        onInput={(event) =>
                                                            setEditText(event.currentTarget.value)
                                                        }
                                                    />
                                                    <div class="mt-1.5 flex justify-end gap-1.5">
                                                        <Button
                                                            variant="ghost"
                                                            class="px-2 py-1 text-xs"
                                                            onClick={() => setEditingId(null)}
                                                        >
                                                            取消
                                                        </Button>
                                                        <Button
                                                            variant="primary"
                                                            class="px-2 py-1 text-xs"
                                                            disabled={
                                                                queueBusy() ||
                                                                editText().trim().length === 0
                                                            }
                                                            onClick={() => void saveEdit(item)}
                                                        >
                                                            保存
                                                        </Button>
                                                    </div>
                                                </Show>
                                            </li>
                                        )}
                                    </For>
                                </Show>
                            </ul>
                        </Show>
                    </div>
                </Show>

                <Show when={attachments().length > 0}>
                    <div class="mb-2 flex flex-wrap gap-1.5">
                        <For each={attachments()}>
                            {(attachment) => (
                                <span class="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-surface-subtle px-2.5 py-1 text-xs text-text">
                                    <Paperclip class="h-3 w-3 shrink-0 text-muted" />
                                    <span class="max-w-44 truncate">{attachment.name}</span>
                                    <span class="shrink-0 text-muted">
                                        {formatBytes(attachment.size)}
                                    </span>
                                    <button
                                        type="button"
                                        class="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-muted hover:text-danger focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                                        aria-label={`Remove ${attachment.name}`}
                                        onClick={() =>
                                            setAttachments((current) =>
                                                current.filter((item) => item.id !== attachment.id),
                                            )
                                        }
                                    >
                                        <X class="h-3 w-3" />
                                    </button>
                                </span>
                            )}
                        </For>
                    </div>
                </Show>

                <div class="relative">
                    <Show when={slashMatches().length > 0}>
                        <div class="absolute bottom-full left-0 z-20 mb-2 w-full max-w-sm overflow-hidden rounded-lg border border-border bg-surface shadow-xl">
                            <ul role="listbox" aria-label="Slash commands">
                                <For each={slashMatches()}>
                                    {(command, index) => (
                                        <li>
                                            <button
                                                type="button"
                                                role="option"
                                                aria-selected={
                                                    Math.min(
                                                        slashIndex(),
                                                        slashMatches().length - 1,
                                                    ) === index()
                                                }
                                                class={`flex w-full items-center gap-2 px-3 py-2 text-left transition ${
                                                    Math.min(
                                                        slashIndex(),
                                                        slashMatches().length - 1,
                                                    ) === index()
                                                        ? "bg-surface-subtle"
                                                        : "hover:bg-surface-subtle"
                                                }`}
                                                onMouseDown={(event) => event.preventDefault()}
                                                onClick={() => void applyCommand(command.name)}
                                            >
                                                <span class="font-mono text-xs font-medium text-text">
                                                    /{command.name}
                                                </span>
                                                <span class="text-xs text-muted">
                                                    {command.description}
                                                </span>
                                            </button>
                                        </li>
                                    )}
                                </For>
                            </ul>
                        </div>
                    </Show>
                    <textarea
                        ref={(el) => setTextareaEl(el)}
                        data-bare-input="true"
                        class="field-sizing-content max-h-60 min-h-10 w-full resize-none overflow-y-auto bg-transparent px-2 py-1.5 text-sm leading-relaxed text-text outline-none placeholder:text-muted"
                        rows={1}
                        placeholder="向 Pi Pocket 提问…（输入 / 查看指令）"
                        aria-label="提示词"
                        value={draft()}
                        onInput={(event) => {
                            setDraft(event.currentTarget.value);
                            setNotice(null);
                        }}
                        onKeyDown={handleKeyDown}
                        onPaste={handlePaste}
                    />
                </div>

                <div class="mt-1 flex flex-wrap items-center gap-2">
                    <div class="min-w-0 flex-1 basis-44 md:max-w-64">
                        <ModelPicker
                            id="composer-model-picker"
                            value={modelValue()}
                            active
                            disabled={patchSession.isPending}
                            onChange={updateModel}
                        />
                    </div>
                    <div class="ml-auto flex flex-wrap items-center gap-1.5">
                        <Show when={props.running()}>
                            <select
                                class="h-8 rounded-control border border-border bg-bg px-2 text-xs text-text"
                                aria-label="排队模式"
                                value={mode()}
                                onChange={(event) =>
                                    setMode(
                                        event.currentTarget.value === "steer"
                                            ? "steer"
                                            : "followUp",
                                    )
                                }
                            >
                                <option value="followUp">排队</option>
                                <option value="steer">插话</option>
                            </select>
                        </Show>
                        <input
                            ref={(el) => {
                                fileInput = el;
                            }}
                            type="file"
                            multiple
                            class="hidden"
                            onChange={(event) => {
                                const files = Array.from(event.currentTarget.files ?? []);

                                event.currentTarget.value = "";
                                void uploadFiles(files);
                            }}
                        />
                        <button
                            type="button"
                            class="inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-control border border-border bg-surface text-muted transition hover:bg-surface-subtle hover:text-text active:scale-95 disabled:opacity-50"
                            aria-label="添加附件"
                            title="添加附件"
                            disabled={uploading() > 0}
                            onClick={() => fileInput?.click()}
                        >
                            <Paperclip class="h-3.5 w-3.5" />
                        </button>
                        <Show when={props.running()}>
                            <Button
                                variant="secondary"
                                size="icon"
                                class="active:scale-95"
                                aria-label="停止"
                                title="停止运行"
                                disabled={stopping()}
                                onClick={() => void stopRun()}
                            >
                                <Square class="h-3.5 w-3.5 shrink-0" />
                            </Button>
                            <Button
                                variant="secondary"
                                size="icon"
                                class="active:scale-95"
                                aria-label="中断"
                                title="中断并立即发送"
                                disabled={sending() || draft().trim().length === 0}
                                onClick={() => void submitPrompt(true)}
                            >
                                <Zap class="h-3.5 w-3.5 shrink-0" />
                            </Button>
                        </Show>
                        <Button
                            variant="primary"
                            size="icon"
                            class="rounded-full hover:scale-105 active:scale-95"
                            aria-label="发送"
                            title={
                                props.running()
                                    ? mode() === "steer"
                                        ? "插话发送 (Enter)"
                                        : "加入队列 (Enter)"
                                    : "发送 (Enter)"
                            }
                            disabled={sending() || uploading() > 0 || draft().trim().length === 0}
                            onClick={() => void submitPrompt(false)}
                        >
                            <Show
                                when={props.running()}
                                fallback={<ArrowUp class="h-4 w-4 shrink-0" />}
                            >
                                <Show
                                    when={mode() === "steer"}
                                    fallback={<ListPlus class="h-4 w-4 shrink-0" />}
                                >
                                    <CornerDownRight class="h-4 w-4 shrink-0" />
                                </Show>
                            </Show>
                        </Button>
                    </div>
                </div>

                <div class="mt-1.5 flex items-center justify-between gap-2 px-1 text-[10.5px] text-muted/80">
                    <span class="inline-flex items-center gap-2.5">
                        <span class="inline-flex items-center gap-1" title="发送">
                            <kbd class="rounded-xs border border-border bg-bg px-1 py-px font-mono text-[9.5px] leading-none text-text">
                                ↵
                            </kbd>
                        </span>
                        <span class="inline-flex items-center gap-1" title="换行">
                            <CornerDownLeft class="h-3 w-3 opacity-70" />
                            <kbd class="rounded-xs border border-border bg-bg px-1 py-px font-mono text-[9.5px] leading-none text-text">
                                ⇧↵
                            </kbd>
                        </span>
                        <span class="inline-flex items-center gap-1" title="斜杠指令">
                            <Terminal class="h-3 w-3 opacity-70" />
                            <kbd class="rounded-xs border border-border bg-bg px-1 py-px font-mono text-[9.5px] leading-none text-text">
                                /
                            </kbd>
                        </span>
                    </span>
                    <span>
                        {uploading() > 0 ? `Uploading ${uploading()}…` : `${draft().length} chars`}
                    </span>
                </div>
            </div>
        </div>
    );
}
