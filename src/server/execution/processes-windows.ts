/**
 * Windows process-tree and job-object tracking for background tasks.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { win32 } from "node:path";
import { createInterface } from "node:readline";
import { type Signal, type TaskProcesses, type TaskRef } from "./processes-shared.ts";

/**
 * A job has no limits: one that allows a breakaway lets Git Bash's runtime leave it, and one that ends its processes
 * when its handle closes would end the tasks at a restart of the server.
 */
const HELPER_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class PiPocketProcesses {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Entry {
        public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID;
        public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase;
        public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObjectW(uint access, bool inherit, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr info, int length, out int returned);

    const uint QUERY = 0x1000, SYNCHRONIZE = 0x100000, TERMINATE = 0x1, SET_QUOTA = 0x100, DUP_HANDLE = 0x40;
    static readonly Dictionary<string, IntPtr> jobs = new Dictionary<string, IntPtr>();
    static readonly Dictionary<string, IntPtr[]> pending = new Dictionary<string, IntPtr[]>();
    sealed class Monitor { public IntPtr file, lease; public int failures; }
    static readonly Dictionary<string, Monitor> monitors = new Dictionary<string, Monitor>();

    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long user, kernel, periodUser, periodKernel;
        public uint faults, total, active, terminated;
    }
    [DllImport("kernel32.dll", SetLastError = true, EntryPoint = "QueryInformationJobObject")]
    static extern bool QueryAccounting(IntPtr job, int kind, out Accounting info, int length, out int returned);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteFile(IntPtr file, byte[] data, int size, out int written, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateMutexW(IntPtr attributes, bool owner, string name);

    // Keep one monitor across restarts. Only the existence of the mutex matters, not thread ownership.
    // Hold the file handle until publication: never look up the receipt path after the server disconnects.
    static string Watch(string key, string encodedPath, bool create) {
        if (!jobs.ContainsKey(key)) { return "no"; }
        if (monitors.ContainsKey(key)) { return "ok"; }
        string path = Encoding.UTF8.GetString(Convert.FromBase64String(encodedPath));
        IntPtr lease = CreateMutexW(IntPtr.Zero, false, "Local\\pi-pocket-watch-" + key);
        int error = Marshal.GetLastWin32Error();
        if (lease == IntPtr.Zero) { return "error monitor " + error; }
        if (error == 183) { CloseHandle(lease); return "held"; } // ERROR_ALREADY_EXISTS
        // FILE_APPEND_DATA; share read, write and delete; OPEN_ALWAYS or OPEN_EXISTING; FILE_FLAG_WRITE_THROUGH.
        IntPtr file = CreateFileW(path, 4, 7, IntPtr.Zero, create ? 4u : 3u, 0x80000000, IntPtr.Zero);
        if (file == new IntPtr(-1)) {
            error = Marshal.GetLastWin32Error();
            CloseHandle(lease);
            return "error receipt " + error;
        }
        monitors.Add(key, new Monitor { file = file, lease = lease });
        return "ok";
    }

    static void Unpin(string key) {
        IntPtr[] handles;
        if (pending.TryGetValue(key, out handles)) {
            foreach (IntPtr handle in handles) { CloseHandle(handle); }
            pending.Remove(key);
        }
    }

    static void Drop(string key) {
        Unpin(key);
        IntPtr handle;
        if (jobs.TryGetValue(key, out handle)) { CloseHandle(handle); jobs.Remove(key); }
        Monitor monitor;
        if (monitors.TryGetValue(key, out monitor)) {
            CloseHandle(monitor.file); CloseHandle(monitor.lease); monitors.Remove(key);
        }
    }

    // EOF includes a server crash. Once the covered job reaches zero, none of its processes can start another.
    // Only a successful kernel query of zero permits a receipt. The leading newline separates it from a torn pid record.
    public static void Drain() {
        foreach (string key in new List<string>(pending.Keys)) { Unpin(key); }
        foreach (string key in new List<string>(jobs.Keys)) {
            if (!monitors.ContainsKey(key)) { Drop(key); }
        }
        while (monitors.Count > 0) {
            foreach (string key in new List<string>(monitors.Keys)) {
                Monitor monitor = monitors[key];
                Accounting info;
                int returned, size = Marshal.SizeOf(typeof(Accounting));
                if (QueryAccounting(jobs[key], 1, out info, size, out returned) && returned == size) {
                    if (info.active > 0) { monitor.failures = 0; continue; }
                    byte[] data = Encoding.ASCII.GetBytes("\nempty " + key + "\n");
                    int written;
                    if (WriteFile(monitor.file, data, data.Length, out written, IntPtr.Zero) && written == data.Length) {
                        Drop(key); continue;
                    }
                }
                if (++monitor.failures >= 5) { Drop(key); } // No receipt: recovery must stay uncertain.
            }
            if (monitors.Count > 0) { System.Threading.Thread.Sleep(1000); }
        }
    }

    // The start of a live process in ms since 1601; -1 when it is gone, 0 when it is not ours to read.
    static long Start(IntPtr process) {
        if (WaitForSingleObject(process, 0) == 0) { return -1; }
        long creation, exit, kernel, user;
        return GetProcessTimes(process, out creation, out exit, out kernel, out user) ? creation / 10000 : 0;
    }

    // Each process's pid and parent from one snapshot. A handle opened on each pid of a first snapshot holds that
    // pid, so the second snapshot's parent of it is its own, not one of a process that ended and gave up the pid.
    static Dictionary<uint, uint> Parents(out string error) {
        error = null;
        Dictionary<uint, uint> parents = new Dictionary<uint, uint>();
        IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) { error = "error snapshot " + Marshal.GetLastWin32Error(); return parents; }
        try {
            Entry entry = new Entry();
            entry.dwSize = (uint)Marshal.SizeOf(typeof(Entry));
            for (bool more = Process32FirstW(snapshot, ref entry); more; more = Process32NextW(snapshot, ref entry)) {
                if (entry.th32ProcessID != 0) { parents[entry.th32ProcessID] = entry.th32ParentProcessID; }
            }
            int last = Marshal.GetLastWin32Error();
            if (last != 18) { error = "error snapshot enumeration " + last; } // ERROR_NO_MORE_FILES is the normal end.
        } finally { CloseHandle(snapshot); }
        return parents;
    }

    static string List() {
        string error;
        Dictionary<uint, uint> first = Parents(out error);
        if (error != null) { return error; }
        Dictionary<uint, IntPtr> held = new Dictionary<uint, IntPtr>();
        try {
            foreach (uint pid in first.Keys) {
                IntPtr process = OpenProcess(QUERY | SYNCHRONIZE, false, pid);
                if (process != IntPtr.Zero) { held[pid] = process; }
            }
            Dictionary<uint, uint> second = Parents(out error);
            if (error != null) { return error; }
            StringBuilder text = new StringBuilder("list");
            foreach (KeyValuePair<uint, uint> each in second) {
                // A process new to this snapshot has no held handle: report its start as unknown.
                long start = 0;
                IntPtr process;
                if (held.TryGetValue(each.Key, out process)) { start = Start(process); }
                if (start < 0) { continue; }
                text.Append(' ').Append(each.Key).Append(',').Append(each.Value).Append(',').Append(start);
            }
            return text.ToString();
        } finally {
            foreach (IntPtr process in held.Values) { CloseHandle(process); }
        }
    }

    // Opens a process only when it still has the start it is known by: the handle holds its pid while it is open.
    static IntPtr Open(uint pid, long start, uint access) {
        IntPtr process = OpenProcess(access | QUERY | SYNCHRONIZE, false, pid);
        if (process == IntPtr.Zero) { return IntPtr.Zero; }
        if (Start(process) != start || start <= 0) { CloseHandle(process); return IntPtr.Zero; }
        return process;
    }

    static string Kill(uint pid, long start) {
        IntPtr process = Open(pid, start, TERMINATE);
        if (process == IntPtr.Zero) { return "no"; }
        try { return TerminateProcess(process, 1) ? "ok" : "no"; } finally { CloseHandle(process); }
    }

    // A job by its name, which stays while a handle to it is open: this helper's, or the one its task's first process
    // holds, so a helper after a restart of the server finds it again.
    static IntPtr Find(string key) {
        IntPtr job;
        if (jobs.TryGetValue(key, out job)) { return job; }
        job = OpenJobObjectW(0x1F001F, false, "Local\\pi-pocket-" + key);
        if (job != IntPtr.Zero) { jobs[key] = job; }
        else {
            int error = Marshal.GetLastWin32Error();
            if (error != 2) { throw new System.ComponentModel.Win32Exception(error); }
        }
        return job;
    }

    // Do not assign or record either PID until the server identifies both processes on their private pipes.
    static string Pin(string key, uint launcher, uint shell) {
        if (pending.ContainsKey(key) || jobs.ContainsKey(key)) { return "no"; }
        uint access = SET_QUOTA | TERMINATE | QUERY | SYNCHRONIZE;
        IntPtr root = OpenProcess(access | DUP_HANDLE, false, launcher);
        if (root == IntPtr.Zero) { return "no"; }
        IntPtr gate = OpenProcess(access, false, shell);
        if (gate == IntPtr.Zero) { CloseHandle(root); return "no"; }
        pending.Add(key, new IntPtr[] {root, gate});
        return "ok";
    }

    static string Cover(string key) {
        IntPtr[] handles;
        if (!pending.TryGetValue(key, out handles)) { return "no"; }
        try {
            long start = Start(handles[0]);
            if (start <= 0 || Start(handles[1]) <= 0) { return "no"; }
            IntPtr job = CreateJobObjectW(IntPtr.Zero, "Local\\pi-pocket-" + key);
            int error = Marshal.GetLastWin32Error();
            if (job == IntPtr.Zero) { return "error job " + error; }
            if (error == 183) { CloseHandle(job); return "no"; }
            jobs.Add(key, job);
            if (!AssignProcessToJobObject(job, handles[0])) { return "error launcher " + Marshal.GetLastWin32Error(); }
            bool member;
            if (!IsProcessInJob(handles[1], job, out member) || (!member && !AssignProcessToJobObject(job, handles[1]))) {
                return "error shell " + Marshal.GetLastWin32Error();
            }
            IntPtr copy;
            if (!DuplicateHandle(GetCurrentProcess(), job, handles[0], out copy, 0, false, 2)) {
                return "error hold " + Marshal.GetLastWin32Error();
            }
            return "covered " + start;
        } finally { Unpin(key); }
    }

    static string Members(string key) {
        IntPtr job = Find(key);
        if (job == IntPtr.Zero) { return "none"; }
        for (int size = 1024; ; size *= 4) {
            int bytes = 8 + size * IntPtr.Size, returned;
            IntPtr buffer = Marshal.AllocHGlobal(bytes);
            try {
                bool ok = QueryInformationJobObject(job, 3, buffer, bytes, out returned);
                int assigned = Marshal.ReadInt32(buffer), listed = Marshal.ReadInt32(buffer, 4);
                if (!ok && Marshal.GetLastWin32Error() != 234) { return "error members " + Marshal.GetLastWin32Error(); }
                if (listed < assigned || !ok) {
                    if (size < 1 << 20) { continue; }
                    return "error incomplete job membership";
                }
                // Each with its start, read through a handle that is still in the job: a pid that a process outside it
                // took since the job's list is left out.
                StringBuilder text = new StringBuilder("members");
                for (int at = 0; at < listed; at++) {
                    uint pid = (uint)Marshal.ReadIntPtr(buffer, 8 + at * IntPtr.Size).ToInt64();
                    IntPtr process = OpenProcess(QUERY | SYNCHRONIZE, false, pid);
                    if (process == IntPtr.Zero) { text.Append(' ').Append(pid).Append(",0"); continue; }
                    try {
                        bool inJob;
                        long start = Start(process);
                        if (!IsProcessInJob(process, job, out inJob)) { text.Append(' ').Append(pid).Append(",0"); }
                        else { text.Append(' ').Append(pid).Append(',').Append(inJob && start > 0 ? start : 0); }
                    } finally { CloseHandle(process); }
                }
                return text.ToString();
            } finally { Marshal.FreeHGlobal(buffer); }
        }
    }

    public static string Run(string line) {
        string[] words = line.Split(' ');
        IntPtr job;
        switch (words[0]) {
            case "list": return List();
            case "kill": return Kill(uint.Parse(words[1]), long.Parse(words[2]));
            case "pin": return Pin(words[1], uint.Parse(words[2]), uint.Parse(words[3]));
            case "cover": return Cover(words[1]);
            case "watch": return Watch(words[1], words[2], true);
            case "members":
                string members = Members(words[1]);
                if (words.Length == 3 && (members == "members" || members.StartsWith("members "))) {
                    Watch(words[1], words[2], false);
                }
                return members;
            case "killjob":
                job = Find(words[1]);
                return job != IntPtr.Zero && TerminateJobObject(job, 1) ? "ok" : "no";
            case "drop":
                Drop(words[1]);
                return "ok";
            default: return "error unknown " + words[0];
        }
    }
}
`;

/** The helper's script. Its C# comes in an environment variable: a command line holds at most 32,767 characters. */
const HELPER_PS = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { Add-Type -TypeDefinition $env:PI_POCKET_PROCESSES_CS } catch {
    [Console]::Out.WriteLine('fatal ' + ($_.Exception.Message -replace '\\s+', ' '))
    exit 1
}
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
try {
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        try { $answer = [PiPocketProcesses]::Run($line) } catch { $answer = 'error ' + ($_.Exception.Message -replace '\\s+', ' ') }
        [Console]::Out.WriteLine($answer)
        [Console]::Out.Flush()
    }
} finally { [PiPocketProcesses]::Drain() }
`;

