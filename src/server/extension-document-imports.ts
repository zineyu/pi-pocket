/**
 * A package a drop-in does not have of its own comes from Pi Pocket's, with no `node_modules` link.
 */
import { createRequire, registerHooks } from "node:module";
import { sep } from "node:path";
import { pathToFileURL } from "node:url";

/** Pi Pocket's own package root: a package resolved from here is the very one the server runs. */
const appUrl = new URL("../../package.json", import.meta.url).href;
const appRequire = createRequire(appUrl);

const NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);

/** Not a path or a URL: `preact`, `@earendil-works/pi-mcp/oauth`. */
function isBare(specifier: string): boolean {
    return !/^(\.{0,2}\/|[a-zA-Z][a-zA-Z\d+.-]*:|#|\\)/.test(specifier);
}

type Scope = { directory: string };
type Owner = { scope: Scope; module: string; root: string };
const scopes = new Map<string, Scope>();
const owners = new Map<string, Owner>();
let registered = false;

function ownerOf(url: string): Owner | undefined {
    const known = owners.get(url);

    if (known !== undefined) {
        return known;
    }

    for (const scope of scopes.values()) {
        if (url.startsWith(scope.directory)) {
            const module = decodeURIComponent(url.slice(scope.directory.length).split(/[/?#]/)[0]!);

            return { scope, module: module.replace(/\.ts$/, ""), root: scope.directory };
        }
    }

    return undefined;
}

/** Add one loader's drop-in folder. The native hook also follows explicitly symlinked extension source files. */
export function documentImports(directory: string): () => void {
    const folder = pathToFileURL(directory.endsWith(sep) ? directory : directory + sep).href;
    const scope: Scope = { directory: folder };

    scopes.set(folder, scope);

    if (!registered) {
        registerHooks({
            resolve(specifier, context, nextResolve) {
                const parent =
                    context.parentURL === undefined ? undefined : ownerOf(context.parentURL);

                let resolved: ReturnType<typeof nextResolve>;

                try {
                    resolved = nextResolve(specifier, context);
                } catch (error) {
                    // Where links are blocked, the drop-in folder has no `node_modules` link to Pi Pocket's packages:
                    // resolve as Pi Pocket itself does. A package the drop-in has of its own resolved above.
                    if (
                        parent === undefined ||
                        !isBare(specifier) ||
                        !NOT_FOUND.has((error as NodeJS.ErrnoException).code ?? "")
                    ) {
                        throw error;
                    }

                    try {
                        // `require` ignores another `parentURL`: Pi Pocket's own `require` finds it instead.
                        return (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND"
                            ? { url: pathToFileURL(appRequire.resolve(specifier)).href }
                            : nextResolve(specifier, { ...context, parentURL: appUrl });
                    } catch {
                        throw error;
                    }
                }

                // Node resolves symlinks before the next parentURL. Follow only imports inside extension source
                // trees, not arbitrary shared dependencies: a shared helper can also run on behalf of core.
                const requestedUrl = specifier.startsWith("file:")
                    ? specifier
                    : parent !== undefined && specifier.startsWith(".")
                      ? new URL(specifier, context.parentURL).href
                      : undefined;
                const requested =
                    requestedUrl === undefined
                        ? undefined
                        : parent !== undefined && requestedUrl.startsWith(parent.root)
                          ? parent
                          : ownerOf(requestedUrl);
                const owner =
                    parent !== undefined && resolved.url.startsWith(parent.root)
                        ? parent
                        : (requested ?? ownerOf(resolved.url));

                if (owner !== undefined && resolved.url.startsWith("file:")) {
                    owners.set(
                        resolved.url,
                        resolved.url.startsWith(owner.root)
                            ? owner
                            : { ...owner, root: new URL("./", resolved.url).href },
                    );
                }

                return resolved;
            },
        });
        registered = true;
    }

    return () => {
        if (scopes.get(folder) === scope) {
            scopes.delete(folder);
        }

        for (const [url, owner] of owners) {
            if (owner.scope === scope) {
                owners.delete(url);
            }
        }
    };
}
