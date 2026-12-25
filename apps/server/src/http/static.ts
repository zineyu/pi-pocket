import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { Hono } from "hono";
import { AppError } from "@pi-pocket/shared";

const CONTENT_TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".webp": "image/webp",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".wasm": "application/wasm",
    ".webmanifest": "application/manifest+json",
};

/** Mount static SPA asset serving with path-traversal protection and immutable asset caching. */
export function mountStaticSpa(app: Hono, staticDir: string): void {
    const root = resolve(staticDir);
    const indexFile = join(root, "index.html");

    app.get("*", (c) => {
        const reqPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
        const candidate = resolve(root, reqPath);
        const safe = candidate === root || candidate.startsWith(`${root}/`);
        const exists = safe && existsSync(candidate) && statSync(candidate).isFile();
        const file = exists ? candidate : indexFile;

        if (!existsSync(file)) {
            throw new AppError("not_found", "Static asset not found");
        }

        const mime = CONTENT_TYPES[extname(file)] ?? "application/octet-stream";
        const servedIndex = file === indexFile || !exists;
        const cacheControl = servedIndex
            ? "no-store"
            : reqPath.startsWith("assets/")
              ? "public, max-age=31536000, immutable"
              : "no-cache";

        return new Response(readFileSync(file), {
            status: 200,
            headers: {
                "content-type": mime,
                "cache-control": cacheControl,
                "x-content-type-options": "nosniff",
            },
        });
    });
}
