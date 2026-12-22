/**
 * Log-segment discovery, UTF-8/secret-safe slicing, trimming, and reading for `BackgroundTasks`.
 */
import { readdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Harness } from "@earendil-works/pi-durable";
import { BackgroundDoc, type BackgroundTask } from "../docs.ts";
import type { HiddenValues } from "../conversation/hidden.ts";
import {
    ANSI,
    type BackgroundView,
    type ByteRange,
    closingHead,
    openTail,
    READ_CHARS,
    readBytes,
    SEGMENT_BYTES,
    SEGMENT_NAME,
    segmentIndex,
    sizeOf,
    WATCH_CHARS,
    WATCH_CHARS_MAX,
    WATCH_LINE,
} from "./background-core.ts";

const context = BACKGROUND_CONTEXT;

export interface BackgroundLogsDeps {
    readonly harness: Pick<Harness, "commit">;
    readonly hidden: Pick<HiddenValues, "replace" | "safe">;
    now(): number;
    backgroundFolder(id: ConversationId, create?: boolean): string | undefined;
}

export class BackgroundLogs {
    readonly #app: BackgroundLogsDeps;
    readonly #stored: (
        conversationId: ConversationId,
        id: string,
    ) => Promise<BackgroundTask | undefined>;
    readonly #current: (
        conversationId: ConversationId,
        item: BackgroundTask,
    ) => Promise<BackgroundView>;
    readonly #maxLogBytes: () => number;

    constructor(
        app: BackgroundLogsDeps,
        stored: (conversationId: ConversationId, id: string) => Promise<BackgroundTask | undefined>,
        current: (conversationId: ConversationId, item: BackgroundTask) => Promise<BackgroundView>,
        maxLogBytes: () => number,
    ) {
        this.#app = app;
        this.#stored = stored;
        this.#current = current;
        this.#maxLogBytes = maxLogBytes;
    }

    dir(conversationId: ConversationId, create = false): string {
        const folder = this.#app.backgroundFolder(conversationId, create);

        if (folder === undefined) {
            throw new Error("No verified background folder for this session.");
        }

        return folder;
    }

    logPrefix(conversationId: ConversationId, id: string): string {
        return join(this.dir(conversationId), `${id}.log.`);
    }

    exitFile(conversationId: ConversationId, id: string): string {
        return join(this.dir(conversationId), `${id}.exit`);
    }

    segments(
        conversationId: ConversationId,
        item: Pick<BackgroundTask, "id" | "segment">,
    ): { path: string; start: number; size: number }[] {
        const size = item.segment ?? SEGMENT_BYTES;
        const prefix = `${item.id}.log.`;
        let names: string[];
        let folder: string;

        try {
            folder = this.dir(conversationId);
            names = readdirSync(folder);
        } catch {
            return [];
        }

        return names
            .filter(
                (name) => name.startsWith(prefix) && SEGMENT_NAME.test(name.slice(prefix.length)),
            )
            .map((name) => ({
                path: join(folder, name),
                start: segmentIndex(name.slice(prefix.length)) * size,
                size: sizeOf(join(folder, name)),
            }))
            .sort((a, b) => a.start - b.start);
    }

    outputEvidence(
        conversationId: ConversationId,
        item: BackgroundTask,
    ): Pick<BackgroundTask, "outputBytes" | "lastOutputAt"> {
        const last = this.segments(conversationId, item).findLast((segment) => segment.size > 0);

        if (last === undefined) {
            return {};
        }

        try {
            const file = statSync(last.path);

            return {
                outputBytes: last.start + file.size,
                lastOutputAt: Math.min(this.#app.now(), Math.max(item.startedAt, file.mtimeMs)),
            };
        } catch {
            return {};
        }
    }

    end(conversationId: ConversationId, item: BackgroundTask): number {
        const last = this.segments(conversationId, item).at(-1);

        return last === undefined ? 0 : last.start + last.size;
    }

    span(
        conversationId: ConversationId,
        item: BackgroundTask,
        from: number,
        to: number,
    ): { bytes: Buffer; gone: number; began: number } {
        const parts: Buffer[] = [];
        let at = from;
        let gone = 0;
        let began = to;

        for (const segment of this.segments(conversationId, item)) {
            const end = segment.start + segment.size;

            if (end <= at || segment.start >= to) {
                continue;
            }

            if (segment.start > at) {
                gone += segment.start - at;
                at = segment.start;
            }

            if (parts.length === 0) {
                began = at;
            }

            const part = readBytes(
                segment.path,
                at - segment.start,
                Math.min(end, to) - segment.start,
            );

            parts.push(part);
            at += part.length;
        }

        if (at < to) {
            gone += to - at;
        }

        return { bytes: Buffer.concat(parts), gone, began };
    }

    tail(
        conversationId: ConversationId,
        item: BackgroundTask,
        max: number,
    ): { text: string; clipped: boolean } {
        const end = this.end(conversationId, item);
        const from = Math.max(0, end - max * 4);
        const { bytes, gone } = this.span(conversationId, item, from, end);
        const text = this.clean(conversationId, bytes.subarray(closingHead(bytes)).toString());
        const clipped = from > 0 || gone > 0 || text.length > max;

        return { text: text.length > max ? text.slice(-max) : text, clipped };
    }

    safeRaw(conversationId: ConversationId, raw: string): number {
        const unfinished = /\u001b(\[[0-9;?]*)?$|\r$/.exec(raw);
        const head = unfinished === null ? raw : raw.slice(0, unfinished.index);
        const escape = /\u001b\[[0-9;?]*[A-Za-z]/y;
        const at: number[] = [];
        let cleaned = "";

        for (let index = 0; index < head.length;) {
            escape.lastIndex = index;

            const code = escape.exec(head);

            if (code !== null) {
                index += code[0].length;
                continue;
            }

            const char = head[index]!;

            cleaned += char === "\r" && head[index + 1] !== "\n" ? "\n" : char;
            at.push(index);
            index++;
        }

        at.push(head.length);

        return at[this.#app.hidden.safe(cleaned, conversationId)]!;
    }

    clean(conversationId: ConversationId, text: string): string {
        return this.#app.hidden.replace(
            text.replace(ANSI, "").replace(/\r(?!\n)/g, "\n"),
            conversationId,
        );
    }

    trimLog(conversationId: ConversationId, id: string): void {
        const segments = this.segments(conversationId, { id });
        let total = segments.reduce((sum, each) => sum + each.size, 0);

        while (segments.length > 2 && total > this.#maxLogBytes()) {
            const oldest = segments.shift()!;

            this.unlink(conversationId, basename(oldest.path));
            total -= oldest.size;
        }
    }

    unlink(conversationId: ConversationId, name: string): void {
        let folder: string;

        try {
            folder = this.dir(conversationId);
        } catch {
            return;
        }

        rmSync(join(folder, name), { force: true });
    }

    removeFiles(conversationId: ConversationId, ids: readonly string[] | undefined): void {
        for (const id of ids ?? []) {
            this.unlink(conversationId, `${id}.exit`);
            this.unlink(conversationId, `${id}.queued`);
            this.unlink(conversationId, `${id}.pid`);
            this.unlink(conversationId, `${id}.pids`);
            this.unlink(conversationId, `${id}.log`);

            for (const segment of this.segments(conversationId, { id })) {
                this.unlink(conversationId, basename(segment.path));
            }
        }
    }

    settled(conversationId: ConversationId, item: BackgroundTask, end: number): number {
        if (item.status !== "running" && item.status !== "starting") {
            return end;
        }

        const last = this.span(conversationId, item, Math.max(0, end - 4 * 4096), end).bytes;
        const open = openTail(last);
        const text = last.subarray(0, last.length - open).toString();

        return end - open - Buffer.byteLength(text.slice(this.safeRaw(conversationId, text)));
    }

    async read(
        conversationId: ConversationId,
        id: string,
        pin?: (range: ByteRange) => Promise<ByteRange>,
    ): Promise<{ item: BackgroundView; text: string; skipped: number } | undefined> {
        const item = await this.#stored(conversationId, id);

        if (item === undefined) {
            return undefined;
        }

        const end = this.end(conversationId, item);
        const to = this.settled(conversationId, item, end);

        const range = (await pin?.({ from: item.read, to: Math.max(item.read, to) })) ?? {
            from: item.read,
            to: Math.max(item.read, to),
        };

        if (range.to > item.read) {
            await this.#app.harness.commit(async (tx) => {
                const stored = (await tx.doc(BackgroundDoc, conversationId)).items[id];

                if (stored !== undefined && stored.read < range.to) {
                    stored.read = range.to;
                }
            }, context);
        }

        const start = Math.max(range.from, range.to - READ_CHARS * 4);
        const { bytes, gone } = this.span(conversationId, item, start, range.to);
        const head = closingHead(bytes);
        let text = this.clean(conversationId, bytes.subarray(head).toString());
        let skipped = start - range.from + gone + head;

        if (text.length > READ_CHARS) {
            skipped += Buffer.byteLength(text.slice(0, text.length - READ_CHARS));
            text = text.slice(-READ_CHARS);
        }

        return {
            item: {
                ...(await this.#current(conversationId, item)),
                read: Math.max(item.read, range.to),
            },
            text,
            skipped,
        };
    }

    async head(
        conversationId: ConversationId,
        id: string,
        bytes = 32_768,
    ): Promise<{ item: BackgroundView; text: string } | undefined> {
        const item = await this.#stored(conversationId, id);

        if (item === undefined) {
            return undefined;
        }

        const settled = this.settled(conversationId, item, this.end(conversationId, item));
        const to = Math.min(settled, bytes);
        let read = this.span(conversationId, item, 0, to).bytes;

        if (to < settled || item.status === "running" || item.status === "starting") {
            read = read.subarray(0, read.lastIndexOf(0x0a) + 1);
        }

        return {
            item: await this.#current(conversationId, item),
            text: this.clean(conversationId, read.toString()),
        };
    }

    async lines(
        conversationId: ConversationId,
        id: string,
        from: number,
        bytes = 1_048_576,
    ): Promise<{ item: BackgroundView; text: string; to: number; gone: number } | undefined> {
        const item = await this.#stored(conversationId, id);

        if (item === undefined) {
            return undefined;
        }

        const live = item.status === "running" || item.status === "starting";
        const settled = this.settled(conversationId, item, this.end(conversationId, item));
        const start = Math.min(Math.max(0, Math.floor(from) || 0), settled);
        const kept = this.segments(conversationId, item).find(
            (segment) => segment.start + segment.size > start,
        );
        const first = kept === undefined ? start : Math.max(start, kept.start);
        let size = Math.max(4096, Math.floor(bytes) || 0);

        for (;;) {
            const to = Math.min(settled, first + size);
            const { bytes: read, began } = this.span(conversationId, item, start, to);

            if (began >= to) {
                return {
                    item: await this.#current(conversationId, item),
                    text: "",
                    to,
                    gone: to - start,
                };
            }

            let head = 0;

            if (began > start) {
                const line = read.indexOf(0x0a);

                if (line < 0 && to < settled) {
                    size *= 4;
                    continue;
                }

                head = line < 0 ? read.length : line + 1;
            }

            const tail = to < settled || live ? read.lastIndexOf(0x0a) + 1 : read.length;

            if (tail <= head && to < settled) {
                size *= 4;
                continue;
            }

            const end = Math.max(head, tail);

            return {
                item: await this.#current(conversationId, item),
                text: this.clean(conversationId, read.subarray(head, end).toString()),
                to: began + end,
                gone: began - start + head,
            };
        }
    }

    async output(
        conversationId: ConversationId,
        id: string,
        options: { from?: number; chars?: number } = {},
    ): Promise<
        | { item: BackgroundView; text: string; from: number; to: number; skipped: number }
        | undefined
    > {
        const item = await this.#stored(conversationId, id);

        if (item === undefined) {
            return undefined;
        }

        const asked = Math.floor(options.chars ?? WATCH_CHARS) || WATCH_CHARS;
        const chars = Math.min(Math.max(asked, 1000), WATCH_CHARS_MAX);
        const window = Math.max(chars * 4, 4096);
        const end = this.settled(conversationId, item, this.end(conversationId, item));
        const since =
            options.from !== undefined && Number.isFinite(options.from)
                ? Math.min(Math.max(Math.floor(options.from), 0), end)
                : Math.max(0, end - window);
        let start = Math.max(since, Math.max(0, end - window));

        if (start > 0 && start < end) {
            const before = this.span(
                conversationId,
                item,
                Math.max(0, start - 4 * 4096),
                start,
            ).bytes;
            const open = openTail(before);
            const prefix = before.subarray(0, before.length - open).toString();

            start -= open + Buffer.byteLength(prefix.slice(this.safeRaw(conversationId, prefix)));
        }

        const { bytes, began } = this.span(conversationId, item, start, end);
        let head = closingHead(bytes);

        if (start > since && head < bytes.length) {
            const line = bytes.indexOf(0x0a, head);

            if (line >= 0 && line - head < WATCH_LINE) {
                head = line + 1;
            }
        }

        let text = this.clean(conversationId, bytes.subarray(head).toString());
        let at = Math.min(began + head, end);

        if (text.length > chars) {
            const cut = text.length - chars;
            const line = text.indexOf("\n", cut);
            const from = line >= 0 && line - cut < WATCH_LINE ? line + 1 : cut;

            at += Buffer.byteLength(text.slice(0, from));
            text = text.slice(from);
        }

        return {
            item: await this.#current(conversationId, item),
            text,
            from: at,
            to: end,
            skipped: Math.max(0, at - since),
        };
    }
}
