/**
 * Linux and macOS process-group tracking for background tasks.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
    BACKGROUND_MARKER,
    kill,
    type Signal,
    spawnDetached,
    type TaskProcesses,
    type TaskRef,
} from "./processes-shared.ts";

type Proc = {
    pid: number;
    pgid: number;
    state: string;
    start: number;
    cpu?: number;
    ppid?: number;
};

const gone = (info: Proc) => info.state === "Z" || info.state === "X";

/** A read the view cannot answer yet (macOS) is noted; `fill` fetches it, and the look runs again. */
interface ProcTable {
    readonly boot: string | undefined;
    /** Start times in whole seconds (macOS): a reused pid can have the same start, so a leader needs the marker too. */
    readonly coarse: boolean;
    /** Clock ticks in a second of `Proc.cpu`, where the table reads CPU time. */
    readonly ticks?: number;
    unsupported(): string | undefined;
    begin(): void;
    stat(pid: number, fresh?: boolean): Proc | undefined;
    list(fresh: boolean): Proc[];
    zombiesOnly?(task: TaskRef): boolean;
    /** `guess`: the answer while the environment is not read yet (macOS). */
    marked(pid: number, marker: string, guess?: boolean): boolean;
    /** Optional fast path when a `Proc` record (with `ppid` and `start`) is already known from `list()`. */
    markedProc?(proc: Proc, marker: string): boolean;
    /** False when the reads since `begin` missed nothing. */
    fill(): Promise<boolean>;
    known(): boolean;
    forget(): void;
}

/** A filtered process directory can silently omit a live member, even when every stat succeeds. */
function unrestrictedProc(proc: string): boolean {
    const status = readFileSync(`${proc}/self/status`, "utf8");

    if (status.match(/^NSpid:([^\n]*)$/m)?.[1]?.trim() !== String(process.pid)) {
        return false;
    }

    let found = false;

    for (const line of readFileSync(`${proc}/self/mountinfo`, "utf8").split("\n")) {
        const [, , , root, path] = line.split(" ");

        if (path === "/proc") {
            if (found || root !== "/" || !line.includes(" - proc ") || line.includes("hidepid=")) {
                return false;
            }

            found = true;
        } else if (/^\/proc\/(?:\d+|self|thread-self|stat)(?:\/|$)/.test(path ?? "")) {
            return false;
        }
    }

    return found;
}

export class LinuxTable implements ProcTable {
    readonly coarse = false;
    /** `/proc` counts CPU time in USER_HZ, which is 100 on each architecture Linux runs on today. */
    readonly ticks = 100;
    readonly boot: string | undefined;
    readonly #proc: string;
    readonly #now: () => number;
    readonly #selfStart: number | undefined;
    #zombieBackoff = new Map<number, number>();

    constructor(proc = "/proc", now = () => performance.now()) {
        this.#proc = proc;
        this.#now = now;
        this.#selfStart = proc === "/proc" ? this.stat(process.pid)?.start : undefined;

        try {
            this.boot = readFileSync(`${proc}/sys/kernel/random/boot_id`, "utf8").trim();
        } catch {
            this.boot = undefined;
        }
    }

    #scan: { at: number; all: Proc[] } | undefined;
    /**
     * Real Linux `/proc` cache of PIDs confirmed to carry no `PI_POCKET_BACKGROUND=` marker, keyed by `pid -> start`.
     * Existing non-background processes never gain a background task marker without a new PID/start.
     */
    #unmarked = new Map<number, number>();

    unsupported(): string | undefined {
        return existsSync(`${this.#proc}/self/stat`)
            ? undefined
            : "Background tasks need Linux with /proc, macOS, or Windows: they follow their processes through /proc here.";
    }

    begin(): void {}

