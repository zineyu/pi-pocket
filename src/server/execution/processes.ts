/**
 * A stop must never hit a process that is not the task's: each process is known by its pid and its start time.
 * Linux and macOS run a task as the leader of its own process group; its marker in the environment finds what left it.
 * Windows has no groups, signals, or readable environments: a task is its first process, its descendants, and a job
 * object, and a PowerShell helper ends a process only through a handle whose start time it checked.
 */
import { DarwinTable, LinuxTable, PosixProcesses } from "./processes-posix.ts";
import {
    BACKGROUND_MARKER,
    type Signal,
    type TaskProcesses,
    type TaskRef,
} from "./processes-shared.ts";
import { WindowsProcesses } from "./processes-windows.ts";

export {
    BACKGROUND_MARKER,
    LinuxTable,
    PosixProcesses,
    WindowsProcesses,
    type Signal,
    type TaskProcesses,
    type TaskRef,
};

export function taskProcesses(platform: NodeJS.Platform = process.platform): TaskProcesses {
    switch (platform) {
        case "win32":
            return new WindowsProcesses();
        case "darwin":
            return new PosixProcesses(new DarwinTable());
        default:
            return new PosixProcesses(new LinuxTable());
    }
}
