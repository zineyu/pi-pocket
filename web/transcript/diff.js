// The diff viewer: one file's diff (unified or side by side, with line numbers, syntax colors, the words that changed,
// and hidden lines a tap away), and Review, which walks every uncommitted change of a session's folder file by file.
// Parsing is web/diff-parse.js.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { useBack } from "../core/back.js";
import { jumpToEntry } from "./jump.js";
import { fingerprint, parseDiff } from "./diff-parse.js";
import { personStorage } from "../core/person-storage.js";
import { branchAvailable } from "../sheets/branch.js";
import { actions, attempt, canSteer, notify, openSheet, store } from "../core/store.js";
import { html, Icon, Loader, openFile, shortPath } from "../core/ui.js";
import {
    ChangeCounts,
    DiffBlock,
    DiffFile,
    diffPrefs,
    fileTexts,
    KIND_LETTERS,
    LayoutSwitch,
    nextLayout,
    setDiffPrefs,
    useWidth,
    WrapToggle,
} from "./diff-view.js";
export { DiffBlock, KIND_LETTERS, useWidth };

// ─── Review: every change in the folder ───────────────────────────────────────────────

const VIEWED_KEY = "viewed";

function readViewed(id) {
    try {
        return JSON.parse(personStorage.get(`${VIEWED_KEY}.${id}`)) ?? {};
    } catch {
        return {};
    }
}

function writeViewed(id, viewed) {
    personStorage.set(`${VIEWED_KEY}.${id}`, JSON.stringify(viewed));
}

/** How long after the conversation moves on the changes are read again: soon when quiet, less often while Pi works. */
const QUIET_WAIT = 1200;
const BUSY_WAIT = 4000;
/** While Pi works, the longest the changes go without being read again. */
const BUSY_MAX = 8000;

/** What changed, per conversation: the last answer, and the request on its way, shared by everything that shows it. */
const changesCache = new Map();

/** Ask again for what changed in a conversation's folder, at most once at a time. */
export function reloadChanges(id = store.state.conversationId) {
    const known = changesCache.get(id) ?? { data: null, error: null, pending: null };

    if (known.pending) {
        return known.pending;
    }

    // The conversation's newest entry when it asked: nothing newer, and Pi quiet, what it said still holds.
    const entry = id === store.state.conversationId ? store.state.view.order?.at(-1) : undefined;
    // What shows now: an answer the same as it draws nothing again (each draw is the whole app's).
    const shown = JSON.stringify([known.data, known.error]);

    known.pending = actions.changes(id).then(
        (data) => {
            // The same answer keeps its object, so what is built from it is not built again.
            const same = JSON.stringify(data) === JSON.stringify(known.data);

            Object.assign(known, {
                data: same ? known.data : data,
                error: null,
                pending: null,
                at: Date.now(),
                entry,
            });
        },
        (failure) => Object.assign(known, { error: failure.message, pending: null }),
    );
    changesCache.set(id, known);
    known.pending.finally(() => {
        if (JSON.stringify([known.data, known.error]) !== shown) {
            store.set({});
        }
    });

    return known.pending;
}

/**
 * What changed in this conversation's folder, `{ changes, error }`, fetched when first wanted and again a moment after
 * the conversation moves on (Pi's edits show up on their own) while `live`. A tab out of sight waits until it shows
 * again; with nothing new since the last answer and Pi quiet, the answer holds (Refresh asks again).
 */
export function useChanges(live = true) {
    const id = store.state.conversationId;
    const known = changesCache.get(id);
    const lastEntry = store.state.view.order?.at(-1);
    const busy = store.state.view.live?.busy;

    useEffect(() => {
        if (!changesCache.get(id)?.data) {
            reloadChanges(id);
        }
    }, [id]);
    // The first look after it shows (or turns live) always asks: the folder can have changed outside the conversation
    // (an editor, a terminal, another session), and so can it while the tab was out of sight.
    const first = useRef(true);

    useEffect(() => {
        if (!live) {
            first.current = true;

            return;
        }

        const look = (always) => {
            const known = changesCache.get(id);

            if (document.hidden || (!always && !busy && known?.data && known.entry === lastEntry)) {
                return;
            }

            reloadChanges(id);
        };

        const shown = () => !document.hidden && look(true);
        // While Pi works, entries come quickly: look less often then, but at least every few seconds.
        const since = Date.now() - (changesCache.get(id)?.at ?? 0);
        const wait = busy ? Math.max(0, Math.min(BUSY_WAIT, BUSY_MAX - since)) : QUIET_WAIT;
        const timer = setTimeout(() => {
            look(first.current);
            first.current = false;
        }, wait);

        document.addEventListener("visibilitychange", shown);

        return () => {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", shown);
        };
    }, [lastEntry, busy, live, id]);

    return { changes: known?.data ?? null, error: known?.error ?? null };
}