    stat(pid: number): (Proc & { sid: number; threads: number }) | undefined {
        try {
            const text = readFileSync(`${this.#proc}/${pid}/stat`, "utf8");
            // After the name, which can hold spaces and parentheses: state (3), ppid (4), pgrp (5), …, starttime (22).
            const rest = text.slice(text.lastIndexOf(")") + 2).split(" ");

            const [state, ppid, pgid, sid] = rest;
            const threads = rest[17];
            const start = rest[19];
            // utime, stime, cutime, cstime (14 to 17): read apart, so a field that is not a count changes nothing else.
            const times = rest.slice(11, 15).map(Number);
            const cpu = times.every((each) => Number.isSafeInteger(each) && each >= 0)
                ? times.reduce((sum, each) => sum + each, 0)
                : undefined;

            if (
                !text.startsWith(`${pid} (`) ||
                !/^[A-Za-z]$/.test(state ?? "") ||
                ![pgid, sid, threads, start].every((field) => /^\d+$/.test(field ?? ""))
            ) {
                return undefined;
            }

            return {
                pid,
                state: state!,
                pgid: Number(pgid),
                sid: Number(sid),
                threads: Number(threads),
                start: Number(start),
                ...(cpu === undefined ? {} : { cpu }),
                ...(/^\d+$/.test(ppid ?? "") ? { ppid: Number(ppid) } : {}),
            };
        } catch {
            return undefined;
        }
    }

