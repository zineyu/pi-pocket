/**
 * A message to Pi made ready, and made back into a draft (`Commands` hands these on): its attachment lines, the files
 * it mentions with `@`, the session a passage for PiP came from, who is talking, the session's title from it, and an
 * error when Pi could not answer it. A queued or held message goes back to the message box only as it was written.
 */
import { statSync } from "node:fs";
import { extname } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentState, ConversationId, Harness, UserInput } from "@earendil-works/pi-durable";
import type { User } from "../../kernel/config.ts";
import { type SessionMeta, SessionsDoc } from "../../docs.ts";
import type { HiddenValues } from "../hidden.ts";
import type { TitlesDeps } from "../titles.ts";
import type { UploadReferencesDeps } from "../../artifacts/upload-references.ts";

export interface EditableInputDeps extends UploadReferencesDeps {
    readonly models: Pick<ModelRuntime, "getModel">;
    agentState(id: ConversationId): Promise<AgentState | undefined>;
}

export interface MessagePrepDeps extends EditableInputDeps, TitlesDeps {
    readonly harness: Pick<Harness, "commit" | "snapshot">;
    readonly models: Pick<ModelRuntime, "completeSimple" | "getModel">;
    readonly hidden: Pick<HiddenValues, "replace">;
    readonly pip: { ownerOf(id: ConversationId): string | undefined };
    readonly workspace: {
        requireLocal(id: ConversationId): void;
        readableFile(user: User, id: ConversationId, path: string): ReadableFile;
    };
    isClosingError(error: unknown): boolean;
    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void;
    requireSee(user: User, id: ConversationId): void;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
}
import {
    ATTACHMENTS_HEADING,
    CONTEXT_BLOCK,
    FILE_BLOCK,
    FROM_PREFIX,
    splitAttachments,
} from "../entry-format.ts";
import { AppError, describe } from "../../kernel/errors.ts";
import { attribute } from "../../infra/fence.ts";
import { mentionedPaths, viewFile } from "../../workspace/files.ts";
import { forModel, MAX_INLINE_IMAGE, modelImage } from "../../models/model-images.ts";
import { snippet } from "../projection.ts";
import { unwrapSkill } from "../../models/prompts.ts";
import { userContent } from "../resend.ts";
import { wantsTitle, writeTitle } from "../titles.ts";
import { type ReadableFile, withUploadBytes } from "../../artifacts/upload-content.ts";

export interface SubmitRequest {
    text: string;
    attachments?: Attachment[];
    /**
     * `steer` joins the running work after its current tool round; `interrupt` stops the run at once (as Stop does) and
     * sends the message to the idle conversation; anything else queues a follow-up while busy.
     */
    mode?: "steer" | "followUp" | "interrupt";
    /** Client-generated, so a retried POST does not submit twice. */
    requestId: string;
    /** Send the files the message mentions with `@` along with it, so Pi need not read them first. */
    inlineFiles?: boolean;
    /**
     * PiP only: the session a passage quoted in the message came from (Ask PiP by a selection). PiP gets which session
     * it is, unseen by people (`CONTEXT_BLOCK`).
     */
    about?: { session: number };
}
import {
    type Attachment,
    checkedUploads,
    uploadData,
    uploadRefs,
} from "../../artifacts/upload-references.ts";

const context = BACKGROUND_CONTEXT;

export function attachmentLine(file: Attachment): string {
    return `- ${file.path} (${file.name}, ${file.mime || "unknown type"}, ${file.size} bytes)`;
}

