/**
 * Collects architectural metrics for `src/server/` and `web/` and optionally enforces
 * baseline ratchet ceilings (`--check`) to prevent regressions during refactoring.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_ROOT = resolve(import.meta.dirname, "..");
const LARGE_FILE_THRESHOLD = 1500;

/**
 * Current baseline ceilings (Phase 0). Lower these numbers as refactoring progresses;
 * do not raise them without an explicit architectural decision.
 */
export const ARCH_BASELINE = {
    serverRootFiles: 2,
    serverCycleCount: 0,
    serverSccCount: 0,
    appLines: 944,
    pocketAppRefs: 9,
    httpErrorOutsideHttp: 0,
    largeServerFileCount: 0,
    webRootFiles: 2,
    webCycleCount: 0,
    largeWebFileCount: 2,
};

const BASELINE_LABELS = {
    serverRootFiles: "src/server/ root flat files",
    serverCycleCount: "src/server/ circular dependency chains",
    serverSccCount: "src/server/ strongly connected components (>1 file)",
    appLines: "PocketApp (app.ts) line count",
    pocketAppRefs: "src/server/ files referencing PocketApp or importing app.ts",
    httpErrorOutsideHttp: "non-http/ src/server/ files referencing HttpError",
    largeServerFileCount: `src/server/ files > ${LARGE_FILE_THRESHOLD} lines`,
    webRootFiles: "web/ root flat .js files",
    webCycleCount: "web/ circular dependency chains",
    largeWebFileCount: `web/ files > ${LARGE_FILE_THRESHOLD} lines`,
};

function toPosix(pathValue) {
    return pathValue.replaceAll("\\", "/");
}

function collectFiles(rootDir, predicate) {
    const results = [];

    function walk(currentDir) {
        const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
            a.name.localeCompare(b.name),
        );

        for (const entry of entries) {
            const fullPath = join(currentDir, entry.name);

            if (entry.isDirectory()) {
                walk(fullPath);
            } else if (entry.isFile()) {
                const rel = toPosix(relative(rootDir, fullPath));

                if (predicate(rel)) {
                    results.push(rel);
                }
            }
        }
    }

    if (existsSync(rootDir)) {
        walk(rootDir);
    }

    results.sort((a, b) => a.localeCompare(b));

    return results;
}

function countLines(text) {
    if (text.length === 0) {
        return 0;
    }

    const lines = text.split("\n");

    return text.endsWith("\n") ? lines.length - 1 : lines.length;
}

function resolveRelativeImport(baseDir, fromRel, specifier, allFilesSet, targetExt) {
    const fromFull = join(baseDir, fromRel);
    const rawTarget = resolve(dirname(fromFull), specifier);
    let candidate = toPosix(relative(baseDir, rawTarget));

    if (targetExt === ".ts" && candidate.endsWith(".js")) {
        candidate = `${candidate.slice(0, -3)}.ts`;
    }

    const candidates = [candidate, `${candidate}${targetExt}`, `${candidate}/index${targetExt}`];

    for (const item of candidates) {
        if (allFilesSet.has(item)) {
            return item;
        }
    }

    return undefined;
}