type Waiting = { resolve: (line: string) => void; reject: (error: Error) => void };
type HelperRun = { child: ChildProcess; ready: Promise<void>; waiting: Waiting[] };

class Helper {
    #current: HelperRun | undefined;
    #idle: ReturnType<typeof setTimeout> | undefined;
    /** Whether it holds jobs: then it stays, or their tasks could no longer be ended by their jobs. */
    holds: () => boolean = () => false;
    failed: string | undefined;
    /** Asks in a row with no answer in time: a helper that hangs is started again (its jobs have names). */
    #late = 0;

    #start(): HelperRun {
        const powershell = win32.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
        );
        const child = spawn(
            powershell,
            [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-EncodedCommand",
                Buffer.from(HELPER_PS, "utf16le").toString("base64"),
            ],
            {
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
                env: { ...process.env, PI_POCKET_PROCESSES_CS: HELPER_CS },
            },
        );
        const waiting: Waiting[] = [];
        let errors = "";
        let buffer = "";

        child.stdout!.setEncoding("utf8");
        child.stderr!.setEncoding("utf8");
        child.stderr!.on("data", (text: string) => (errors = (errors + text).slice(-2000)));
        child.stdin!.on("error", () => {});
        child.unref();

        for (const stream of [child.stdin, child.stdout, child.stderr]) {
            (stream as unknown as { unref?: () => void }).unref?.();
        }

        const ready = new Promise<void>((resolve, reject) => {
            const fail = (error: Error) => {
                if (this.#current?.child === child) {
                    this.#current = undefined;
                }

                for (const each of waiting.splice(0)) {
                    each.reject(error);
                }

                reject(error);
            };

            child.on("error", (error) => fail(error));
            child.on("exit", (code) =>
                fail(
                    new Error(
                        `The process helper (PowerShell) exited with code ${code}: ${errors.trim()}`,
                    ),
                ),
            );
            child.stdout!.on("data", (text: string) => {
                buffer += text;

                for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
                    const line = buffer.slice(0, end).trim();

                    buffer = buffer.slice(end + 1);

                    if (line === "ready") {
                        resolve();
                    } else if (line.startsWith("fatal ")) {
                        fail(new Error(`The process helper could not load: ${line.slice(6)}`));
                    } else {
                        waiting.shift()?.resolve(line);
                    }
                }
            });
        });

        ready.catch(() => undefined);

        return { child, ready, waiting };
    }

    async ask(line: string, authorize?: () => void): Promise<string> {
        clearTimeout(this.#idle);

        const current = (this.#current ??= this.#start());

        try {
            await withTimeout(
                current.ready,
                60_000,
                "The process helper (PowerShell) did not start",
            );
            this.failed = undefined;
        } catch (error) {
            this.failed = `Background tasks on Windows need Windows PowerShell with Add-Type, to follow and stop their processes: ${(error as Error).message}`;
            this.close(true);

            throw error;
        }

        try {
            authorize?.();
            const answer = new Promise<string>((resolve, reject) =>
                current.waiting.push({ resolve, reject }),
            );

            current.child.stdin!.write(`${line}\n`);
            const text = await withTimeout(answer, 30_000, "The process helper did not answer");

            this.#late = 0;

            if (text.startsWith("error ")) {
                throw new Error(text.slice(6));
            }

            return text;
        } catch (error) {
            // A late answer still goes to its own ask, which stays in the queue: the answers after it keep their order.
            // A helper that hangs is closed after a second one; a new one opens the jobs again by their names.
            if (
                (error as Error).message === "The process helper did not answer" &&
                ++this.#late >= 2
            ) {
                this.#late = 0;
                this.close(true);
            }

            throw error;
        } finally {
            clearTimeout(this.#idle);
            this.#idle = setTimeout(() => {
                if (!this.holds() && this.#current?.waiting.length === 0) {
                    this.close();
                }
            }, 60_000);
            this.#idle.unref?.();
        }
    }

    close(stuck = false): void {
        clearTimeout(this.#idle);

        const current = this.#current;

        this.#current = undefined;
        current?.child.stdin?.end();

        if (stuck) {
            current?.child.kill();
        }
    }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;

    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(message)), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}

