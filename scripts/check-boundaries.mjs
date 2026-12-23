/**
 * Unless while running: prints the internal module boundary matrix and fails when a boundary invariant breaks.
 *
 * The built-in modules are internal features. They may depend on core services (the host), but the app no longer
 * offers a public extension API or a drop-in folder. This check keeps those boundaries from drifting back:
 * - every top-level `src/server/extensions/*.ts` is a module with a default export, listed in the loader's ORDER;
 * - `owner-settings.ts` does not switch on a built-in module's filename to trigger core service side effects;
 * - the public extension API and drop-in setup files stay gone;
 * - the loader and browser host no longer version-check modules with `POCKET_API` / `pocketApi`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const read = (file) => readFileSync(join(root, file), "utf8");
const failures = [];
const fail = (message) => failures.push(message);

const extensionsDir = "src/server/extensions";
const moduleFiles = readdirSync(join(root, extensionsDir))
    .filter((name) => name.endsWith(".ts"))
    .sort();

const loaderSource = read("src/server/extension-host/reload.ts");
const orderMatch = /const ORDER = \[([\s\S]*?)\];/.exec(loaderSource);
const ordered = orderMatch
    ? [...orderMatch[1].matchAll(/"([^"]+\.ts)"/g)].map((match) => match[1])
    : [];

if (ordered.length === 0) {
    fail("reload.ts has no ORDER list");
}

if (JSON.stringify([...ordered].sort()) !== JSON.stringify(moduleFiles)) {
    fail(
        `extensions folder and loader ORDER differ: folder=${moduleFiles.join(",")} order=${ordered.join(",")}`,
    );
}

for (const file of moduleFiles) {
    const source = read(`${extensionsDir}/${file}`);

    if (!/export default\b/.test(source)) {
        fail(
            `${extensionsDir}/${file} has no default export (the loader would report it as broken)`,
        );
    }

    if (/export const pocketApi\b/.test(source)) {
        fail(`${extensionsDir}/${file} still exports pocketApi`);
    }
}

// Only modules belong at the top of the extensions folder; local helper source files live in a subfolder or in
// src/server/orchestration. stall-classifier.ts used to be a top-level helper that the loader loaded and reported.
if (existsSync(join(root, extensionsDir, "stall-classifier.ts"))) {
    fail("stall-classifier.ts is back in src/server/extensions");
}

const ownerSettings = read("src/server/app/owner-settings.ts");
const ownerCode = ownerSettings
    .split("\n")
    .filter((line) => !/^\s*(?:import|export\s+\{).*from\s+["']/.test(line))
    .join("\n");

if (/["'`][a-z0-9-]+\.ts["'`]/.test(ownerCode)) {
    fail("owner-settings.ts still names a built-in module file in executable code");
}

for (const method of [
    "onExtensionDisabled",
    "onExtensionEnabled",
    "closeAll(",
    "stopAll(",
    "onDisabled(",
]) {
    if (ownerCode.includes(method)) {
        fail(`owner-settings.ts still calls ${method} instead of the module's own lifecycle`);
    }
}

for (const gone of [
    "types/pocket.d.ts",
    "docs/examples",
    "src/server/extension-host/dropin-config.ts",
    "src/server/extension-host/document-imports.ts",
    "nix/manage-extensions.sh",
    "nix/tests/extensions.sh",
]) {
    if (existsSync(join(root, gone))) {
        fail(`removed public extension path is back: ${gone}`);
    }
}

const openSource = read("src/server/app/open.ts");

for (const old of [
    "prepareDropInFolder",
    "writeDropInConfig",
    "linkTypes",
    "documentImports",
    'join(deps.dataDir, "extensions")',
]) {
    if (openSource.includes(old)) {
        fail(`open.ts still wires drop-in support: ${old}`);
    }
}

for (const [file, forbidden] of [
    ["src/server/extension-host/reload.ts", /\b(?:POCKET_API|OLDEST_POCKET_API|pocketApi)\b/],
    ["src/server/extension-host/web.ts", /\b(?:POCKET_API|OLDEST_POCKET_API)\b/],
    ["web/ext-host/extension-ui.js", /\b(?:pocketApi|POCKET_API|OLDEST_POCKET_API)\b/],
    ["web/ext-host/extension-api.js", /\bPOCKET_API\b/],
    ["web/ext-host/extension-spec.js", /\b(?:POCKET_API|OLDEST_POCKET_API)\b/],
]) {
    if (forbidden.test(read(file))) {
        fail(`${file} still version-checks the public extension API`);
    }
}

// ─── Matrix report ───────────────────────────────────────────────────────────

function walk(directory) {
    return readdirSync(join(root, directory)).flatMap((name) => {
        const path = join(directory, name);

        return statSync(join(root, path)).isDirectory() ? walk(path) : [path];
    });
}

function importsOf(file) {
    const source = read(file);
    const found = [];

    for (const match of source.matchAll(
        /\bimport\s+(type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g,
    )) {
        const specifier = match[3];

        if (!specifier.startsWith(".") && !specifier.startsWith("@pocket/")) {
            continue;
        }

        found.push({
            source: file,
            specifier,
            kind: match[1] === "type " ? "type" : "value",
        });
    }

    return found;
}

const extSources = moduleFiles.map((file) => `${extensionsDir}/${file}`);
const matrix = new Map();

for (const file of extSources) {
    const imports = importsOf(file);
    const value = imports.filter((entry) => entry.kind === "value");
    const host = value.filter((entry) => entry.specifier.includes("extension-host/"));
    const local = value.filter((entry) => entry.specifier.startsWith("./"));
    const core = value.filter(
        (entry) =>
            !entry.specifier.includes("extension-host/") && !entry.specifier.startsWith("./"),
    );

    matrix.set(file, { core, local, host, types: imports.length - value.length });
}

// PocketHost member usage in built-in modules and tests.
const hostSource = read("src/server/extension-host/host.ts");
const hostBody = hostSource.slice(
    hostSource.indexOf("export interface PocketHost {"),
    hostSource.indexOf("\n}\n", hostSource.indexOf("export interface PocketHost {")),
);
const members = [
    ...hostBody.matchAll(/^ {4}(?:readonly )?([A-Za-z_][A-Za-z0-9_]*)\??(?:\(|:)/gm),
].map((match) => match[1]);

const countMember = (files, member) => {
    const pattern = new RegExp(`\\.${member}\\b`, "g");
    let count = 0;

    for (const file of files) {
        count += (read(file).match(pattern) ?? []).length;
    }

    return count;
};

const testFiles = walk("test").filter((file) => file.endsWith(".ts"));
const memberRows = members.map((member) => ({
    member,
    builtin: countMember(extSources, member),
    tests: countMember(testFiles, member),
}));

// Core hardcoded references (reported for visibility; not all are removable: stored extension names are stable).
const coreFiles = walk("src/server").filter(
    (file) =>
        file.endsWith(".ts") &&
        !file.includes("/extensions/") &&
        !file.includes("/extension-host/"),
);
const webFiles = walk("web").filter((file) => file.endsWith(".js"));
const count = (files, pattern) =>
    files.reduce((sum, file) => sum + (read(file).match(pattern) ?? []).length, 0);

console.log("# Internal module boundary matrix");
console.log(
    "\nGenerated by `node scripts/check-boundaries.mjs`. Runtime value imports from non-extension-host internal modules:\n",
);
console.log(
    "| Built-in module | Core value imports | Local helper imports | extension-host imports | Type-only imports |",
);
console.log("| --- | --- | --- | --- | --- |");

for (const [file, row] of matrix) {
    console.log(
        `| ${basename(file)} | ${row.core.length} | ${row.local.length} | ${row.host.length} | ${row.types} |`,
    );
}

console.log("\n## Core imports by module\n");

for (const [file, row] of matrix) {
    const specs = row.core.map((entry) => entry.specifier).sort();

    console.log(`- ${basename(file)}: ${specs.length === 0 ? "(none)" : specs.join(", ")}`);
}

console.log("\n## PocketHost member usage\n");
console.log("| Member | Built-in modules | Tests |");
console.log("| --- | --- | --- |");

for (const row of memberRows) {
    console.log(`| ${row.member} | ${row.builtin} | ${row.tests} |`);
}

const unusedInBuiltins = memberRows
    .filter((row) => row.builtin === 0 && row.tests === 0)
    .map((row) => row.member);

console.log(`\nUnused in built-ins and tests: ${unusedInBuiltins.join(", ") || "(none)"}`);

console.log("\n## Hardcoded core/web references\n");
console.log(`- \`pocket-*\` literals in core server: ${count(coreFiles, /"pocket-[a-z0-9-]+"/g)}`);
console.log(`- \`pocket-*\` literals in web: ${count(webFiles, /["'`]pocket-[a-z0-9-]+["'`]/g)}`);
console.log(`- \`/api/x/\` occurrences in core server: ${count(coreFiles, /\/api\/x\//g)}`);
console.log(`- \`/api/x/\` occurrences in web: ${count(webFiles, /\/api\/x\//g)}`);
console.log(`- Top-level built-in modules: ${moduleFiles.length}`);
console.log(
    `- Built-in modules with zero runtime core value imports: ${[...matrix.values()].filter((row) => row.core.length === 0).length}`,
);

if (failures.length > 0) {
    console.error("\nBoundary violations:");

    for (const failure of failures) {
        console.error(`- ${failure}`);
    }

    process.exitCode = 1;
} else {
    console.log("\nAll boundary checks passed.");
}
