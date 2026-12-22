/**
 * Shared types and process-spawning primitives for platform task process managers.
 */
import { type ChildProcess, spawn } from "node:child_process";

export const BACKGROUND_MARKER = "PI_POCKET_BACKGROUND";

export type TaskRef = {
    /** 0 while it is not known. */
    pid: number;
    startTicks?: number;
    boot?: string;
    marker: string;
    files: string;
    startedAt: number;
};

export type Signal = "SIGTERM" | "SIGKILL";

export interface TaskProcesses {
    /** A task from another boot has no process left. */
    readonly boot: string | undefined;
    unsupported(): Promise<string | undefined>;
    shell(): string | undefined;
    spawn(
        script: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        task: TaskRef,
        authorize?: () => void,
    ): Promise<{ pid: number; start?: number }>;
    /** Undefined when the process table cannot establish whether the task has members. */
    members(task: TaskRef, fresh?: boolean): Promise<number[] | undefined>;
    /** At once, from what is known now: for a count while the watches are off. */
    aliveSync(task: TaskRef): boolean;
    /** The processes with the task's marker that run outside its group. */
    left(task: TaskRef): Promise<number[]>;
    stillLeft(task: TaskRef, pids: readonly number[]): Promise<number[]>;
    signal(task: TaskRef, name: Signal, authorize?: () => void): Promise<void>;
    /** Before the task's record: a stop came first, or the record failed. */
    killSpawned(task: TaskRef, pid: number): Promise<void>;
    /** A start a crash cut off. Null means no process; undefined means the backend cannot tell. */
    find(task: TaskRef): Promise<{ pid: number; start?: number } | null | undefined>;
    /**
     * The CPU time of the task in seconds: the processes of its group and every process they started, also in a group
     * of its own (`timeout`, `setsid`), with the children they waited for. Undefined where it cannot be read (only Linux
     * reads it).
     */
    cpu?(task: TaskRef): Promise<number | undefined>;
    close(): void;
}

export function kill(pid: number, name: Signal | 0): boolean | undefined {
    try {
        process.kill(pid, name);

        return true;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;

        if (code === "ESRCH") {
            return false;
        }

        return code === "EPERM" && name === 0 ? true : undefined;
    }
}

export function spawnDetached(
    shell: string,
    script: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
): ChildProcess {
    const child = spawn(shell, ["-c", script], {
        cwd,
        detached: true,
        stdio: "ignore",
        env,
        windowsHide: true,
    });

    child.on("error", () => {});

    if (child.pid === undefined) {
        throw new Error("The command could not start: no bash on this machine?");
    }

    child.unref();

    return child;
}

/** `cpu`: user and system time, its own and its waited-for children's, in the table's `ticks`. `ppid`: its parent. */
