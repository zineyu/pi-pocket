/**
 * Atomic directory installation via a hidden sibling staging folder, symlink checks, and retired-copy rollback.
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface SyncSwapDirectoryOptions {
    /** Permission mode for newly created parent / staging folders; defaults to `0o700`. Pass `null` for umask default. */
    dirMode?: number | null;
    /** Directory where temporary staging & retired folders live; defaults to `dirname(target)`. */
    stagingParent?: string;
    /** Create `staging` before invoking `populate`; defaults to `true`. */
    createStagingDir?: boolean;
    /** Reject if `dirname(target)` is a symlink; defaults to `true`. Pass a string for a custom error message. */
    rejectSymlinkParent?: boolean | string;
    /** Reject if `target` is a symlink; defaults to `true`. Pass a string for a custom error message. */
    rejectSymlinkTarget?: boolean | string;
    /** Hook called immediately after `renameSync(staging, target)`. */
    afterSwap?: () => void;
}

export interface SwapDirectoryOptions extends SyncSwapDirectoryOptions {
    /** Optional critical-section wrapper (e.g. a swap lock) around the atomic rename + `afterSwap`. */
    aroundSwap?: (performSwap: () => void) => void | Promise<void>;
}

interface SwapState {
    staging: string;
    retired: string;
    aside: boolean;
    swapped: boolean;
}

function symlinkError(option: boolean | string | undefined, fallback: string): Error {
    return new Error(typeof option === "string" ? option : fallback);
}

function mkdirWithMode(dir: string, dirMode: number | null): void {
    mkdirSync(dir, {
        recursive: true,
        ...(dirMode !== null ? { mode: dirMode } : {}),
    });
}

function prepareSwap(target: string, options: SyncSwapDirectoryOptions): SwapState {
    const parent = dirname(target);
    const stagingParent = options.stagingParent ?? parent;
    const dirMode = options.dirMode === undefined ? 0o700 : options.dirMode;

    mkdirWithMode(parent, dirMode);

    if (stagingParent !== parent) {
        mkdirWithMode(stagingParent, dirMode);
    }

    if (options.rejectSymlinkParent !== false && lstatSync(parent).isSymbolicLink()) {
        throw symlinkError(
            options.rejectSymlinkParent,
            `${parent} is a symbolic link; refusing to install into it`,
        );
    }

    if (
        options.rejectSymlinkTarget !== false &&
        lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
        throw symlinkError(
            options.rejectSymlinkTarget,
            `${target} is a symbolic link; refusing to replace it`,
        );
    }

    const suffix = `${process.pid}-${randomUUID()}`;
    const name = basename(target);
    const staging = join(stagingParent, `.${name}.staging-${suffix}`);
    const retired = join(stagingParent, `.${name}.replaced-${suffix}`);

    if (options.createStagingDir !== false) {
        mkdirWithMode(staging, dirMode);
    }

    return { staging, retired, aside: false, swapped: false };
}

function commitSwap(target: string, state: SwapState, options: SyncSwapDirectoryOptions): void {
    const existing = lstatSync(target, { throwIfNoEntry: false });

    if (existing !== undefined) {
        if (options.rejectSymlinkTarget !== false && existing.isSymbolicLink()) {
            throw symlinkError(
                options.rejectSymlinkTarget,
                `${target} is a symbolic link; refusing to replace it`,
            );
        }

        renameSync(target, state.retired);
        state.aside = true;
    }

    renameSync(state.staging, target);
    state.swapped = true;
    options.afterSwap?.();
}

function rollbackSwap(target: string, state: SwapState): void {
    if (!state.aside || !existsSync(state.retired)) {
        return;
    }

    try {
        if (state.swapped) {
            rmSync(target, { recursive: true, force: true });
        }

        if (!existsSync(target)) {
            renameSync(state.retired, target);
            state.aside = false;
            state.swapped = false;
        }
    } catch {
        // Best-effort rollback: the retired folder stays beside target for manual recovery.
    }
}

function cleanupSwap(target: string, state: SwapState): void {
    rmSync(state.staging, { recursive: true, force: true });

    if (state.aside && existsSync(state.retired) && existsSync(target)) {
        try {
            rmSync(state.retired, { recursive: true, force: true });
        } catch {
            // Best-effort cleanup after successful swap.
        }
    }
}

/** Populate a sibling staging folder synchronously and swap it atomically into `target`. */
export function swapDirectorySync(
    target: string,
    populate: (stagingDir: string) => void,
    options: SyncSwapDirectoryOptions = {},
): void {
    const state = prepareSwap(target, options);

    try {
        populate(state.staging);
        commitSwap(target, state, options);
    } catch (error) {
        rollbackSwap(target, state);

        throw error;
    } finally {
        cleanupSwap(target, state);
    }
}

/** Populate a sibling staging folder and swap it atomically into `target` with symlink checks and rollback. */
export async function swapDirectory(
    target: string,
    populate: (stagingDir: string) => void | Promise<void>,
    options: SwapDirectoryOptions = {},
): Promise<void> {
    const state = prepareSwap(target, options);

    try {
        await populate(state.staging);

        const performSwap = () => commitSwap(target, state, options);

        if (options.aroundSwap !== undefined) {
            await options.aroundSwap(performSwap);
        } else {
            performSwap();
        }
    } catch (error) {
        rollbackSwap(target, state);

        throw error;
    } finally {
        cleanupSwap(target, state);
    }
}
