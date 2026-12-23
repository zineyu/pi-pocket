/**
 * Default worktree probes owned outside the worktree subsystem: pending-creation records from `worktree-pending`
 * (written by session commands) and live background task state from the background module.
 */
import { lstatSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
    liveBackgroundTaskState,
    type LiveBackgroundTaskStateDeps,
} from "../execution/background/index.ts";
import { openNoFollow } from "../infra/no-follow.ts";
import type { Worktree } from "./worktrees/index.ts";
import type { PendingWorktreeRecord, WorktreeProbes } from "./worktrees/probes.ts";

const MAX_PENDING_JSON_BYTES = 64 * 1024;
const DEFAULT_MAX_PENDING_RECORDS = 200;

export function hasPendingWorktreeFile(dataDir: string, name: string): boolean {
    if (name === "" || name === "." || name === ".." || basename(name) !== name) {
        return true;
    }

    const folder = join(dataDir, "worktree-pending");

    return (
        lstatSync(join(folder, `${name}.json`), { throwIfNoEntry: false }) !== undefined ||
        lstatSync(join(folder, `.${name}.tmp`), { throwIfNoEntry: false }) !== undefined
    );
}

export async function readPendingWorktreeRecords(
    dataDir: string,
    maxRecords: number = DEFAULT_MAX_PENDING_RECORDS,
): Promise<PendingWorktreeRecord[]> {
    const folder = join(dataDir, "worktree-pending");
    const records: PendingWorktreeRecord[] = [];
    let dir;

    try {
        dir = await opendir(folder);
    } catch {
        return records;
    }

    try {
        for await (const entry of dir) {
            if (records.length >= maxRecords) {
                break;
            }

            if (
                !entry.name.endsWith(".json") ||
                entry.name.startsWith(".") ||
                entry.isSymbolicLink()
            ) {
                continue;
            }

            const full = join(folder, entry.name);
            const fallbackName = entry.name.slice(0, -".json".length);
            let handle;

            try {
                handle = await openNoFollow(full);
                const info = await handle.stat();

                if (!info.isFile() || info.size > MAX_PENDING_JSON_BYTES) {
                    records.push({ fileName: entry.name, name: fallbackName });
                    continue;
                }

                const buf = Buffer.alloc(info.size);
                const { bytesRead } = await handle.read(buf, 0, info.size, 0);
                const raw = JSON.parse(buf.subarray(0, bytesRead).toString("utf8")) as unknown;
                const obj =
                    raw !== null && typeof raw === "object" && !Array.isArray(raw)
                        ? (raw as Record<string, unknown>)
                        : undefined;
                const sanitized: Partial<Worktree> = {};

                if (obj !== undefined) {
                    if (typeof obj.path === "string") {
                        sanitized.path = obj.path;
                    }

                    if (typeof obj.branch === "string") {
                        sanitized.branch = obj.branch;
                    }

                    if (typeof obj.source === "string") {
                        sanitized.source = obj.source;
                    }

                    if (typeof obj.base === "string") {
                        sanitized.base = obj.base;
                    }

                    if (typeof obj.gitDir === "string") {
                        sanitized.gitDir = obj.gitDir;
                    }
                }

                const name =
                    sanitized.path !== undefined && basename(sanitized.path) !== ""
                        ? basename(sanitized.path)
                        : fallbackName;

                records.push({ fileName: entry.name, name, worktree: sanitized });
            } catch {
                records.push({ fileName: entry.name, name: fallbackName });
            } finally {
                await handle?.close().catch(() => undefined);
            }
        }
    } catch {
        // Ignore directory iteration errors after partial reads.
    }

    return records;
}

export interface WorktreeProbeDeps {
    readonly dataDir: string;
    conversationsOf(id: ConversationId): ConversationId[];
    readonly background: {
        list(id: ConversationId): Promise<readonly { status?: string; left?: readonly number[] }[]>;
    };
}

export function createWorktreeProbes(deps: WorktreeProbeDeps): WorktreeProbes {
    return {
        backgroundState: (id, options) =>
            liveBackgroundTaskState(deps as unknown as LiveBackgroundTaskStateDeps, id, options),
        hasPendingWorktree: (name) => hasPendingWorktreeFile(deps.dataDir, name),
        readPendingWorktrees: (maxRecords) => readPendingWorktreeRecords(deps.dataDir, maxRecords),
    };
}