/** Diffs fetched per conversation and file, until the file changes (its version, from the server). */
const diffCache = new Map();
/** How many diffs are kept: the oldest go first. */
const DIFF_CACHE = 200;
/** Refreshes per conversation: each one makes every diff's key new, so diffs on screen are read again too. */
const refreshes = new Map();

/**
 * What a diff depends on: the file (its version, and its counts), the commit it is against, and the last Refresh. Any
 * of them changing reads the diff again.
 */
const diffKey = (id, file, base) =>
    [
        id,
        file.path,
        file.kind,
        file.version ?? "",
        `${file.added}:${file.removed}`,
        base ?? "",
        refreshes.get(id) ?? 0,
    ].join("\u0000");

function keepDiff(key, made) {
    if (diffCache.size >= DIFF_CACHE) {
        diffCache.delete(diffCache.keys().next().value);
    }

    diffCache.set(key, made);
}

/** Forget a conversation's diffs and files, so Refresh reads every one again, those on screen included. */
function forgetDiffs(id) {
    refreshes.set(id, (refreshes.get(id) ?? 0) + 1);

    for (const cache of [diffCache, fileTexts]) {
        for (const key of cache.keys()) {
            if (key.startsWith(`${id}\u0000`)) {
                cache.delete(key);
            }
        }
    }
}

/** Fetches of diffs at once: a folder of 300 changed files asks for them a few at a time. */
const DIFF_FETCHES = 4;
let fetching = 0;
const waiting = [];

function fetchDiff(id, path) {
    return new Promise((resolve, reject) => {
        const run = async () => {
            fetching++;

            try {
                const response = await fetch(
                    `/api/c/${id}/changes/diff?path=${encodeURIComponent(path)}`,
                );
                const text = await response.text();

                if (!response.ok) {
                    let failure;

                    try {
                        failure = JSON.parse(text).error;
                    } catch {
                        // Not the server's answer (a proxy's page, say): the status says enough.
                    }

                    throw new Error(failure ?? `HTTP ${response.status}`);
                }

                resolve(text);
            } catch (error) {
                reject(error);
            } finally {
                fetching--;
                waiting.shift()?.();
            }
        };

        if (fetching < DIFF_FETCHES) {
            run();
        } else {
            waiting.push(run);
        }
    });
}

/** Paths in the order the tree shows them: at each level, folders before files, each by name. */
function treeOrder(a, b) {
    const left = a.path.split("/");
    const right = b.path.split("/");

    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const leftDir = index < left.length - 1;
        const rightDir = index < right.length - 1;

        if (leftDir !== rightDir) {
            return leftDir ? -1 : 1;
        }

        if (left[index] !== right[index]) {
            return left[index].localeCompare(right[index]);
        }
    }

    return left.length - right.length;
}

/** The folders and files of a list of changed paths, as a tree whose single-child folders are joined: `src/server/`. */
function treeOf(files) {
    const root = { name: "", dirs: new Map(), files: [] };

    for (const file of files) {
        const parts = file.path.split("/");
        let node = root;

        for (const part of parts.slice(0, -1)) {
            if (!node.dirs.has(part)) {
                node.dirs.set(part, { name: part, dirs: new Map(), files: [] });
            }

            node = node.dirs.get(part);
        }

        node.files.push(file);
    }

    const join = (node) => {
        for (const [key, child] of node.dirs) {
            let each = child;

            while (each.files.length === 0 && each.dirs.size === 1) {
                const [only] = each.dirs.values();

                each = { ...only, name: `${each.name}/${only.name}` };
            }

            node.dirs.set(key, each);
            join(each);
        }
    };

    join(root);

    return root;
}