type WinProc = { pid: number; ppid: number; start: number };

/** Git Bash: Git for Windows' launcher first, as Pi's own bash tool looks for it, then a `bash.exe` on PATH. */
function findGitBash(): string | undefined {
    const candidates = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]
        .filter((folder) => folder !== undefined)
        .map((folder) => win32.join(folder!, "Git", "bin", "bash.exe"));

    for (const candidate of candidates) {
        if (existsSync(candidate)) {
            return candidate;
        }
    }

    const where = spawnSync("where", ["bash.exe"], { encoding: "utf8", timeout: 5000 });
    const system = (process.env.SystemRoot ?? "C:\\Windows").toLowerCase();

    // WSL's launcher in System32 runs Linux, which cannot run this wrapper for a Windows folder.
    return where.stdout
        ?.split(/\r?\n/)
        .map((line) => line.trim())
        .find(
            (line) =>
                line !== "" &&
                !line.toLowerCase().startsWith(win32.join(system, "system32")) &&
                !line.toLowerCase().startsWith(win32.join(system, "sysnative")),
        );
}

/** The gated bash answers on the child's private pipe after the helper pins its Windows PID. */
const WINDOWS_GATE =
    'read -r winpid < /proc/$$/winpid; echo "$winpid"; IFS= read -r challenge || exit 1; read -r winpid < /proc/$$/winpid; echo "$challenge $winpid"; IFS= read -r gate && [ "$gate" = go ] || exit 1; exec </dev/null >/dev/null; ';

