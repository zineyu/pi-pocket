import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPocketServer } from "./app.ts";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 3100);
const host = process.env.HOST ?? "127.0.0.1";
const dataDir = process.env.DATA_DIR ?? join(here, "../../../data");
const webDist = join(here, "../../web/dist");

const server = createPocketServer({
    dbPath: join(dataDir, "pocket.db"),
    staticDir: existsSync(webDist) ? webDist : undefined,
});

const info = await server.listen(port, host);

console.log(`Pi Pocket v2 listening at ${info.url} (db: ${join(dataDir, "pocket.db")})`);

const shutdown = () => {
    void server.close().finally(() => process.exit(0));
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