/** Let a tree break a long name at a folder or word boundary without adding spaces to its text. */
export function treeLabel(name) {
    const parts = name.split(/(?<=\/)|(?<=[a-z])(?=[A-Z])/);

    return parts.length === 1
        ? name
        : parts.map((part, index) => html`${index > 0 && html`<wbr />`}${part}`);
}

/** A folder of the review's tree, which folds on its own. */
function TreeDir({ dir, depth, current, viewed, onPick }) {
    const [open, setOpen] = useState(true);

    return html`<div class="dr-dir">
        <button
            type="button"
            class="dr-row dir"
            style=${`--depth:${depth}`}
            aria-expanded=${open ? "true" : "false"}
            onClick=${() => setOpen(!open)}
        >
            <${Icon} name="chevron" size=${11} class=${`chev ${open ? "open" : ""}`} />
            <span class="dr-name">${treeLabel(dir.name)}</span>
        </button>
        ${
            open &&
            html`<${TreeNode}
                node=${dir}
                depth=${depth + 1}
                current=${current}
                viewed=${viewed}
                onPick=${onPick}
            />`
        }
    </div>`;
}

function TreeNode({ node, depth, current, viewed, onPick }) {
    return html`${[...node.dirs.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(
            (dir) => html`<${TreeDir}
                key=${dir.name}
                dir=${dir}
                depth=${depth}
                current=${current}
                viewed=${viewed}
                onPick=${onPick}
            />`,
        )}
    ${node.files.map(
        (file) => html`<button
            type="button"
            key=${file.path}
            class=${`dr-row file ${current === file.path ? "on" : ""} ${viewed(file) ? "seen" : ""}`}
            aria-current=${current === file.path ? "true" : undefined}
            style=${`--depth:${depth}`}
            title=${file.path}
            onClick=${() => onPick(file.path)}
        >
            <span class=${`change-kind ${file.kind}`}>${KIND_LETTERS[file.kind]}</span>
            <span class="dr-name">${treeLabel(file.path.split("/").pop())}</span>
            ${file.byPi && html`<span class="dr-pi" title="Pi edited it">π</span>`}
            <span class="dr-tail">${viewed(file) ? html`<${Icon} name="check" size=${13} />` : html`<${ChangeCounts} added=${file.added ?? 0} removed=${file.removed ?? 0} />`}</span>
        </button>`,
    )}`;
}