function buildImportGraph(baseDir, files, targetExt) {
    const allFilesSet = new Set(files);
    const contents = new Map();
    const graph = new Map();
    const importPattern = /(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g;

    for (const file of files) {
        const text = readFileSync(join(baseDir, file), "utf8");
        const neighbors = new Set();

        contents.set(file, text);

        for (const match of text.matchAll(importPattern)) {
            const specifier = match[1];

            if (specifier === undefined) {
                continue;
            }

            const resolved = resolveRelativeImport(
                baseDir,
                file,
                specifier,
                allFilesSet,
                targetExt,
            );

            if (resolved !== undefined && resolved !== file) {
                neighbors.add(resolved);
            }
        }

        graph.set(
            file,
            [...neighbors].sort((a, b) => a.localeCompare(b)),
        );
    }

    return { contents, graph };
}

function findCycles(files, graph) {
    const visited = new Set();
    const stack = new Set();
    const path = [];
    const cycles = [];

    function dfs(node) {
        visited.add(node);
        stack.add(node);
        path.push(node);

        const neighbors = graph.get(node) ?? [];

        for (const next of neighbors) {
            if (!visited.has(next)) {
                dfs(next);
            } else if (stack.has(next)) {
                const startIndex = path.indexOf(next);

                if (startIndex >= 0) {
                    cycles.push([...path.slice(startIndex), next].join(" -> "));
                }
            }
        }

        path.pop();
        stack.delete(node);
    }

    for (const file of files) {
        if (!visited.has(file)) {
            dfs(file);
        }
    }

    return cycles;
}

function countStronglyConnectedComponents(files, graph) {
    let nextIndex = 0;
    const indices = new Map();
    const lowlinks = new Map();
    const onStack = new Set();
    const stack = [];
    let sccCount = 0;

    function strongConnect(node) {
        const currentIndex = nextIndex++;

        indices.set(node, currentIndex);
        lowlinks.set(node, currentIndex);
        stack.push(node);
        onStack.add(node);

        const neighbors = graph.get(node) ?? [];

        for (const next of neighbors) {
            if (!indices.has(next)) {
                strongConnect(next);
                lowlinks.set(node, Math.min(lowlinks.get(node), lowlinks.get(next)));
            } else if (onStack.has(next)) {
                lowlinks.set(node, Math.min(lowlinks.get(node), indices.get(next)));
            }
        }

        if (lowlinks.get(node) === indices.get(node)) {
            const component = [];

            while (true) {
                const member = stack.pop();

                onStack.delete(member);
                component.push(member);

                if (member === node) {
                    break;
                }
            }

            if (component.length > 1) {
                sccCount++;
            }
        }
    }

    for (const file of files) {
        if (!indices.has(file)) {
            strongConnect(file);
        }
    }

    return sccCount;
}

function findLargeFiles(files, contents, threshold) {
    const large = [];

    for (const file of files) {
        const lines = countLines(contents.get(file) ?? "");

        if (lines > threshold) {
            large.push({ file, lines });
        }
    }

    large.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));

    return large;
}

export function collectArchMetrics(rootDir = DEFAULT_ROOT) {
    const serverDir = join(rootDir, "src", "server");
    const webDir = join(rootDir, "web");

    const serverFiles = collectFiles(
        serverDir,
        (rel) => rel.endsWith(".ts") && !rel.endsWith(".d.ts"),
    );
    const webFiles = collectFiles(webDir, (rel) => rel.endsWith(".js"));

    const serverGraph = buildImportGraph(serverDir, serverFiles, ".ts");
    const webGraph = buildImportGraph(webDir, webFiles, ".js");

    const serverCycles = findCycles(serverFiles, serverGraph.graph);
    const serverSccCount = countStronglyConnectedComponents(serverFiles, serverGraph.graph);
    const webCycles = findCycles(webFiles, webGraph.graph);

    const appFile = serverFiles.includes("kernel/app/index.ts")
        ? "kernel/app/index.ts"
        : serverFiles.includes("kernel/app.ts")
          ? "kernel/app.ts"
          : serverFiles.includes("app.ts")
            ? "app.ts"
            : undefined;
    const appLines =
        appFile === undefined ? 0 : countLines(serverGraph.contents.get(appFile) ?? "");

    let pocketAppRefs = 0;
    let httpErrorOutsideHttp = 0;

    for (const file of serverFiles) {
        const text = serverGraph.contents.get(file) ?? "";
        const imports = serverGraph.graph.get(file) ?? [];

        if (
            file !== "app.ts" &&
            file !== "kernel/app.ts" &&
            file !== "kernel/app/index.ts" &&
            (/\bPocketApp\b/.test(text) ||
                imports.includes("app.ts") ||
                imports.includes("kernel/app.ts") ||
                imports.includes("kernel/app/index.ts"))
        ) {
            pocketAppRefs++;
        }

        if (
            !file.startsWith("http/") &&
            file !== "http.ts" &&
            file !== "errors.ts" &&
            file !== "kernel/errors.ts" &&
            /\bHttpError\b/.test(text)
        ) {
            httpErrorOutsideHttp++;
        }
    }

    const largeServerFiles = findLargeFiles(
        serverFiles,
        serverGraph.contents,
        LARGE_FILE_THRESHOLD,
    );
    const largeWebFiles = findLargeFiles(webFiles, webGraph.contents, LARGE_FILE_THRESHOLD);

    return {
        serverRootFiles: serverFiles.filter((file) => !file.includes("/")).length,
        serverTotalFiles: serverFiles.length,
        serverCycles,
        serverCycleCount: serverCycles.length,
        serverSccCount,
        appFile: appFile ?? null,
        appLines,
        pocketAppRefs,
        httpErrorOutsideHttp,
        largeServerFiles,
        largeServerFileCount: largeServerFiles.length,
        webRootFiles: webFiles.filter((file) => !file.includes("/")).length,
        webTotalFiles: webFiles.length,
        webCycles,
        webCycleCount: webCycles.length,
        largeWebFiles,
        largeWebFileCount: largeWebFiles.length,
    };
}