type WindowsHelper = Pick<Helper, "ask" | "close" | "failed" | "holds">;

export class WindowsProcesses implements TaskProcesses {
    readonly boot = undefined;
    readonly #helper: WindowsHelper;
    #shell: string | undefined | null = null;
    #scan: { at: number; all: Map<number, WinProc> } | undefined;
    /** Pid to start, also in `<files>.pids`. */
    #known = new Map<string, Map<number, number>>();
    #jobs = new Set<string>();
    /** Only a job that held the gated command before release can prove it left no survivors. */
    #coverage = new Map<string, "job" | "empty">();
    /** What this server spawned: a handle Node keeps while the process runs, so its pid cannot be another's. */
    #children = new Map<string, ChildProcess>();

    constructor(helper: WindowsHelper = new Helper()) {
        this.#helper = helper;
        this.#helper.holds = () => this.#jobs.size > 0;
    }

    async unsupported(): Promise<string | undefined> {
        if (this.shell() === undefined) {
            return "Background tasks on Windows need Git for Windows (Git Bash), or another bash.exe on PATH.";
        }

        try {
            await this.#list(true);

            return undefined;
        } catch {
            return this.#helper.failed ?? "Background tasks could not read the process table.";
        }
    }

    shell(): string | undefined {
        if (this.#shell === null) {
            this.#shell = findGitBash();
        }

        return this.#shell;
    }