/** Do not withdraw what the composer cannot represent, including images with no uploaded original. */
export async function editableInput(
    app: EditableInputDeps,
    id: ConversationId,
    content: UserInput,
    entry: unknown,
) {
    const { text: body, images } = userContent({ content });
    const written = body.replace(FROM_PREFIX, "");
    const data = uploadData(entry);
    const refs = uploadRefs(entry);
    const unsafe = () =>
        new AppError(
            "conflict",
            "The attachment list cannot be verified. This message has not changed. Attach the files again in a new message.",
        );

    if (
        Array.isArray(content) &&
        content.some((part, index) => index > 0 && part.type === "text")
    ) {
        // An inline file or quoted session context has no attachment the composer can restore.
        throw unsafe();
    }

    if (data === undefined && images.length === 0 && splitAttachments(written)[1] === undefined) {
        return { text: written, attachments: [] };
    }

    if (!Array.isArray(data?.uploads) || refs.length === 0 || refs.length !== data.uploads.length) {
        throw unsafe();
    }

    const at = written.lastIndexOf(ATTACHMENTS_HEADING);

    if (at < 0) {
        throw unsafe();
    }

    const lines = written.slice(at + ATTACHMENTS_HEADING.length).split("\n");
    const attachments = await checkedUploads(app, id, { refs }).catch(() => {
        throw unsafe();
    });

    if (
        lines.length !== attachments.length ||
        !attachments.every((file, index) => {
            const line = attachmentLine(file);

            return lines[index] === line || lines[index]!.startsWith(line + " [Image: ");
        })
    ) {
        throw unsafe();
    }

    if (images.length !== 0) {
        const originals = attachments.filter((file) => forModel(file.mime, file.size));
        const model = (await app.agentState(id))?.model;

        if (
            images.length !== originals.length ||
            model === undefined ||
            !app.models.getModel(model.provider, model.modelId)?.input.includes("image")
        ) {
            throw unsafe();
        }

        for (const [index, file] of originals.entries()) {
            const { image } = await modelImage(file.path, file.mime).catch(() => {
                throw unsafe();
            });

            if (image.mimeType !== images[index]!.mimeType || image.data !== images[index]!.data) {
                throw unsafe();
            }
        }
    }

    return { text: written.slice(0, at), attachments };
}

/** How many `@` mentioned files go along with a message, and how much of them. */
const MAX_MENTIONED = 10;
const MAX_MENTIONED_FILE = 100_000;
const MAX_MENTIONED_TOTAL = 300_000;
const IMAGE_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
};

export class MessagePrep {
    readonly #app: MessagePrepDeps;

    constructor(app: MessagePrepDeps) {
        this.#app = app;
    }

    /**
     * For a message to PiP that asks about a passage: which session it came from, for PiP alone (`CONTEXT_BLOCK`). Only
     * a session its person may see, and never another PiP; nothing for a message to anyone else.
     */
    aboutSession(
        id: ConversationId,
        user: User,
        about: SubmitRequest["about"],
    ): string | undefined {
        const app = this.#app;

        if (about === undefined) {
            return undefined;
        }

        const session = typeof about === "object" && about !== null ? about.session : undefined;

        if (app.pip.ownerOf(id) === undefined) {
            throw new AppError("invalid", "Only a message to PiP says which session it is about");
        }

        if (typeof session !== "number" || !Number.isSafeInteger(session) || session <= 0) {
            throw new AppError("invalid", "about.session must be a session's number");
        }

        const target = session as unknown as ConversationId;
        const meta = app.sessionMeta(target);

        if (meta === undefined || meta.pip !== undefined) {
            throw new AppError("not_found", "There is no such session.");
        }

        app.requireSee(user, target);

        // Anyone in that session can name it: no invisible characters carry words past people to PiP.
        const plain = (text: string, max: number) =>
            attribute(snippet(text.replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " "), max));
        const title = plain(app.hidden.replace(meta.title ?? "untitled", target), 120);
        const folder = plain(meta.cwd, 300);

