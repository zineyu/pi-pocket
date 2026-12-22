/**
 * Build and verify Pi Pocket's TypeScript server and browser modules with esbuild.
 * Outputs compiled server entries to `dist/` and verifies the entire `web/app.js` ESM graph.
 */
import { readFileSync } from "node:fs";
import { build } from "esbuild";

const indexHtml = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
const importMapMatch = /<script type="importmap">([\s\S]*?)<\/script>/.exec(indexHtml);
const webExternals = importMapMatch ? Object.keys(JSON.parse(importMapMatch[1]).imports ?? {}) : [];

await Promise.all([
    build({
        entryPoints: ["src/launcher/main.ts", "src/server/main.ts"],
        outdir: "dist",
        bundle: false,
        platform: "node",
        format: "esm",
        target: "node22",
        sourcemap: true,
    }),
    build({
        entryPoints: ["web/app.js"],
        outfile: "dist/web/app.bundle.js",
        bundle: true,
        platform: "browser",
        format: "esm",
        target: "es2022",
        external: webExternals,
    }),
]);
