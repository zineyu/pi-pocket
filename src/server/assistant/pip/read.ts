/**
 * Session transcript reading & formatting helper for PiP (`pip.ts`).
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, Harness } from "@earendil-works/pi-durable";
import { AuthorsDoc, type SessionMeta } from "../../docs.ts";
import {
    type EntryPresentations,
    presentationOptions,
    presentationPip,
} from "../../conversation/entry-presentation.ts";
import { type ClientEntry, projectEntry, snippet } from "../../conversation/projection.ts";
import type { Schedules } from "../../execution/schedules.ts";
import { describeMoment, describeRepeat } from "../../execution/when.ts";
import { clip, quoted } from "../../infra/fence.ts";
import { homePath } from "../../kernel/paths.ts";
import { answerPart, callLine, fenced, LINE_CHARS } from "./format.ts";

const context = BACKGROUND_CONTEXT;

export interface PipReadDeps {
    readonly approvals: {
        all(): readonly {
            id: string;
            conversationId: ConversationId;
            tool: string;
            subject: string;
        }[];
    };
    readonly harness: Pick<Harness, "snapshot">;
    readonly schedules: Pick<Schedules, "list">;
    readonly webs: { presentations(): EntryPresentations };
    conversation(id: ConversationId): Promise<Conversation>;
    cwdOf(id: ConversationId): string;
    isBusy(id: ConversationId): boolean;
    rootOf(id: ConversationId): ConversationId;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
}

export async function readPipSession(
    app: PipReadDeps,
    id: ConversationId,
    sessionId: number,
    entries = 40,
    from = 0,
): Promise<string> {
    const answerFrom = Number.isFinite(from) ? Math.max(0, Math.floor(from)) : 0;
    const meta = app.sessionMeta(id)!;
    const conversation = await app.conversation(id);
    const page = await conversation.entries(
        {},
        Math.max(4, Math.min(entries, 200)),
        undefined,
        context,
    );
    const authors = (await app.harness.snapshot(AuthorsDoc, id, context))?.entries;
    const presentations = app.webs.presentations();
    const projected = page.items
        .map((entry) =>
            projectEntry(
                entry,
                false,
                presentationOptions(presentations, authors, Number(entry.id)),
            ),
        )
        .filter((entry): entry is ClientEntry => entry !== undefined)
        .reverse();
    const last = projected.findLast(
        (entry) =>
            entry.kind === "assistant" && entry.blocks.some((block) => block.type === "text"),
    );
    const lastAnswer = last?.id;
    const answer =
        last?.kind === "assistant"
            ? last.blocks
                  .flatMap((block) =>
                      block.type === "text" && block.text.trim() !== "" ? [block.text] : [],
                  )
                  .join("\n")
                  .trim()
            : "";

    if (answerFrom > answer.length) {
        throw new Error(`The last answer has only ${answer.length} characters.`);
    }

    const failed = new Set(
        projected.flatMap((entry) =>
            entry.kind === "toolResult" && entry.isError ? [entry.callId] : [],
        ),
    );
    const lines: string[] = [];
    const part = answerPart(answer, answerFrom, id);
    let shown = false;

    for (const entry of projected) {
        if (entry.kind === "user") {
            lines.push(
                entry.presentation === undefined
                    ? `▸ ${entry.from ?? "Someone"}: ${clip(entry.text, LINE_CHARS)}`
                    : clip(
                          presentationPip(entry.presentation.label, entry.presentation.summary),
                          LINE_CHARS,
                      ),
            );
        } else if (entry.kind === "assistant") {
            for (const block of entry.blocks) {
                if (block.type === "text" && block.text.trim() !== "") {
                    if (entry.id !== lastAnswer) {
                        lines.push(`Pi: ${clip(block.text, LINE_CHARS)}`);
                    } else if (!shown) {
                        shown = true;
                        lines.push(`Pi: ${part.text}`);
                    }
                } else if (block.type === "toolCall") {
                    lines.push(
                        `  · ${callLine(block.name, block.args)}${failed.has(block.id) ? " (failed)" : ""}`,
                    );
                }
            }

            if (entry.stopReason === "aborted") {
                lines.push("  (stopped)");
            } else if (entry.error !== undefined) {
                lines.push(`  (error: ${snippet(entry.error, 200)})`);
            }
        } else if (entry.kind === "note") {
            lines.push(`[note] ${entry.name} ${snippet(entry.text, 300)}`);
        } else if (entry.kind === "shell") {
            lines.push(`$ ${snippet(entry.command, 200)}`);
        } else if (entry.kind === "compaction") {
            lines.push("(earlier messages were summarized)");
        } else if (entry.kind === "reset") {
            lines.push("(a new context started here)");
        }
    }

    const waiting = app.approvals
        .all()
        .filter((request) => app.rootOf(request.conversationId) === id)
        .map((request) => `- ${request.id}: ${request.tool} ${snippet(request.subject, 200)}`);
    const schedules = (await app.schedules.list(id)).filter((item) => item.paused === undefined);
    const state = app.approvals.all().some((request) => app.rootOf(request.conversationId) === id)
        ? "needs approval"
        : app.isBusy(id)
          ? "working"
          : "idle";
    // What waits there and what is scheduled were written by the session's Pi or people: inside the fence too.
    const pending = [
        ...(waiting.length === 0 ? [] : ["Waiting for approval:", ...waiting]),
        ...(schedules.length === 0
            ? []
            : [
                  `Scheduled: ${schedules
                      .map(
                          (item) =>
                              `${item.every === undefined ? describeMoment(item.next, item.zone) : describeRepeat(item.every)} · ${snippet(item.text, 80)}`,
                      )
                      .join("; ")}`,
              ]),
    ];

    const body = answerFrom > 0 ? [`Pi: ${part.text}`] : [...pending, ...lines];
    const head = [
        `#${String(sessionId)} ${quoted(meta.title ?? "New session")} · ${state}${meta.archived === true ? " · archived" : ""}`,
        `Folder: ${snippet(homePath(app.cwdOf(id)), 300)}${meta.worktree === undefined ? "" : ` (worktree, branch ${snippet(meta.worktree.branch, 120)})`}`,
        "",
        body.length === 0 ? "(no messages yet)" : fenced(body.join("\n")),
        ...(part.note === undefined ? [] : [part.note]),
    ];

    return head.join("\n");
}