/** One file of the review: fetches its diff once it nears the screen, then draws it. */
function ReviewFile({
    id,
    file,
    root,
    base,
    open,
    viewedAs,
    onToggle,
    onViewed,
    onLoaded,
    onChanged,
}) {
    const ref = useRef(null);
    const key = diffKey(id, file, base);
    const [entry, setEntry] = useState(() => diffCache.get(key) ?? null);
    const [error, setError] = useState(null);
    const [near, setNear] = useState(false);
    const [undoing, setUndoing] = useState(false);

    useEffect(() => {
        const element = ref.current;

        if (!element || near) {
            return;
        }

        const observer = new IntersectionObserver(
            (seen) => seen.some((each) => each.isIntersecting) && setNear(true),
            { rootMargin: "900px 0px" },
        );

        observer.observe(element);

        return () => observer.disconnect();
    }, [near]);

    useEffect(() => {
        const cached = diffCache.get(key);

        if (cached) {
            setEntry(cached);
            onLoaded(file.path, cached.print);

            return;
        }

        if (!near) {
            return;
        }

        let live = true;

        setEntry(null);
        fetchDiff(id, file.path).then(
            (text) => {
                const parsed = parseDiff(text, file.path).files[0] ?? null;
                const made = { parsed, print: fingerprint(text) };

                keepDiff(key, made);

                if (live) {
                    setEntry(made);
                    onLoaded(file.path, made.print);
                }
            },
            (failure) => live && setError(failure.message),
        );

        return () => {
            live = false;
        };
    }, [key, near]);

    // The same object while nothing changed: the diff's colors and rows are worked out once per version.
    const shown = useMemo(
        () =>
            entry?.parsed
                ? { ...entry.parsed, kind: file.kind, path: file.path }
                : { ...file, hunks: [], added: file.added ?? 0, removed: file.removed ?? 0 },
        [entry, key],
    );
    const viewed = viewedAs !== undefined && (!entry || viewedAs === entry.print);
    const stale = viewedAs !== undefined && entry && viewedAs !== entry.print;

    // Undoing a file that is new since the last commit deletes it: the buttons say so.
    const fresh = file.kind === "new" || file.kind === "added";

    // The first tap asks; a second within a few seconds undoes.
    useEffect(() => {
        if (!undoing) {
            return;
        }

        const timer = setTimeout(() => setUndoing(false), 4000);

        return () => clearTimeout(timer);
    }, [undoing]);

    const undo = () =>
        undoing
            ? attempt(async () => {
                  await actions.revert(file.path);
                  notify(
                      "info",
                      fresh
                          ? `Deleted ${file.path}.`
                          : `${file.path} is as the last commit has it.`,
                  );
                  onChanged();
              })
            : setUndoing(true);

    const tools = html`${
        file.kind !== "deleted" &&
        html`<button
            class="icon-button dv-tool"
            type="button"
            title="Open the file"
            aria-label="Open the file"
            onClick=${() => openFile(`${root}/${file.path}`)}
        >
            <${Icon} name="file" size=${16} />
        </button>`
    }
    ${
        canSteer() &&
        file.kind !== "renamed" &&
        html`<button
            class=${`icon-button dv-tool ${undoing ? "danger" : ""}`}
            type="button"
            title=${undoing ? (fresh ? "Tap again to delete this new file" : "Tap again to throw these changes away") : fresh ? "Delete this new file" : "Undo the changes to this file"}
            aria-label=${undoing ? (fresh ? "Confirm deletion" : "Confirm undo") : "Undo changes"}
            onClick=${undo}
        >
            ${undoing ? (fresh ? "Delete?" : "Undo?") : html`<${Icon} name="undo" size=${16} />`}
        </button>`
    }`;

    return html`<div class="dr-file" ref=${ref} data-path=${file.path}>
        <${DiffFile}
            file=${shown}
            path=${`${root}/${file.path}`}
            version=${file.version ?? ""}
            loading=${!entry}
            error=${error}
            expand=${true}
            tools=${tools}
            viewed=${viewed}
            onViewed=${(on) => onViewed(file.path, on ? (entry?.print ?? "?") : undefined)}
            open=${open && !viewed}
            onToggle=${onToggle}
            note=${html`${file.byPi && html`<span class="chip dv-chip">Pi</span>`}${stale && html`<span class="chip dv-chip warn" title="It changed after you marked it viewed">changed</span>`}`}
        />
    </div>`;
}

/**
 * Review: every uncommitted change in the session's folder, as a tree of files beside their diffs (or above them, when
 * narrow). Files fold, mark as viewed (kept per device until the file's diff changes), and fetch their diffs as they
 * near the screen. Keys: j and k go to the next and previous file, n and p to the next and previous hunk, v marks the
 * file at the top as viewed, s switches the layout, w wrapping.
 */
