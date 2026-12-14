/** One process per data directory, with one JSON lock file holding the pid and Linux process identity. */
import { closeSync, fstatSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const INCOMPLETE_LOCK_GRACE_MS = 10_000;

interface Lock {
    pid: number | undefined;
    startTime?: string;
    bootId?: string;
    mtimeMs: number;
}

interface Identity {
    version: 1;
    pid: number;
    startTime?: string;
    bootId?: string;
}

/** Linux stat's comm field can contain spaces and parentheses. Fields after its final ')' start at field 3. */
function processIdentity(pid: number): Pick<Identity, "startTime" | "bootId"> {
    const identity: Pick<Identity, "startTime" | "bootId"> = {};

    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const end = stat.lastIndexOf(")");
        const startTime =
            end === -1
                ? undefined
                : stat
                      .slice(end + 2)
                      .trim()
                      .split(/\s+/)[19];

        if (startTime !== undefined && /^\d+$/.test(startTime)) {
            identity.startTime = startTime;
        }
    } catch {
        // Without readable process evidence, a live pid must remain occupied.
    }

    try {
        identity.bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    } catch {
        // Non-Linux systems do not have /proc. They retain the live-pid fallback.
    }

    return identity;
}

/** Read the lock file in place so a replaced path cannot combine one lock's pid with another lock's generation. */
function readLock(lockFile: string): Lock | undefined {
    let fd: number;

    try {
        fd = openSync(lockFile, "r");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return undefined;
        }

        throw error;
    }

    try {
        const stat = fstatSync(fd);
        const text = readFileSync(fd, "utf8");

        try {
            const value = JSON.parse(text) as Partial<Identity>;
            const pid =
                value?.version === 1 &&
                typeof value.pid === "number" &&
                Number.isSafeInteger(value.pid) &&
                value.pid > 0
                    ? value.pid
                    : undefined;
            const startTime =
                typeof value.startTime === "string" && /^\d+$/.test(value.startTime)
                    ? value.startTime
                    : undefined;
            const bootId =
                typeof value.bootId === "string" &&
                /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.bootId)
                    ? value.bootId
                    : undefined;

            return { pid, ...(startTime === undefined ? {} : { startTime }), ...(bootId === undefined ? {} : { bootId }), mtimeMs: stat.mtimeMs };
        } catch {
            return { pid: undefined, mtimeMs: stat.mtimeMs };
        }
    } finally {
        closeSync(fd);
    }
}

function lockHolder(lock: Lock): boolean {
    if (lock.pid === undefined) {
        // Protect exclusive creation's short publication window, but recover old damage after an unattended crash.
        if (Date.now() - lock.mtimeMs < INCOMPLETE_LOCK_GRACE_MS) {
            throw new Error(
                "Pi Pocket's lock is incomplete or damaged and still recent. Try again shortly.",
            );
        }

        return false;
    }

    try {
        process.kill(lock.pid, 0);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
            return false;
        }

        // EPERM and other uncertain failures are not evidence that the holder has stopped.
    }

    const current = processIdentity(lock.pid);

    if (
        (lock.startTime !== undefined &&
            current.startTime !== undefined &&
            lock.startTime !== current.startTime) ||
        (lock.bootId !== undefined && current.bootId !== undefined && lock.bootId !== current.bootId)
    ) {
        return false;
    }

    // Keep live holders when evidence is missing or too close in time, regardless of their executable name.
    return true;
}

/** Check that the lock file is the same one before cleanup. This is not an atomic compare-and-unlink operation. */
function release(lockFile: string, owned: Identity): void {
    const current = readLock(lockFile);

    if (
        current === undefined ||
        current.pid !== owned.pid ||
        current.startTime !== owned.startTime ||
        current.bootId !== owned.bootId
    ) {
        return;
    }

    rmSync(lockFile, { force: true });
}

/** Take the lock for this process, or throw when another live one holds it. Return this acquisition's cleanup. */
export function takeLock(lockFile: string): () => void {
    const previous = readLock(lockFile);

    if (previous !== undefined) {
        if (lockHolder(previous)) {
            throw new Error(
                `Pi Pocket is already running on this data directory (pid ${previous.pid}). If it is not, delete ${lockFile}.`,
            );
        }

        rmSync(lockFile, { force: true });
    }

    const owned: Identity = {
        version: 1,
        pid: process.pid,
        ...processIdentity(process.pid),
    };

    try {
        writeFileSync(lockFile, `${JSON.stringify(owned)}\n`, { flag: "wx", mode: 0o600 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            throw error;
        }

        throw new Error(
            "Pi Pocket is already running on this data directory: another one started at the same moment.",
        );
    }

    return () => release(lockFile, owned);
}
