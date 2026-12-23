/**
 * Runs the tests in parallel pools: the full suite (`ci`), the fast unit tests alone (`unit`), or the tests that import
 * or mention the files changed on this branch (`changed`).
 *
 * Browser tests keep at most 4 files at a time: each file starts its own Chromium, and more than 4 at once made
 * browsers close and tests fail. The rest run in a pool of their own, so they use the other cores.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const testDir = join(root, "test");
const sources = new Map();

const source = (file) => {
    let text = sources.get(file);

    if (text === undefined) {
        text = readFileSync(join(root, file), "utf8");
        sources.set(file, text);
    }

    return text;
};

const isFile = (path) => {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
};

/** The file a relative import names, or undefined for a package or a missing file. */
function resolveImport(from, specifier) {
    let target;

    if (specifier.startsWith(".")) {
        target = resolve(root, dirname(from), specifier);
    } else if (specifier.startsWith("/")) {
        target = resolve(root, "web", specifier.slice(1));
    } else if (specifier.startsWith("@pocket/shared/")) {
        target = resolve(root, "src", "shared", specifier.slice("@pocket/shared/".length));
    } else {
        return undefined;
    }

    for (const candidate of [
        target,
        `${target}.ts`,
        `${target}.js`,
        join(target, "index.ts"),
        join(target, "index.js"),
    ]) {
        if (isFile(candidate)) {
            return relative(root, candidate).replaceAll("\\", "/");
        }
    }

    return undefined;
}

/** Every repo file a file imports, statically or dynamically. */
function importsOf(file) {
    const imports = new Set();
    const code = source(file);

    for (const match of code.matchAll(/\b(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g)) {
        const resolved = resolveImport(file, match[1]);

        if (resolved !== undefined) {
            imports.add(resolved);
        }
    }

    return imports;
}

function walkTests(dir, out = []) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "fixtures") {
            continue;
        }

        const full = join(dir, entry.name);

        if (entry.isDirectory()) {
            walkTests(full, out);
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
            out.push(relative(root, full).replaceAll("\\", "/"));
        }
    }

    return out.sort();
}

const allTestTs = walkTests(testDir);
const testFiles = allTestTs.filter((file) => file.endsWith(".test.ts"));

const tests = testFiles.map((file) => {
    const code = source(file);
    const imports = importsOf(file);
    const browser =
        /findBrowser|new Browsers/.test(code) ||
        [...imports].some((path) => path.startsWith("src/server/browser"));
    const spawns = /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\s*\(/.test(code);

    return {
        file,
        code,
        imports,
        browser,
        unit: !imports.has("test/support/helpers.ts") && !browser && !spawns,
    };
});

const browserTests = new Set(tests.filter((test) => test.browser).map((test) => test.file));

const supportFiles = allTestTs.filter((file) => !file.endsWith(".test.ts"));

const supportImports = new Map(supportFiles.map((file) => [file, importsOf(file)]));

function testsImporting(file) {
    return tests.filter((test) => test.imports.has(file)).map((test) => test.file);
}

function git(args) {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });

    if (result.error !== undefined) {
        throw result.error;
    }

    return result;
}

/** Files changed on this branch (against `base`, or origin/main or main), plus uncommitted and untracked ones. */
function changedFiles(base) {
    if (base === undefined) {
        for (const candidate of ["origin/main", "main"]) {
            if (git(["rev-parse", "--verify", "--quiet", candidate]).status === 0) {
                base = candidate;
                break;
            }
        }
    }

    if (base === undefined) {
        base = "HEAD";
    } else {
        const merged = git(["merge-base", "HEAD", base]);

        if (merged.status !== 0) {
            throw new Error(
                `Cannot find the merge base between HEAD and ${base}: ${merged.stderr.trim()}`,
            );
        }

        base = merged.stdout.trim();
    }

    const diff = git(["diff", "--name-only", base]);

    if (diff.status !== 0) {
        throw new Error(diff.stderr.trim());
    }

    const untracked = git(["ls-files", "--others", "--exclude-standard"]);

    if (untracked.status !== 0) {
        throw new Error(untracked.stderr.trim());
    }

    return [
        ...new Set(
            `${diff.stdout}\n${untracked.stdout}`
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => line.length > 0),
        ),
    ].sort();
}

const ALL_TESTS_FILES = new Set(["package-lock.json", "tsconfig.json"]);

