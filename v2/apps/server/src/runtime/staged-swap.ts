import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export interface SyncSwapDirectoryOptions {
    dirMode?: number | null;
    stagingParent?: string;
    createStagingDir?: boolean;
    rejectSymlinkParent?: boolean | string;
    rejectSymlinkTarget?: boolean | string;
    afterSwap?: () => void;
}

export interface SwapDirectoryOptions extends SyncSwapDirectoryOptions {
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

/** Refuse any symlink in a populated staging tree before it can be swapped into place. */
function rejectSymlinksInTree(root: string): void {
    const stack = [root];

    while (stack.length > 0) {
        const current = stack.pop()!;
        const entry = lstatSync(current);

        if (entry.isSymbolicLink()) {
            throw new Error(`${current} is a symbolic link; refusing to install it`);
        }

        if (entry.isDirectory()) {
            for (const name of readdirSync(current)) {
                stack.push(join(current, name));
            }
        }
    }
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
    rejectSymlinksInTree(state.staging);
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
    try {
        if (state.swapped && existsSync(target)) {
            rmSync(target, { recursive: true, force: true });
            state.swapped = false;
        }

        if (state.aside && existsSync(state.retired) && !existsSync(target)) {
            renameSync(state.retired, target);
            state.aside = false;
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

export function swapDirectorySync(
    target: string,
    populate: (stagingDir: string) => void,
    options: SyncSwapDirectoryOptions = {},
): void {
    const state = prepareSwap(target, options);

    try {
        populate(state.staging);
        rejectSymlinksInTree(state.staging);
        commitSwap(target, state, options);
    } catch (error) {
        rollbackSwap(target, state);

        throw error;
    } finally {
        cleanupSwap(target, state);
    }
}

export async function swapDirectory(
    target: string,
    populate: (stagingDir: string) => void | Promise<void>,
    options: SwapDirectoryOptions = {},
): Promise<void> {
    const state = prepareSwap(target, options);

    try {
        await populate(state.staging);
        rejectSymlinksInTree(state.staging);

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