        return [
            `${CONTEXT_BLOCK} session="${session}" title="${title}" folder="${folder}">`,
            `The quoted passage at the start of this message comes from Pi's reply in session ${session}.`,
            "Read that session with session_read for more context when the question needs it.",
            "</pocket-context>",
        ].join("\n");
    }

    /**
     * The files a message mentions with `@`, for Pi: text files as `<file>` blocks, as Pi's terminal app sends files
     * given on its command line, and images as images when the model takes them. Only files this person may load
     * through the session; anything else stays a mention, which Pi can read itself.
     */
    async mentionedFiles(
        id: ConversationId,
        user: User,
        text: string,
        images: boolean,
    ): Promise<(TextContent | ImageContent)[]> {
        const app = this.#app;
        const parts: (TextContent | ImageContent)[] = [];
        let total = 0;

        for (const mention of mentionedPaths(text).slice(0, MAX_MENTIONED)) {
            let file: ReadableFile | undefined;

            for (const candidate of mention.candidates) {
                try {
                    const resolved = app.workspace.readableFile(user, id, candidate);

                    if (typeof resolved !== "string" || statSync(resolved).isFile()) {
                        file = resolved;
                        break;
                    }
                } catch {
                    // Not there, or not this person's to load.
                }
            }

            if (file === undefined) {
                continue;
            }

            try {
                const path = typeof file === "string" ? file : file.path;
                const mime = IMAGE_MIME[extname(path).toLowerCase()];

                if (mime !== undefined) {
                    if (
                        images &&
                        (typeof file === "string" ? statSync(file).size : file.content.size) <=
                            MAX_INLINE_IMAGE
                    ) {
                        parts.push(
                            (typeof file === "string"
                                ? await modelImage(file, mime)
                                : await withUploadBytes(file, (bytes) => modelImage(bytes, mime))
                            ).image,
                        );
                    }

                    continue;
                }

                const view = await viewFile(file);

                if (view.kind !== "text" || total >= MAX_MENTIONED_TOTAL) {
                    continue;
                }

                const room = Math.min(MAX_MENTIONED_FILE, MAX_MENTIONED_TOTAL - total);
                const content = view.text.slice(0, room);

                total += content.length;
                const cut =
                    view.truncated || view.text.length > room
                        ? "\n… (the rest of the file is left out)"
                        : "";

                parts.push({
                    type: "text",
                    text: `${FILE_BLOCK}${path}">\n${content}${cut}\n</file>`,
                });
            } catch (error) {
                app.notice("warning", `Could not send ${mention.written}: ${describe(error)}`, id);
            }
        }

        return parts;
    }

    /**
     * A session just got a message: it moves up the list, and its first message names it. A long first message gets a
     * short title written for it afterwards (`titles.ts`), and so does a command (`/skill:name`, a prompt template),
     * whose name says little: written from the command and what it `expanded` to, which says what it asks (a skill's
     * instructions without the paths of its files, which would pull the title toward a folder's name).
     */
    async touched(
        id: ConversationId,
        text: string,
        expanded?: string,
        throttle = false,
    ): Promise<void> {
        const existing = this.#app.sessionMeta(id);

        if (existing === undefined) {
            return;
        }

        // Automated bursts (linked-session starts/reports) do not need to rewrite global `SessionsDoc` every few ms
        // once a session already has a title and a fresh timestamp.
        if (throttle && existing.title !== undefined) {
            const now = Date.now();

            if (now >= existing.updatedAt && now - existing.updatedAt < 1_000) {
                return;
            }
        }

        let provisional: string | undefined;

        await this.#app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta === undefined) {
                return;
            }

            meta.updatedAt = Date.now();

            if (meta.title === undefined && text !== "") {
                meta.title = provisional = text.replace(/\s+/g, " ").slice(0, 80);
            }
        }, context);

        if (provisional !== undefined && (expanded !== undefined || wantsTitle(text))) {
            void writeTitle(
                this.#app,
                id,
                expanded === undefined ? text : `${text}\n\n${unwrapSkill(expanded)}`,
                provisional,
            );
        }
    }

    /** A message Pi could not answer, other than one someone stopped, shows as an error to the people there. */
    reportUnanswered(
        id: ConversationId,
        settled: Promise<{ status: string; reason?: string; detail?: unknown }>,
    ): void {
        const app = this.#app;

        void settled.then(
            (result) => {
                if (result.status === "unanswered" && result.reason !== "aborted") {
                    const detail =
                        result.detail === undefined
                            ? ""
                            : `: ${JSON.stringify(result.detail).slice(0, 400)}`;

                    app.notice("error", `No answer (${result.reason})${detail}`, id);
                }
            },
            (error: unknown) => {
                if (app.isClosingError(error)) {
                    return;
                }

                app.notice("error", describe(error), id);
            },
        );
    }
}