/** Test files related to the given changed files, by direct import, helper use, filename, or web UI coverage. */
function affectedTests(changed) {
    const selected = new Set();

    const add = (file) => {
        if (testFiles.includes(file)) {
            selected.add(file);
        }
    };

    for (const file of changed) {
        if (ALL_TESTS_FILES.has(file)) {
            for (const test of testFiles) {
                add(test);
            }

            continue;
        }

        add(file);

        for (const test of tests) {
            if (test.imports.has(file)) {
                add(test.file);
            }
        }

        // A helper that test files share: every test that imports it is affected.
        for (const [support, imports] of supportImports) {
            if (imports.has(file)) {
                for (const test of testsImporting(support)) {
                    add(test);
                }
            }
        }

        if (file.startsWith("src/") || file.startsWith("web/") || file.startsWith("docs/")) {
            const name = basename(file);
            const stem = name.replace(/\.[^.]+$/, "");

            for (const test of tests) {
                // Dynamic imports and paths built as strings name the file without an import statement.
                if (name.length > 3 && test.code.includes(name)) {
                    add(test.file);
                }

                if (
                    stem.length >= 3 &&
                    !["index", "main", "types"].includes(stem) &&
                    basename(test.file).includes(stem)
                ) {
                    add(test.file);
                }
            }
        }

        // Browser UI tests load web/ files and shared browser modules at runtime, without importing them.
        if (file.startsWith("web/") || file.startsWith("src/shared/")) {
            for (const test of browserTests) {
                add(test);
            }
        }

        if (file.startsWith("docs/")) {
            add("test/extensions/docs-examples.test.ts");
            add("test/server/docs.test.ts");
        }
    }

    return [...selected].sort();
}

function parseArgs(argv) {
    let mode = "ci";

    if (argv[0] !== undefined && !argv[0].startsWith("-")) {
        mode = argv.shift();
    }

    let base;
    let list = false;
    const forward = [];

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];

        if (arg === "--base") {
            base = argv[++index];
        } else if (arg.startsWith("--base=")) {
            base = arg.slice("--base=".length);
        } else if (arg === "--list") {
            list = true;
        } else {
            forward.push(arg);
        }
    }

    return { mode, base, list, forward };
}

function plansFor(files, pool) {
    const cpus = availableParallelism();
    const limit = Math.min(cpus, 12);

    if (files.length === 0) {
        return [];
    }

    if (pool === "unit") {
        return [{ files, concurrency: Math.min(limit, files.length) }];
    }

    const browser = files.filter((file) => browserTests.has(file));
    const plain = files.filter((file) => !browserTests.has(file));
    const plans = [];

    if (browser.length > 0) {
        const concurrency = Math.min(browser.length, 4, Math.max(1, Math.floor(cpus / 2)));

        plans.push({ files: browser, concurrency });
    }

    if (plain.length > 0) {
        const taken = browser.length > 0 ? Math.min(4, Math.max(1, Math.floor(cpus / 2))) : 0;
        const concurrency = Math.min(plain.length, Math.max(1, Math.min(limit, cpus - taken)));

        plans.push({ files: plain, concurrency });
    }

    return plans;
}

function runPool(files, concurrency, forward) {
    return new Promise((resolvePromise) => {
        const args = [
            join(root, "node_modules/vitest/vitest.mjs"),
            "run",
            `--maxWorkers=${concurrency}`,
        ];

        args.push(...forward, ...files);

        const child = spawn(process.execPath, args, { cwd: root, stdio: "inherit" });

        child.on("error", (error) => {
            console.error(error.message);
            resolvePromise(1);
        });
        child.on("close", (code, signal) => {
            resolvePromise(code ?? (signal === null ? 0 : 1));
        });
    });
}

async function main() {
    const { mode, base, list, forward } = parseArgs(process.argv.slice(2));

    if (!["unit", "changed", "ci"].includes(mode)) {
        console.error(`Unknown test mode: ${mode}. Use unit, changed, or ci.`);
        process.exitCode = 2;

        return;
    }

    let files;
    let pool = "all";

    if (mode === "unit") {
        files = tests.filter((test) => test.unit).map((test) => test.file);
        pool = "unit";
    } else if (mode === "changed") {
        const changed = changedFiles(base);

        files = affectedTests(changed);

        if (files.length === 0) {
            console.log("No tests affected by the current changes.");

            return;
        }

        console.log(
            `Running ${files.length} affected test file${files.length === 1 ? "" : "s"} for ${changed.length} changed file${changed.length === 1 ? "" : "s"}.`,
        );
    } else {
        files = testFiles;
    }

    if (list) {
        for (const file of files) {
            console.log(file);
        }

        return;
    }

    const results = await Promise.all(
        plansFor(files, pool).map(({ files: poolFiles, concurrency }) =>
            runPool(poolFiles, concurrency, forward),
        ),
    );

    if (results.some((code) => code !== 0)) {
        process.exitCode = 1;
    }
}

await main();