    /** Shared by the watches that look in the same moment. */
    list(fresh: boolean): Proc[] {
        const now = Date.now();

        if (!fresh && this.#scan !== undefined && now - this.#scan.at < 250) {
            return this.#scan.all;
        }

        const all: Proc[] = [];

        for (const name of readdirSync(this.#proc)) {
            if (/^\d+$/.test(name)) {
                const info = this.stat(Number(name));

                if (info !== undefined) {
                    all.push(info);
                }
            }
        }

        this.#scan = { at: now, all };

        if (this.#unmarked.size > 0) {
            const livePids = new Set(all.map((each) => each.pid));

            for (const pid of this.#unmarked.keys()) {
                if (!livePids.has(pid)) {
                    this.#unmarked.delete(pid);
                }
            }
        }

        return all;
    }

    zombiesOnly(task: TaskRef): boolean {
        const now = this.#now();

        for (const [pid, until] of this.#zombieBackoff) {
            if (until > now) {
                break;
            }

            this.#zombieBackoff.delete(pid);
        }

        // Only suppress a costly failed check. A positive observation must always be fresh.
        if (this.#zombieBackoff.has(task.pid) || this.#zombieBackoff.size >= 128) {
            return false;
        }

        if (this.#scanZombies(task)) {
            return true;
        }

        this.#zombieBackoff.set(task.pid, this.#now() + 2000);

        return false;
    }

    /** A bounded, uncached liveness check, never evidence for sending a signal. */
    #scanZombies(task: TaskRef): boolean {
        if (
            !task.startTicks ||
            !Number.isSafeInteger(task.startTicks) ||
            task.startTicks < 0 ||
            !task.boot ||
            task.boot !== this.boot
        ) {
            return false;
        }

        const forks = () =>
            readFileSync(`${this.#proc}/stat`, "utf8").match(/^processes (\d+)$/m)?.[1];

        try {
            if (!unrestrictedProc(this.#proc)) {
                return false;
            }

            const before = forks();
            let witness: Proc | undefined;

            if (before === undefined) {
                return false;
            }

            for (const name of readdirSync(this.#proc)) {
                if (!/^\d+$/.test(name)) {
                    continue;
                }

                const info = this.stat(Number(name));

                if (
                    !info ||
                    (info.pid === task.pid &&
                        (info.start !== task.startTicks ||
                            info.pgid !== task.pid ||
                            info.sid !== task.pid))
                ) {
                    return false;
                }

                // A live process in this session could join the group. An exited main thread anywhere
                // can hide executable daemon threads from the separate marker scan.
                if (gone(info) ? info.threads !== 1 : info.sid === task.pid) {
                    return false;
                }

                if (info.pgid === task.pid) {
                    if (info.sid !== task.pid || info.start < task.startTicks) {
                        return false;
                    }

                    witness = info;
                }
            }

            if (!witness) {
                return false;
            }

            const last = this.stat(witness.pid);

            // Births during enumeration can escape its PID list. Unrelated births also force a later retry.
            return (
                last !== undefined &&
                last.start === witness.start &&
                last.pgid === task.pid &&
                last.sid === task.pid &&
                gone(last) &&
                last.threads === 1 &&
                unrestrictedProc(this.#proc) &&
                before === forks()
            );
        } catch {
            return false;
        }
    }

    marked(pid: number, marker: string): boolean {
        try {
            const text = readFileSync(`${this.#proc}/${pid}/environ`, "utf8");
            const needle = `${BACKGROUND_MARKER}=${marker}`;

            return hasEnvironEntry(text, needle);
        } catch {
            return false;
        }
    }

    markedProc(proc: Proc, marker: string): boolean {
        // Only cache processes that started strictly before this server process: they cannot be mid-fork/exec of a new
        // child, and any surviving background job from before a restart already carries its marker in environ.
        const cacheable =
            this.#selfStart !== undefined &&
            proc.start < this.#selfStart &&
            proc.ppid !== process.pid;

        if (cacheable && this.#unmarked.get(proc.pid) === proc.start) {
            return false;
        }

        try {
            const text = readFileSync(`${this.#proc}/${proc.pid}/environ`, "utf8");

            if (cacheable && !text.includes(`${BACKGROUND_MARKER}=`)) {
                this.#unmarked.set(proc.pid, proc.start);

                return false;
            }

            return hasEnvironEntry(text, `${BACKGROUND_MARKER}=${marker}`);
        } catch (error) {
            // Different-UID processes (EACCES) can never be our spawned background tasks.
            if (cacheable && (error as NodeJS.ErrnoException)?.code === "EACCES") {
                this.#unmarked.set(proc.pid, proc.start);
            }

            return false;
        }
    }

    async fill(): Promise<boolean> {
        return false;
    }

    known(): boolean {
        return true;
    }

    forget(): void {
        this.#scan = undefined;
    }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ps`'s `lstart` in the C locale and UTC, such as `Thu Nov 20 20:01:02 2026`, in seconds since 1970. */
function parseLstart(text: string): number | undefined {
    const parts = /^\w{3}\s+(\w{3})\s+(\d+)\s+(\d+):(\d+):(\d+)\s+(\d+)$/.exec(text.trim());
    const month = MONTHS.indexOf(parts?.[1] ?? "");

    if (parts === null || month < 0) {
        return undefined;
    }

    const [, , day, hours, minutes, seconds, year] = parts.map(Number);

    return Date.UTC(year!, month, day, hours, minutes, seconds) / 1000;
}

function run(file: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, {
            stdio: ["ignore", "pipe", "ignore"],
            env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
        });
        const chunks: Buffer[] = [];
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);

        child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", (code) => {
            clearTimeout(timer);

            // `ps -p` exits 1 when a process it was asked about is gone: what it printed still holds.
            if (code === 0 || code === 1) {
                resolve(Buffer.concat(chunks).toString("utf8"));
            } else {
                reject(new Error(`${file} exited with code ${code}`));
            }
        });
    });
}

function byProcess(text: string): Map<string, string> {
    const lines = new Map<string, string>();

    for (const line of text.split("\n")) {
        const parts = /^\s*(\d+) (\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d+) (.*)$/.exec(line);
        const start = parts === null ? undefined : parseLstart(parts[2]!);

        if (parts !== null && start !== undefined) {
            lines.set(`${parts[1]}:${start}`, parts[3]!);
        }
    }

    return lines;
}

export class DarwinTable implements ProcTable {
    readonly coarse = true;
    readonly boot = (() => {
        const read = spawnSync("sysctl", ["-n", "kern.bootsessionuuid"], {
            encoding: "utf8",
            timeout: 5000,
        });

        return read.status === 0 && read.stdout.trim() !== "" ? read.stdout.trim() : undefined;
    })();

    #scan: { at: number; all: Proc[]; byPid: Map<number, Proc> } | undefined;
    /** By `pid:start`: an environment cannot change once the process runs. */
    #env = new Map<string, string>();
    #epoch = 0;
    #wantScan = false;
    #wantEnv = new Set<number>();
    #failed: string | undefined;

    unsupported(): string | undefined {
        return this.#failed;
    }

    begin(): void {
        this.#epoch = performance.now();
        this.#wantScan = false;
        this.#wantEnv.clear();
    }

    #table(fresh: boolean): Map<number, Proc> {
        const scan = this.#scan;

        if (
            scan === undefined ||
            (fresh ? scan.at < this.#epoch : performance.now() - scan.at >= 250)
        ) {
            this.#wantScan = true;
        }

        return scan?.byPid ?? new Map();
    }

    stat(pid: number, fresh = false): Proc | undefined {
        const found = this.#table(fresh).get(pid);

        // Not in a table from before this look: it may have started since.
        if (found === undefined && (this.#scan?.at ?? 0) < this.#epoch) {
            this.#wantScan = true;
        }

        return found;
    }

    list(fresh: boolean): Proc[] {
        this.#table(fresh);

        return this.#scan?.all ?? [];
    }

    marked(pid: number, marker: string, guess?: boolean): boolean {
        const info = this.#scan?.byPid.get(pid);

        if (info === undefined) {
            return false;
        }

        const env = this.#env.get(`${pid}:${info.start}`);

        if (env === undefined) {
            if (guess !== undefined) {
                return guess;
            }

            this.#wantEnv.add(pid);

            return false;
        }

        const entry = ` ${BACKGROUND_MARKER}=${marker}`;
        let at = env.indexOf(entry);

        while (at >= 0) {
            const end = at + entry.length;

            if (end === env.length || env[end] === " ") {
                return true;
            }

            at = env.indexOf(entry, at + 1);
        }

        return false;
    }

    async fill(): Promise<boolean> {
        let filled = false;

        if (this.#wantScan) {
            await this.#rescan();
            filled = true;
        }

        if (this.#wantEnv.size > 0) {
            await this.#readEnv([...this.#wantEnv]);
            filled = true;
        }

        this.#wantScan = false;
        this.#wantEnv.clear();

        return filled;
    }

    async #rescan(): Promise<void> {
        const at = performance.now();
        let text: string;

        try {
            text = await run("/bin/ps", ["-A", "-o", "pid=,pgid=,stat=,lstart="]);
            this.#failed = undefined;
        } catch (error) {
            this.#failed = `Background tasks could not read the process table with ps: ${(error as Error).message}`;

            throw error;
        }

        const all: Proc[] = [];
        const table = new Map<number, Proc>();

        for (const line of text.split("\n")) {
            const parts = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
            const start = parts === null ? undefined : parseLstart(parts[4]!);

            if (parts !== null && start !== undefined) {
                const info = {
                    pid: Number(parts[1]),
                    pgid: Number(parts[2]),
                    state: parts[3]![0] ?? "",
                    start,
                };

                if (!gone(info)) {
                    all.push(info);
                    table.set(info.pid, info);
                }
            }
        }

        this.#scan = { at, all, byPid: table };

        for (const key of this.#env.keys()) {
            const [pid, start] = key.split(":").map(Number);

            if (table.get(pid!)?.start !== start) {
                this.#env.delete(key);
            }
        }
    }

    /**
     * `ps -E` adds the environment to the command; the command alone, from a second `ps`, is cut off, so an argument
     * that names the marker is no marker. A process of another user shows no environment.
     */
    async #readEnv(pids: number[]): Promise<void> {
        const list = pids.join(",");
        const [withEnv, plain] = await Promise.all([
            run("/bin/ps", ["-E", "-ww", "-o", "pid=,lstart=,command=", "-p", list]),
            run("/bin/ps", ["-ww", "-o", "pid=,lstart=,command=", "-p", list]),
        ]);
        const envs = byProcess(withEnv);
        const commands = byProcess(plain);

        // Kept by the start each line says, so an environment is never taken for that of a process that had the pid.
        for (const pid of pids) {
            const info = this.#scan?.byPid.get(pid);

            if (info === undefined) {
                continue;
            }

            const key = `${pid}:${info.start}`;
            const full = envs.get(key);
            const command = commands.get(key);

            // A process that ran `exec` between the two reads shows two commands: it is read again at the next look.
            if (full !== undefined && command !== undefined && full.startsWith(command)) {
                this.#env.set(key, full.slice(command.length));
            } else if (full === undefined && command === undefined) {
                this.#env.set(key, "");
            }
        }
    }

    known(): boolean {
        return this.#scan !== undefined;
    }

    forget(): void {
        this.#scan = undefined;
        this.#env.clear();
    }
}

function ownsLeader(
    table: ProcTable,
    item: TaskRef,
    leader: Proc | undefined,
    guess?: boolean,
): boolean {
    return (
        leader !== undefined &&
        !gone(leader) &&
        leader.pid === item.pid &&
        leader.pgid === item.pid &&
        leader.start === item.startTicks &&
        (!table.coarse || table.marked(leader.pid, item.marker, guess))
    );
}

const zombieCandidate = Symbol("zombie group");

/** Once the leader is gone, a member counts only while one carries the marker: a group id can be reused. */
function groupMembers(
    table: ProcTable,
    item: TaskRef,
    fresh: boolean,
    guess?: boolean,
): number[] | undefined | typeof zombieCandidate {
    if (item.pid <= 0 || (item.boot !== undefined && item.boot !== table.boot)) {
        return [];
    }

    const exists = kill(-item.pid, 0);

    if (exists !== true) {
        return exists === false ? [] : undefined;
    }

    const first = table.stat(item.pid, fresh);

    if (ownsLeader(table, item, first, guess)) {
        return [item.pid];
    }

    let group: Proc[];

    try {
        group = table.list(fresh).filter((each) => each.pgid === item.pid);

        // A scan from before the task started does not know it yet.
        if (group.length === 0 && !fresh) {
            group = table.list(true).filter((each) => each.pgid === item.pid);
        }
    } catch {
        return undefined;
    }

    if (group.length === 0) {
        return kill(-item.pid, 0) === false ? [] : undefined;
    }

    const leader = group.find((each) => each.pid === item.pid);

    const reused = (info: Proc | undefined) =>
        info !== undefined && item.startTicks !== undefined && info.start !== item.startTicks;
    const marked = (each: Proc) => table.marked(each.pid, item.marker, guess);

    if (reused(first) || reused(leader)) {
        // A marked process in a reused group can be stopped individually, but never signal this group.
        return undefined;
    }

    const live = group.filter((each) => !gone(each));

    if (live.length === 0) {
        return table.zombiesOnly && (first === undefined || first.pgid === item.pid)
            ? zombieCandidate
            : undefined;
    }

    if (
        leader === undefined || gone(leader)
            ? live.some(marked)
            : ownsLeader(table, item, leader, guess) || marked(leader)
    ) {
        return live.map((each) => each.pid);
    }

    // An unmarked child can outlive the leader. The numeric group alone proves neither ownership nor absence.
    return undefined;
}

function hasEnvironEntry(text: string, needle: string): boolean {
    let at = text.indexOf(needle);

    while (at >= 0) {
        const after = at + needle.length;

        if (
            (at === 0 || text.charCodeAt(at - 1) === 0) &&
            (after === text.length || text.charCodeAt(after) === 0)
        ) {
            return true;
        }

        at = text.indexOf(needle, at + 1);
    }

    return false;
}

function markedProcesses(table: ProcTable, marker: string): Proc[] {
    return table
        .list(true)
        .filter(
            (each) =>
                !gone(each) &&
                (table.markedProc !== undefined
                    ? table.markedProc(each, marker)
                    : table.marked(each.pid, marker)),
        );
}

export class PosixProcesses implements TaskProcesses {
    readonly #table: ProcTable;
    /**
     * Shared `/proc` snapshot for `cpu()`: one scan per tick across different tasks, while a repeat look for the same
     * task always takes a fresh scan so fast tests and consecutive ticks see CPU growth.
     */
    #cpuScan:
        | {
              at: number;
              all: Proc[];
              byPid: Map<number, Proc>;
              children: Map<number, Proc[]>;
              seen: Set<number>;
          }
        | undefined;

    constructor(table: ProcTable) {
        this.#table = table;
    }

    get boot(): string | undefined {
        return this.#table.boot;
    }

    /** Looks take turns: each one's view is the shared table. */
    #turn: Promise<unknown> = Promise.resolve();

    #look<T>(read: () => T, forSignal = false): Promise<T> {
        const look = this.#turn.then(async () => {
            // Two macOS processes can have the same PID and start second. Never signal from a cached environment.
            if (forSignal && this.#table.coarse) {
                this.#table.forget();
            }

            this.#table.begin();

            for (let round = 0; round < 4; round++) {
                const result = read();

                if (!(await this.#table.fill())) {
                    return result;
                }
            }

            return read();
        });

        this.#turn = look.catch(() => undefined);

        return look;
    }

    async unsupported(): Promise<string | undefined> {
        if (this.#table.unsupported() === undefined && !this.#table.known()) {
            await this.#look(() => this.#table.list(true)).catch(() => undefined);
        }

        return this.#table.unsupported();
    }

    shell(): string | undefined {
        return "bash";
    }

    async spawn(
        script: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        task: TaskRef,
    ): Promise<{ pid: number; start?: number }> {
        const child = spawnDetached("bash", script, cwd, env);
        const pid = child.pid!;
        // Linux can read this child before Node can reap it. An asynchronous ps must also identify the launcher.
        const start = this.#table.coarse
            ? await this.#look(() => {
                  const info = this.#table.stat(pid, true);

                  return info?.pgid === pid && this.#table.marked(pid, task.marker)
                      ? info.start
                      : undefined;
              }).catch(() => undefined)
            : this.#table.stat(pid)?.start;

        return start === undefined || child.exitCode !== null || child.signalCode !== null
            ? { pid }
            : { pid, start };
    }

    async members(task: TaskRef, fresh = false): Promise<number[] | undefined> {
        const observed = await this.#look(() => groupMembers(this.#table, task, fresh));

        if (observed !== zombieCandidate) {
            return observed;
        }

        // Give Node a turn to reap its child. Only a persisting group needs the extra full scan.
        await delay(20);
        const exists = kill(-task.pid, 0);

        if (exists !== true) {
            return exists === false ? [] : undefined;
        }

        return this.#table.zombiesOnly!(task) || kill(-task.pid, 0) === false ? [] : undefined;
    }

    aliveSync(task: TaskRef): boolean {
        if (!this.#table.known()) {
            return task.pid > 0 && kill(-task.pid, 0) === true;
        }

        // At once, from the table as it is, outside the looks' turns: an environment not read yet counts as the task's.
        const observed = groupMembers(this.#table, task, true, true);

        return Array.isArray(observed) && observed.length > 0;
    }

    async left(task: TaskRef): Promise<number[]> {
        return (await this.#look(() => markedProcesses(this.#table, task.marker)))
            .filter((each) => each.pgid !== task.pid)
            .map((each) => each.pid);
    }

    stillLeft(task: TaskRef, pids: readonly number[]): Promise<number[]> {
        return this.#look(() => {
            // macOS reads an environment by the process's start: a table first, then those.
            this.#table.list(false);

            return pids.filter((pid) => this.#table.marked(pid, task.marker));
        });
    }

    async signal(task: TaskRef, name: Signal, authorize?: () => void): Promise<void> {
        // A marked child can prove liveness without proving the identity of the entire group.
        if (
            task.pid > 0 &&
            (task.boot === undefined || task.boot === this.boot) &&
            (await this.#look(
                () => ownsLeader(this.#table, task, this.#table.stat(task.pid, true)),
                true,
            ))
        ) {
            authorize?.();
            kill(-task.pid, name);
        }

        const marked = await this.#look(() => markedProcesses(this.#table, task.marker), true);

        for (const each of marked) {
            authorize?.();
            kill(each.pid === each.pgid && each.pid !== task.pid ? -each.pid : each.pid, name);
        }

        this.#table.forget();
    }

    async killSpawned(task: TaskRef): Promise<void> {
        await this.signal(task, "SIGKILL");
    }

    async find(task: TaskRef): Promise<{ pid: number; start?: number } | null> {
        return this.#look(() => {
            const found = markedProcesses(this.#table, task.marker);

            if (found.length === 0) {
                return null;
            }

            const leader =
                found.find((each) => each.pid === each.pgid) ?? this.#table.stat(found[0]!.pgid);

            // A leader that carries the marker is known for sure; a group whose leader is gone counts by its members.
            return {
                pid: leader?.pid ?? found[0]!.pgid,
                ...(leader !== undefined && this.#table.marked(leader.pid, task.marker)
                    ? { start: leader.start }
                    : {}),
            };
        });
    }

    async cpu(task: TaskRef): Promise<number | undefined> {
        const ticks = this.#table.ticks;

        if (ticks === undefined) {
            return undefined;
        }

        return this.#look(() => {
            const now = Date.now();
            let scan = this.#cpuScan;

            if (scan === undefined || now - scan.at >= 2_000 || scan.seen.has(task.pid)) {
                const all = this.#table.list(true);
                const byPid = new Map<number, Proc>();
                const children = new Map<number, Proc[]>();

                for (const each of all) {
                    byPid.set(each.pid, each);

                    if (each.ppid !== undefined) {
                        const siblings = children.get(each.ppid);

                        if (siblings !== undefined) {
                            siblings.push(each);
                        } else {
                            children.set(each.ppid, [each]);
                        }
                    }
                }

                scan = { at: now, all, byPid, children, seen: new Set([task.pid]) };
                this.#cpuScan = scan;
            } else {
                scan.seen.add(task.pid);
            }

            // Only a group known to be the task's: a group id can be reused. Reuse the snapshot without a second scan.
            if (
                task.pid <= 0 ||
                (task.boot !== undefined &&
                    this.#table.boot !== undefined &&
                    task.boot !== this.#table.boot) ||
                kill(-task.pid, 0) !== true
            ) {
                return undefined;
            }

            const found = scan.all.filter((each) => each.pgid === task.pid);
            const live = found.filter((each) => !gone(each));

            if (live.length === 0) {
                return undefined;
            }

            const leader = scan.byPid.get(task.pid);
            const reused = (info: Proc | undefined) =>
                info !== undefined &&
                task.startTicks !== undefined &&
                info.start !== task.startTicks;

            if (reused(leader)) {
                return undefined;
            }

            const owned =
                leader === undefined || gone(leader)
                    ? live.some((each) => this.#table.marked(each.pid, task.marker))
                    : ownsLeader(this.#table, task, leader) ||
                      this.#table.marked(leader.pid, task.marker);

            if (!owned) {
                return undefined;
            }

            // The group, then what its processes started, down the parent links: one walk.
            const walk = [...found];
            const seen = new Set(walk.map((each) => each.pid));
            let used = 0;

            for (let at = 0; at < walk.length; at++) {
                const each = walk[at]!;

                if (each.cpu === undefined) {
                    return undefined;
                }

                used += each.cpu;

                for (const child of scan.children.get(each.pid) ?? []) {
                    if (!seen.has(child.pid)) {
                        seen.add(child.pid);
                        walk.push(child);
                    }
                }
            }

            return used / ticks;
        }).catch(() => undefined);
    }

    close(): void {
        this.#cpuScan = undefined;
    }
}