export function DiffReview({ active = true, autoFocus = false, covering = false }) {
    const id = store.state.conversationId;
    const { server, view } = store.state;
    const cwd = view.agent?.cwd ?? view.conversation?.cwd ?? "";
    const { changes, error } = useChanges(active);
    const load = () => reloadChanges(id);

    const refresh = () => {
        forgetDiffs(id);
        // An answer equal to the one shown draws nothing, yet the diffs on screen have a new key to read again.
        load().finally(() => store.set({}));
    };

    const [viewed, setViewedState] = useState(() => readViewed(id));
    const [folded, setFolded] = useState({});
    const [filter, setFilter] = useState("");
    const [onlyPi, setOnlyPi] = useState(false);
    const [current, setCurrent] = useState(null);
    const [treeOpen, setTreeOpen] = useState(false);
    const prints = useRef({});
    const ref = useRef(null);
    const width = useWidth(ref);
    const wide = width >= 720;

    // The tree of changed files over the diffs, where they do not fit side by side, in a tile that covers the screen:
    // back folds it away.
    useBack(covering && active && treeOpen && width > 0 && !wide, () => setTreeOpen(false));

    const wasActive = useRef(active);
    const origin = useRef(null);

    useEffect(() => {
        setViewedState(readViewed(id));
    }, [id]);
    // Keys reach the review when someone asks for it (its tab picked, the tile opened on it, the sheet), away from touch
    // screens: not on a reload, nor on a phone, where it would only move the page.
    const ask = store.state.filesAsk;
    const focus = () =>
        !matchMedia("(pointer: coarse)").matches && ref.current?.focus({ preventScroll: true });

    useEffect(() => {
        if (active && !wasActive.current) {
            // Back from a file opened with the keyboard: return to the same line or header control.
            if (origin.current?.isConnected && document.activeElement === document.body) {
                origin.current.focus({ preventScroll: true });
            } else {
                focus();
            }

            origin.current = null;
        }

        wasActive.current = active;
    }, [active]);
    useEffect(() => {
        if (active && (autoFocus || (ask?.tab === "changes" && Date.now() - ask.at < 1500))) {
            focus();
        }
    }, [ask, changes !== null]);

    /** Mark a file viewed as of the diff `print` names, or not viewed (undefined), kept for this device. */
    const setViewed = (path, print) =>
        setViewedState((before) => {
            const next = { ...before };

            if (print === undefined) {
                delete next[path];
            } else {
                next[path] = print;
            }

            writeViewed(id, next);

            return next;
        });

    // Marks of files that are no longer changed (committed, or put back) go: they would never be seen again.
    useEffect(() => {
        if (!changes?.repo || changes.more > 0) {
            return;
        }

        const listed = new Set(changes.files.map((file) => file.path));

        setViewedState((before) => {
            const kept = Object.fromEntries(
                Object.entries(before).filter(([path]) => listed.has(path)),
            );

            if (Object.keys(kept).length === Object.keys(before).length) {
                return before;
            }

            writeViewed(id, kept);

            return kept;
        });
    }, [changes]);

    const files = (changes?.files ?? [])
        .filter(
            (file) =>
                (!onlyPi || file.byPi) &&
                (filter === "" || file.path.toLowerCase().includes(filter.toLowerCase())),
        )
        .sort(treeOrder);

    const isViewed = (file) => {
        const mark = viewed[file.path];

        return mark !== undefined && (prints.current[file.path] ?? mark) === mark;
    };

    const seen = files.filter(isViewed).length;
    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
    const tree = useMemo(() => treeOf(files), [changes, filter, onlyPi]);

    const behavior = () =>
        document.documentElement.dataset.motion === "reduced" ? "instant" : "smooth";

    const scrollTo = (path) => {
        const element = ref.current?.querySelector(`.dr-file[data-path="${CSS.escape(path)}"]`);
        const fromTree = !wide && document.activeElement?.matches(".dr-row:focus-visible");

        setCurrent(path);
        setFolded((all) => ({ ...all, [path]: false }));

        if (!wide) {
            setTreeOpen(false);
        }

        requestAnimationFrame(() => {
            if (fromTree && document.activeElement === document.body) {
                element?.querySelector(".dv-fold")?.focus({ preventScroll: true });
            }

            element?.scrollIntoView({ block: "start", behavior: behavior() });
        });
    };

    /** The file whose diff is at the top of the scroller now. */
    const atTop = () => {
        const scroller =
            ref.current?.closest(".files-body, .sheet-body") ?? document.scrollingElement;
        const top = scroller.getBoundingClientRect().top + 8;
        const sections = [...(ref.current?.querySelectorAll(".dr-file") ?? [])];

        return (
            sections.find((each) => each.getBoundingClientRect().bottom > top + 40) ?? sections[0]
        );
    };

    const onKey = (event) => {
        if (
            event.defaultPrevented ||
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)
        ) {
            return;
        }

        const sections = [...(ref.current?.querySelectorAll(".dr-file") ?? [])];
        // The file last gone to, while it is on screen; otherwise the one at the top. A smooth scroll still on its
        // way would otherwise make a second press go to the same file.
        const chosen = sections.find((each) => each.dataset.path === current);
        const box = chosen?.getBoundingClientRect();
        const here = box && box.bottom > 0 && box.top < innerHeight ? chosen : atTop();
        const index = sections.indexOf(here);
        const key = event.key;

        if (event.target.matches(".dv-go") && (key === "ArrowUp" || key === "ArrowDown")) {
            const lines = [...event.target.closest("table").querySelectorAll(".dv-go")];
            const next = lines[lines.indexOf(event.target) + (key === "ArrowUp" ? -1 : 1)];

            if (next) {
                const previous = lines.find((line) => line.tabIndex === 0);

                if (previous) {
                    previous.tabIndex = -1;
                }

                next.tabIndex = 0;
                next.focus();
            }
        } else if (key === "j" || key === "k") {
            const next =
                sections[
                    Math.max(0, Math.min(sections.length - 1, index + (key === "j" ? 1 : -1)))
                ];

            if (next) {
                scrollTo(next.dataset.path);
            }
        } else if (key === "n" || key === "p") {
            // Land just below each file's sticky header, even when the controls wrap onto another row.
            const changed = ".dv-row.add, .dv-row.del, .dv-row.change";
            const starts = [...ref.current.querySelectorAll(changed)].filter(
                (row) => !row.previousElementSibling?.matches(changed),
            );
            const scroller = ref.current.closest(".files-body, .sheet-body");
            const top = scroller.getBoundingClientRect().top;
            const distance = (row) =>
                row.getBoundingClientRect().top -
                top -
                row.closest(".dv").querySelector(".dv-head").offsetHeight -
                4;
            const target =
                key === "n"
                    ? starts.find((row) => distance(row) > 2)
                    : starts.findLast((row) => distance(row) < -2);

            if (target) {
                setCurrent(target.closest(".dr-file").dataset.path);
                scroller.scrollBy({ top: distance(target), behavior: behavior() });
            }
        } else if (key === "v" && here) {
            const path = here.dataset.path;

            setViewed(path, isViewed({ path }) ? undefined : (prints.current[path] ?? "?"));
        } else if (key === "s") {
            const next = nextLayout(diffPrefs.layout);

            setDiffPrefs({ layout: next });
            notify("info", `Diffs: ${next}.`);
        } else if (key === "w") {
            setDiffPrefs({ wrap: !diffPrefs.wrap });
        } else {
            return;
        }

        event.preventDefault();
    };

    if (error && !changes) {
        return html`<div class="dr" ref=${ref}><p class="dv-empty err">${error}</p></div>`;
    }

    if (!changes) {
        return html`<div class="dr" ref=${ref}><${Loader} label="Asking git" /></div>`;
    }

    const all = changes.files;

    return html`<div
        class=${`dr ${wide ? "wide" : ""}`}
        ref=${ref}
        tabindex="-1"
        onKeyDown=${onKey}
        onFocusIn=${(event) => {
            origin.current = event.target.matches(":is(.dv-go, .dv-tool):focus-visible")
                ? event.target
                : null;
        }}
    >
        <header class="dr-summary">
            ${
                changes.repo
                    ? html`<span class="dr-where mono">
                          ${
                              changes.repo.root !== cwd &&
                              html`<span class="dr-path">${shortPath(changes.repo.root, server?.home)}</span>`
                          }${
                              changes.repo.branch &&
                              (branchAvailable()
                                  ? html`<button
                                        class="dr-branch"
                                        type="button"
                                        title="Switch or make a branch"
                                        onClick=${() => openSheet({ type: "branch", from: ".dr .dr-branch" })}
                                    >
                                        <${Icon} name="fork" size=${12} />
                                        <span title=${changes.repo.branch}>${changes.repo.branch}</span>
                                    </button>`
                                  : html`<span class="dr-branch" title="Branch">
                                        <${Icon} name="fork" size=${12} />
                                        <span title=${changes.repo.branch}>${changes.repo.branch}</span>
                                    </span>`)
                          }
                      </span>`
                    : html`<span class="muted small">Not a git repository: only Pi's edits are listed.</span>`
            }
            ${
                all.length > 0 &&
                html`<span class="dr-stats">
                    <strong>${files.length} ${files.length === 1 ? "file" : "files"}</strong>
                    <${ChangeCounts} added=${added} removed=${removed} />
                    <span class="dr-viewed">${seen} of ${files.length} viewed</span>
                </span>`
            }
            <span class="dr-actions">
                ${all.length > 0 && html`<${LayoutSwitch} />`}
                <button
                    class="icon-button dv-tool"
                    type="button"
                    title="Look again"
                    aria-label="Refresh"
                    onClick=${refresh}
                >
                    <${Icon} name="reload" size=${15} />
                </button>
            </span>
        </header>
        ${
            all.length > 0 &&
            html`<div class="dr-tools">
                <input
                    class="dr-filter"
                    type="search"
                    aria-label="Filter files"
                    placeholder="Filter files"
                    value=${filter}
                    onInput=${(event) => setFilter(event.currentTarget.value)}
                    autocapitalize="off"
                    autocomplete="off"
                    spellcheck="false"
                />
                ${
                    all.some((file) => file.byPi) &&
                    html`<button
                        type="button"
                        class=${`chip toggle ${onlyPi ? "on" : ""}`}
                        aria-pressed=${onlyPi ? "true" : "false"}
                        title="Only the files Pi edited"
                        onClick=${() => setOnlyPi(!onlyPi)}
                    >
                        π only
                    </button>`
                }
                <${WrapToggle} />
                ${
                    !wide &&
                    html`<button
                        type="button"
                        class=${`chip toggle ${treeOpen ? "on" : ""}`}
                        aria-expanded=${treeOpen ? "true" : "false"}
                        onClick=${() => setTreeOpen(!treeOpen)}
                    >
                        Files
                    </button>`
                }
            </div>`
        }
        ${
            changes.repo &&
            all.length === 0 &&
            html`<div class="dr-clean">
                <${Icon} name="check" size=${22} />
                <p>No uncommitted changes${changes.repo.branch ? ` on ${changes.repo.branch}` : ""}.</p>
            </div>`
        }
        ${
            all.length > 0 &&
            html`<div class="dr-main">
                ${
                    (wide || treeOpen) &&
                    html`<nav class="dr-tree" aria-label="Changed files">
                        <${TreeNode}
                            node=${tree}
                            depth=${0}
                            current=${current}
                            viewed=${isViewed}
                            onPick=${scrollTo}
                        />
                        ${files.length === 0 && html`<p class="muted small">No file matches.</p>`}
                    </nav>`
                }
                <div class="dr-files">
                    ${files.map(
                        (file) => html`<${ReviewFile}
                            key=${file.path}
                            id=${id}
                            file=${file}
                            root=${changes.repo.root}
                            base=${changes.repo.head}
                            open=${!folded[file.path]}
                            viewedAs=${viewed[file.path]}
                            onToggle=${() => {
                                if (isViewed(file)) {
                                    setViewed(file.path, undefined);
                                    setFolded((each) => ({ ...each, [file.path]: false }));
                                } else {
                                    setFolded((each) => ({
                                        ...each,
                                        [file.path]: !each[file.path],
                                    }));
                                }
                            }}
                            onViewed=${setViewed}
                            onLoaded=${(path, print) => {
                                prints.current[path] = print;
                                // Marked viewed before its diff arrived: as of this one.
                                setViewedState((before) => {
                                    if (before[path] !== "?") {
                                        return before;
                                    }

                                    const next = { ...before, [path]: print };

                                    writeViewed(id, next);

                                    return next;
                                });
                            }}
                            onChanged=${load}
                        />`,
                    )}
                    ${
                        changes.more > 0 &&
                        html`<p class="muted small">
                            And ${changes.more} more changed ${changes.more === 1 ? "file" : "files"}, not listed here.
                        </p>`
                    }
                </div>
            </div>`
        }
        ${
            changes.piOnly.length > 0 &&
            html`<div class="dr-pionly">
                <div class="group-title">${changes.repo ? "Pi also edited (no uncommitted change)" : "Pi wrote or edited"}</div>
                ${changes.piOnly.map(
                    (
                        each,
                    ) => html`<button type="button" class="list-item" onClick=${() => jumpToEntry(each.entryId)}>
                        <span class="mono">${shortPath(each.path, server?.home)}</span>
                        <span class="muted small">show</span>
                    </button>`,
                )}
            </div>`
        }
    </div>`;
}
