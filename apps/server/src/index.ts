import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPocketServer } from "./app.ts";
import { RESTART_EXIT_CODE } from "./cli.ts";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 3100);
const host = process.env.HOST ?? "127.0.0.1";
const dataDir = resolve(process.env.DATA_DIR ?? join(here, "../../../data"));
const webDist = join(here, "../../web/dist");
let closing: Promise<void> | undefined;

const server = await createPocketServer({
    dbPath: join(dataDir, "pocket.db"),
    staticDir: existsSync(webDist) ? webDist : undefined,
    onRestart: () => {
        shutdown(RESTART_EXIT_CODE);
    },
});

function shutdown(code: number): void {
    if (closing !== undefined) {
        return;
    }

    const force = setTimeout(() => process.exit(code), 2000);

    force.unref();
    closing = server
        .close()
        .catch((error: unknown) => {
            console.error(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
            clearTimeout(force);
            process.exit(code);
        });
}

const info = await server.listen(port, host);
const signInToken = server.owner.takeInitialToken();

console.log(`Pi Pocket listening at ${info.url} (db: ${join(dataDir, "pocket.db")})`);

if (signInToken !== undefined) {
    console.log(
        `Owner sign-in link (one-time, first boot): ${info.url}/login?token=${encodeURIComponent(signInToken)}`,
    );
}

process.once("SIGINT", () => shutdown(0));
process.once("SIGTERM", () => shutdown(0));
