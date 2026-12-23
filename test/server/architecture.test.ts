// Directory boundaries: the server kernel keeps only bottom primitives, the server never imports the browser tree,
// browser core does not depend on feature directories, and web directories form the declared acyclic layering.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { test } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const rel = (path: string) => relative(ROOT, path).split(sep).join("/");

function walk(dir: string, extensions: readonly string[], out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
            continue;
        }

        const full = join(dir, entry.name);

        if (entry.isDirectory()) {
            walk(full, extensions, out);
        } else if (extensions.includes(extname(full)) && !full.endsWith(".d.ts")) {
            out.push(rel(full));
        }
    }

    return out;
}

/** Resolve a relative import, a `/shared/...` browser import, or a `@pocket/shared/...` browser import. */
function resolveImport(from: string, specifier: string): string | undefined {
    let base: string;

    if (specifier.startsWith(".")) {
        base = resolve(ROOT, dirname(from), specifier);
    } else if (specifier.startsWith("@pocket/shared/")) {
        base = resolve(ROOT, "src", "shared", specifier.slice("@pocket/shared/".length));
    } else if (specifier.startsWith("/")) {
        base = resolve(ROOT, "web", specifier.slice(1));
    } else {
        return undefined;
    }

    for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.js`,
        join(base, "index.ts"),
        join(base, "index.js"),
    ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
            return rel(candidate);
        }
    }

    return `!UNRESOLVED:${specifier}`;
}

interface ImportEdge {
    from: string;
    to: string;
    kind: "value" | "type" | "dynamic";
}

function importsOf(from: string): ImportEdge[] {
    const file = join(ROOT, from);
    const text = readFileSync(file, "utf8");
    const source = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
        from.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS,
    );
    const edges: ImportEdge[] = [];

    const add = (specifier: string, kind: ImportEdge["kind"]) => {
        const to = resolveImport(from, specifier);

        if (to !== undefined) {
            edges.push({ from, to, kind });
        }
    };

    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const clause = node.importClause;
            let kind: ImportEdge["kind"] = "value";

            if (clause?.isTypeOnly) {
                kind = "type";
            } else if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
                const runtime = clause.namedBindings.elements.some((each) => !each.isTypeOnly);

                if (!clause.name && !runtime) {
                    kind = "type";
                }
            }

            add(node.moduleSpecifier.text, kind);
        } else if (
            ts.isExportDeclaration(node) &&
            node.moduleSpecifier &&
            ts.isStringLiteral(node.moduleSpecifier)
        ) {
            const typeOnly =
                node.isTypeOnly ||
                (node.exportClause !== undefined &&
                    ts.isNamedExports(node.exportClause) &&
                    node.exportClause.elements.length > 0 &&
                    node.exportClause.elements.every((each) => each.isTypeOnly));

            add(node.moduleSpecifier.text, typeOnly ? "type" : "value");
        } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length === 1
        ) {
            const argument = node.arguments[0];

            if (argument !== undefined && ts.isStringLiteral(argument)) {
                add(argument.text, "dynamic");
            }
        }

        ts.forEachChild(node, visit);
    };

    visit(source);

    return edges;
}

function dirOfWeb(file: string): string {
    const parts = file.split("/");

    return parts.length <= 2 ? "(root)" : parts[1]!;
}

test("server kernel has no outgoing imports to other server domains", () => {
    const files = walk(join(ROOT, "src/server/kernel"), [".ts"]);
    const outgoing = files
        .flatMap(importsOf)
        .filter((edge) => !edge.to.startsWith("src/server/kernel/"));

    assert.deepEqual(outgoing, []);
});

test("server infra imports only infra and kernel", () => {
    const files = walk(join(ROOT, "src/server/infra"), [".ts"]);
    const outgoing = files
        .flatMap(importsOf)
        .filter(
            (edge) =>
                !edge.to.startsWith("src/server/infra/") &&
                !edge.to.startsWith("src/server/kernel/"),
        );

    assert.deepEqual(outgoing, []);
});

test("src/server has no direct relative imports into web/", () => {
    const files = walk(join(ROOT, "src/server"), [".ts"]);
    const outgoing = files
        .flatMap(importsOf)
        .filter((edge) => edge.to.startsWith("web/") || edge.to.startsWith("!UNRESOLVED:"));

    assert.deepEqual(outgoing, []);
});

test("web/core does not import feature directories", () => {
    const files = walk(join(ROOT, "web/core"), [".js"]);
    const allowed = new Set(["web/core", "web/lib", "src/shared"]);
    const outgoing = files.flatMap(importsOf).filter((edge) => {
        if (edge.to.startsWith("!UNRESOLVED:")) {
            return true;
        }

        return edge.to.startsWith("web/") && !allowed.has(edge.to.split("/").slice(0, 2).join("/"));
    });

    assert.deepEqual(outgoing, []);
});

test("web directories follow the declared acyclic layering", () => {
    const order = [
        "(root)",
        "app",
        "sheets",
        "composer",
        "sessions",
        "panels",
        "transcript",
        "pip",
        "ext-host",
        "core",
        "lib",
    ];
    const rank = new Map(order.map((dir, index) => [dir, index]));
    const files = walk(join(ROOT, "web"), [".js"]);
    const directories = new Set(files.map(dirOfWeb));

    assert.deepEqual([...directories].sort(), [...order].sort());

    const violations: string[] = [];

    for (const edge of files.flatMap(importsOf)) {
        if (edge.to.startsWith("!UNRESOLVED:")) {
            violations.push(`${edge.from} -> ${edge.to}`);
            continue;
        }

        if (!edge.to.startsWith("web/")) {
            continue;
        }

        const from = dirOfWeb(edge.from);
        const to = dirOfWeb(edge.to);

        if (from === to) {
            continue;
        }

        const fromRank = rank.get(from);
        const toRank = rank.get(to);

        if (
            fromRank === undefined ||
            toRank === undefined ||
            (edge.kind !== "type" && fromRank >= toRank)
        ) {
            violations.push(`${edge.from} (${from}) -> ${edge.to} (${to})`);
        }
    }

    assert.deepEqual(violations, []);
});
