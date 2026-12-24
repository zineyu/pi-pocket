import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { DatabaseSync } from "node:sqlite";
import convert from "heic-convert";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { AppError, type Attachment, type MessageBlock } from "@pi-pocket/shared";

export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const HEIC_TYPES = new Set(["image/heic", "image/heif", "image/heic-sequence"]);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

interface AttachmentRow {
    id: string;
    session_id: string;
    name: string;
    mime: string;
    size: number;
    sha256: string;
    storage_path: string;
    created_at: number;
}

export interface PreparedAttachments {
    readonly blocks: MessageBlock[];
    readonly images: ImageContent[];
    readonly notes: string[];
}

function toAttachment(row: AttachmentRow): Attachment {
    return {
        id: row.id,
        sessionId: row.session_id,
        name: row.name,
        mime: row.mime,
        size: row.size,
        sha256: row.sha256,
        createdAt: row.created_at,
    };
}

function safeFilename(raw: string): string {
    const base = raw.split(/[\\/]/).pop() ?? "";
    const cleaned = base
        .replace(/[\u0000-\u001f\u007f]+/g, "")
        .replace(/[^A-Za-z0-9._-]+/g, "_")
        .replace(/^\.+/, "")
        .slice(0, 120);

    return cleaned === "" ? "attachment" : cleaned;
}

function normalizeMime(raw: string | undefined): string {
    const mime = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime)
        ? mime
        : "application/octet-stream";
}

export class AttachmentService {
    readonly #db: DatabaseSync;
    readonly #uploadsDir: string;
    readonly #maxBytes: number;

    constructor(db: DatabaseSync, uploadsDir: string, maxBytes = MAX_ATTACHMENT_BYTES) {
        this.#db = db;
        this.#uploadsDir = uploadsDir;
        this.#maxBytes = maxBytes;
    }

    async save(
        sessionId: string,
        options: {
            filename: string;
            mime?: string;
            stream: ReadableStream<Uint8Array> | null;
            contentLength?: number;
        },
    ): Promise<Attachment> {
        if (options.contentLength !== undefined && options.contentLength > this.#maxBytes) {
            throw new AppError("too_large", "Attachment exceeds the 50 MB limit");
        }

        const id = randomUUID();
        const name = safeFilename(options.filename);
        const mime = normalizeMime(options.mime);
        const relativePath = join(sessionId, `${id}-${name}`);
        const finalPath = join(this.#uploadsDir, relativePath);
        const tempPath = join(this.#uploadsDir, sessionId, `.upload-${id}`);
        const hash = createHash("sha256");
        let size = 0;

        await mkdir(join(this.#uploadsDir, sessionId), { recursive: true });

        const maxBytes = this.#maxBytes;
        const meter = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                size += chunk.byteLength;

                if (size > maxBytes) {
                    callback(new AppError("too_large", "Attachment exceeds the 50 MB limit"));

                    return;
                }

                hash.update(chunk);
                callback(null, chunk);
            },
        });
        const source =
            options.stream === null
                ? Readable.from([])
                : Readable.fromWeb(options.stream as NodeReadableStream<Uint8Array>);

        try {
            await pipeline(source, meter, createWriteStream(tempPath, { mode: 0o600 }));
            await rename(tempPath, finalPath);
        } catch (error) {
            await rm(tempPath, { force: true });

            throw error;
        }

        const now = Date.now();
        const sha256 = hash.digest("hex");

        this.#db
            .prepare(
                `INSERT INTO attachments
                    (id, session_id, name, mime, size, sha256, storage_path, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(id, sessionId, name, mime, size, sha256, relativePath, now);

        return {
            id,
            sessionId,
            name,
            mime,
            size,
            sha256,
            createdAt: now,
        };
    }

    get(sessionId: string, attachmentId: string): Attachment | undefined {
        const row = this.#getRow(sessionId, attachmentId);

        return row ? toAttachment(row) : undefined;
    }

    async prepareForModel(sessionId: string, ids: readonly string[]): Promise<PreparedAttachments> {
        const blocks: MessageBlock[] = [];
        const images: ImageContent[] = [];
        const notes: string[] = [];

        for (const id of ids) {
            const row = this.#getRow(sessionId, id);

            if (!row) {
                throw new AppError("not_found", `Attachment ${id} not found in this session`);
            }

            const image = await this.#modelImage(row);

            if (image === null) {
                const note = `[Attachment: ${row.name}]`;

                blocks.push({ type: "text", text: note });
                notes.push(note);
                continue;
            }

            images.push(image);
            blocks.push({ type: "image", mimeType: image.mimeType, data: image.data });
        }

        return { blocks, images, notes };
    }

    #getRow(sessionId: string, attachmentId: string): AttachmentRow | undefined {
        return this.#db
            .prepare("SELECT * FROM attachments WHERE id = ? AND session_id = ?")
            .get(attachmentId, sessionId) as AttachmentRow | undefined;
    }

    async #modelImage(row: AttachmentRow): Promise<ImageContent | null> {
        if (!IMAGE_TYPES.has(row.mime) && !HEIC_TYPES.has(row.mime)) {
            return null;
        }

        let bytes = await readFile(join(this.#uploadsDir, row.storage_path));
        let mime = row.mime;

        if (HEIC_TYPES.has(mime)) {
            bytes = Buffer.from(await convert({ buffer: bytes, format: "JPEG", quality: 0.9 }));
            mime = "image/jpeg";
        }

        const resized = await resizeImage(bytes, mime);

        if (resized !== null) {
            return { type: "image", mimeType: resized.mimeType, data: resized.data };
        }

        return { type: "image", mimeType: mime, data: bytes.toString("base64") };
    }
}