function checkAgainstBaseline(metrics, baseline) {
    const regressions = [];

    for (const [key, ceiling] of Object.entries(baseline)) {
        const actual = metrics[key];

        if (typeof actual === "number" && actual > ceiling) {
            regressions.push({ key, label: BASELINE_LABELS[key] ?? key, actual, ceiling });
        }
    }

    return regressions;
}

function printReport(metrics, showCycles) {
    const lines = [
        "Architecture Metrics",
        "====================",
        `src/server/ total .ts files: ${metrics.serverTotalFiles}`,
        `src/server/ root flat files: ${metrics.serverRootFiles} (ceiling ${ARCH_BASELINE.serverRootFiles})`,
        `src/server/ circular dependency chains: ${metrics.serverCycleCount} (ceiling ${ARCH_BASELINE.serverCycleCount})`,
        `src/server/ strongly connected components (>1 file): ${metrics.serverSccCount} (ceiling ${ARCH_BASELINE.serverSccCount})`,
        `PocketApp (${metrics.appFile ?? "missing"}) line count: ${metrics.appLines} (ceiling ${ARCH_BASELINE.appLines})`,
        `src/server/ files referencing PocketApp / app.ts: ${metrics.pocketAppRefs} (ceiling ${ARCH_BASELINE.pocketAppRefs})`,
        `non-http/ src/server/ files referencing HttpError: ${metrics.httpErrorOutsideHttp} (ceiling ${ARCH_BASELINE.httpErrorOutsideHttp})`,
        `src/server/ files > ${LARGE_FILE_THRESHOLD} lines: ${metrics.largeServerFileCount} (ceiling ${ARCH_BASELINE.largeServerFileCount})`,
        `web/ total .js files: ${metrics.webTotalFiles}`,
        `web/ root flat .js files: ${metrics.webRootFiles} (ceiling ${ARCH_BASELINE.webRootFiles})`,
        `web/ circular dependency chains: ${metrics.webCycleCount} (ceiling ${ARCH_BASELINE.webCycleCount})`,
        `web/ files > ${LARGE_FILE_THRESHOLD} lines: ${metrics.largeWebFileCount} (ceiling ${ARCH_BASELINE.largeWebFileCount})`,
    ];

    console.log(lines.join("\n"));

    if (showCycles) {
        if (metrics.serverCycles.length > 0) {
            console.log("\nsrc/server/ cycles:");

            for (const cycle of metrics.serverCycles) {
                console.log(`  ${cycle}`);
            }
        }

        if (metrics.webCycles.length > 0) {
            console.log("\nweb/ cycles:");

            for (const cycle of metrics.webCycles) {
                console.log(`  ${cycle}`);
            }
        }
    }
}

function main() {
    const { values } = parseArgs({
        args: process.argv.slice(2),
        options: {
            json: { type: "boolean" },
            check: { type: "boolean" },
            cycles: { type: "boolean" },
            help: { type: "boolean", short: "h" },
        },
        strict: true,
        allowPositionals: false,
    });

    if (values.help) {
        console.log("node scripts/check-arch.mjs [--json] [--check] [--cycles]");

        return;
    }

    const metrics = collectArchMetrics(DEFAULT_ROOT);

    if (values.json) {
        console.log(JSON.stringify(metrics, null, 4));
    } else if (!values.check) {
        printReport(metrics, values.cycles === true);
    }

    if (values.check) {
        const regressions = checkAgainstBaseline(metrics, ARCH_BASELINE);

        if (regressions.length > 0) {
            console.error("Architecture baseline check failed:");

            for (const item of regressions) {
                console.error(
                    `  ${item.label}: ${item.actual} exceeds ceiling ${item.ceiling} (${item.key})`,
                );
            }

            process.exitCode = 1;

            return;
        }

        if (!values.json) {
            console.log(
                `Architecture check passed (server: ${metrics.serverRootFiles} root, ${metrics.serverCycleCount} cycles, ${metrics.serverSccCount} SCCs, ${metrics.pocketAppRefs} PocketApp refs, ${metrics.httpErrorOutsideHttp} HttpError refs; web: ${metrics.webRootFiles} root, ${metrics.webCycleCount} cycles).`,
            );
        }
    }
}

const entryHref = process.argv[1] === undefined ? undefined : pathToFileURL(process.argv[1]).href;

if (
    import.meta.url === entryHref ||
    (import.meta.url === pathToFileURL(fileURLToPath(import.meta.url)).href &&
        process.argv[1] === fileURLToPath(import.meta.url))
) {
    main();
}