    #key(task: TaskRef): string {
        return createHash("sha256").update(task.marker).digest("hex").slice(0, 32);
    }

    async #list(fresh: boolean): Promise<Map<number, WinProc>> {
        if (!fresh && this.#scan !== undefined && Date.now() - this.#scan.at < 250) {
            return this.#scan.all;
        }

        const at = Date.now();
        const answer = await this.#helper.ask("list");

        if (!/^list(?: \d+,\d+,\d+)*$/.test(answer)) {
            throw new Error("Invalid process table from the process helper.");
        }

        const all = new Map<number, WinProc>();

        for (const word of answer.split(" ").slice(1)) {
            const [pid, ppid, start] = word.split(",").map(Number);

            all.set(pid!, { pid: pid!, ppid: ppid!, start: start! });
        }

        this.#scan = { at, all };

        return all;
    }

    #knownOf(task: TaskRef, refresh = false): Map<number, number> {
        let known = this.#known.get(task.marker);

        if (known === undefined || refresh) {
            known ??= new Map();

            try {
                const key = this.#key(task);
                const saved = new Map<number, number>();

                for (const line of readFileSync(`${task.files}.pids`, "utf8")
                    .split("\n")
                    .slice(0, -1)) {
                    if (line === `job ${key}` || line === `empty ${key}`) {
                        this.#coverage.set(task.marker, line.startsWith("job ") ? "job" : "empty");
                        continue;
                    }

                    if (/^[1-9]\d* [1-9]\d*$/.test(line)) {
                        const [pid, start] = line.split(" ").map(Number);

                        if (Number.isSafeInteger(pid) && Number.isSafeInteger(start)) {
                            saved.set(pid!, start!);
                        }
                    }
                }

                // A live observation can be newer than the last pid record that made it to disk.
                for (const [pid, start] of saved) {
                    if (!known.has(pid)) {
                        known.set(pid, start);
                    }
                }
            } catch {}

            this.#known.set(task.marker, known);
        }

        // Also when a look before its start (a stop with no pid yet) made the map: the first process is always known.
        if (task.pid > 0 && task.startTicks !== undefined && task.startTicks > 0) {
            known.set(task.pid, task.startTicks);
        }

        return known;
    }

    /**
     * What it knew, what its job holds, and each process whose parent is one of them and that started after that
     * parent: a later process that took a parent's pid is not the parent.
     */
    #members(
        task: TaskRef,
        all: Map<number, WinProc>,
        job: { pid: number; start: number }[],
    ): number[] | undefined {
        const known = this.#knownOf(task);
        const found: string[] = [];
        let uncertain = all.has(task.pid) && !known.has(task.pid);

        const add = (pid: number, start: number) => {
            known.set(pid, start);
            found.push(`${pid} ${start}\n`);
        };

        // A pid the task had before, now another process's: that one is new, and may be the task's too.
        const knownNow = (pid: number, start: number) => known.get(pid) === start;

        for (const each of job) {
            if (each.start <= 0 || all.get(each.pid)?.start !== each.start) {
                uncertain = true;
            } else if (!knownNow(each.pid, each.start)) {
                add(each.pid, each.start);
            }
        }

        for (const info of [...all.values()].sort((a, b) => a.start - b.start)) {
            const parent = known.get(info.ppid);

            if (info.start === 0 && known.has(info.pid)) {
                uncertain = true;
            }

            if (parent !== undefined && all.get(info.ppid)?.start === parent) {
                if (info.start === 0) {
                    uncertain = true;
                } else if (!knownNow(info.pid, info.start) && info.start >= parent) {
                    add(info.pid, info.start);
                }
            }
        }

        if (found.length > 0) {
            try {
                appendFileSync(`${task.files}.pids`, found.join(""));
            } catch {
                // Its folder is gone: the task's files went with it.
            }
        }

        const members = [...known]
            .filter(([pid, start]) => all.get(pid)?.start === start)
            .map(([pid]) => pid);

        return uncertain && members.length === 0 ? undefined : members;
    }

    #receipt(task: TaskRef): string {
        return Buffer.from(`${task.files}.pids`).toString("base64");
    }

    async #job(
        task: TaskRef,
        covered: boolean,
    ): Promise<{ pid: number; start: number }[] | undefined> {
        const key = this.#key(task);
        const answer = await this.#helper.ask(
            `members ${key}${covered ? ` ${this.#receipt(task)}` : ""}`,
        );

        // A job that a helper before a restart made is found again by its name, while the task's first process runs.
        if (answer === "none") {
            return undefined;
        }

        if (!/^members(?: \d+,\d+)*$/.test(answer)) {
            throw new Error("Invalid job membership from the process helper.");
        }

        this.#jobs.add(key);

        return answer
            .split(" ")
            .slice(1)
            .map((word) => word.split(",").map(Number))
            .map(([pid, start]) => ({ pid: pid!, start: start! }));
    }

    async spawn(
        script: string,
        cwd: string,
        env: NodeJS.ProcessEnv,
        task: TaskRef,
        authorize?: () => void,
    ): Promise<{ pid: number; start: number }> {
        const shell = this.shell();

        if (shell === undefined) {
            throw new Error("No Git Bash on this machine.");
        }

        // Do not run environment startup hooks before job assignment. The command gets its own bash after the gate.
        const child = spawn(shell, ["-p", "-c", WINDOWS_GATE + script], {
            cwd,
            detached: true,
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
            env,
        });

        child.on("error", () => {});
        child.stdin!.on("error", () => {});

        if (child.pid === undefined) {
            throw new Error("The command could not start: no bash on this machine?");
        }

        const pid = child.pid;

        this.#children.set(task.marker, child);
        child.once("exit", () => this.#children.delete(task.marker));
        child.unref();
        (child.stdin as unknown as { unref?: () => void }).unref?.();

        const key = this.#key(task);
        const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
        const replies = lines[Symbol.asyncIterator]();
        const reply = async () =>
            (await withTimeout(replies.next(), 10_000, "The gated command did not answer.")).value;

        try {
            const shellPid = await reply();

            if (typeof shellPid !== "string" || !/^[1-9]\d*$/.test(shellPid)) {
                throw new Error("The gated command did not report its Windows PID.");
            }

            // Pin before proving identity. No job assignment or persisted PID can precede both proofs.
            this.#jobs.add(key);

            if ((await this.#helper.ask(`pin ${key} ${pid} ${shellPid}`)) !== "ok") {
                throw new Error("The process helper could not pin the gated command.");
            }

            const challenge = randomUUID();

            child.stdin!.write(`${challenge}\n`);

            // kill(0) probes Node's actual child handle on Windows, not the current occupant of its PID.
            if ((await reply()) !== `${challenge} ${shellPid}` || !child.kill(0)) {
                throw new Error("The gated command's process identity could not be verified.");
            }

            const covered = await this.#helper.ask(`cover ${key}`);
            const start = Number(/^covered ([1-9]\d*)$/.exec(covered)?.[1]);

            if (!Number.isSafeInteger(start)) {
                throw new Error(
                    "The process helper could not cover the gated command with its Windows job.",
                );
            }

            if ((await this.#helper.ask(`watch ${key} ${this.#receipt(task)}`)) !== "ok") {
                throw new Error(
                    "The process helper could not monitor the Windows job through a server restart.",
                );
            }

            this.#recordCoverage(task, "job");

            authorize?.();
            child.stdin!.end("go\n");

            return { pid, start };
        } catch (error) {
            // No word at the gate: the wrapper exits without running the command.
            child.stdin!.end();
            child.kill();
            this.#done(task);

            throw error;
        } finally {
            lines.close();
            child.stdout!.destroy();
        }
    }

    #recordCoverage(task: TaskRef, state: "job" | "empty"): void {
        appendFileSync(`${task.files}.pids`, `\n${state} ${this.#key(task)}\n`, { flush: true });
        this.#coverage.set(task.marker, state);
    }

    async members(task: TaskRef, fresh = false): Promise<number[] | undefined> {
        // A failed or partial first read is not proof that this attempt lacks a receipt.
        this.#knownOf(task, !this.#coverage.has(task.marker));

        // A query sent before assignment cannot prove absence, even if assignment finishes during the query.
        const coverage = this.#coverage.get(task.marker);
        let all: Map<number, WinProc>;
        let job: { pid: number; start: number }[] | undefined;

        try {
            [job, all] = await Promise.all([
                this.#job(task, coverage === "job"),
                this.#list(fresh),
            ]);
        } catch {
            // The helper could not check identity. A PID probe proves neither membership nor absence.
            return undefined;
        }

        let empty = coverage === "empty";

        if (coverage === "job" && job === undefined) {
            // The previous helper can publish just before releasing its last job handle.
            this.#knownOf(task, true);
            empty = this.#coverage.get(task.marker) === "empty";
        }

        const members = this.#members(task, all, job ?? []);

        if (members !== undefined && members.length > 0) {
            return members;
        }

        if (job !== undefined && job.length > 0) {
            return undefined;
        }

        if (!empty && (coverage !== "job" || job?.length !== 0)) {
            // A vanished parent or job name cannot exclude an unobserved descendant.
            return undefined;
        }

        if (fresh) {
            if (!empty) {
                try {
                    this.#recordCoverage(task, "empty");
                } catch {
                    // Keep the job handle if later looks cannot recover the proof from disk.
                    return [];
                }
            }

            this.#done(task);
        }

        return [];
    }

    #done(task: TaskRef): void {
        const key = this.#key(task);

        this.#known.delete(task.marker);
        this.#coverage.delete(task.marker);

        if (this.#jobs.delete(key)) {
            void this.#helper.ask(`drop ${key}`).catch(() => undefined);
        }
    }

    aliveSync(task: TaskRef): boolean {
        if (task.pid <= 0) {
            return false;
        }

        if (this.#scan === undefined || Date.now() - this.#scan.at > 5000) {
            return false;
        }

        return (this.#members(task, this.#scan.all, [])?.length ?? 0) > 0;
    }

    async left(): Promise<number[]> {
        return [];
    }

    async stillLeft(): Promise<number[]> {
        return [];
    }

    /** Both signals end the processes by force: Windows has no polite stop for a program without a window. */
    async signal(task: TaskRef, _name: Signal, authorize?: () => void): Promise<void> {
        await this.#helper.ask(`killjob ${this.#key(task)}`, authorize).catch(() => undefined);

        // Then each process found, parents first, checked against its start time by the helper as it ends it; a pass
        // again for what they started in the meantime.
        for (let pass = 0; pass < 3; pass++) {
            const all = await this.#list(true).catch(() => undefined);

            if (all === undefined) {
                return;
            }

            const known = this.#knownOf(task);
            const members = this.#members(task, all, []);

            if (members === undefined || members.length === 0) {
                return;
            }

            for (const pid of members.sort((a, b) => known.get(a)! - known.get(b)!)) {
                await this.#helper
                    .ask(`kill ${pid} ${known.get(pid)}`, authorize)
                    .catch(() => undefined);
            }
        }
    }

    async killSpawned(task: TaskRef, pid: number): Promise<void> {
        const child = this.#children.get(task.marker);

        if (child !== undefined && child.pid === pid) {
            child.kill();
        }

        await this.#helper.ask(`killjob ${this.#key(task)}`).catch(() => undefined);

        // Without a job, what the start found of it: each checked against its start as it ends.
        for (const [each, start] of this.#known.get(task.marker) ?? []) {
            await this.#helper.ask(`kill ${each} ${start}`).catch(() => undefined);
        }
    }

    /** A crash can leave the PID file behind. Its timestamp does not identify the current holder of that PID. */
    async find(task: TaskRef): Promise<{ pid: number; start?: number } | null | undefined> {
        const members = await this.members(task, true);

        if (members?.length === 0) {
            return null;
        }

        const pid = members?.[0];
        const start = pid === undefined ? undefined : this.#known.get(task.marker)?.get(pid);

        return pid !== undefined && start !== undefined ? { pid, start } : undefined;
    }

    close(): void {
        this.#helper.close();
    }
}
