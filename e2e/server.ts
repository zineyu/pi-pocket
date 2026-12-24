import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { createPocketServer } from "../apps/server/src/app.ts";

const dataDir = process.env.E2E_DATA_DIR ?? mkdtempSync(join(tmpdir(), "pi-pocket-e2e-data-"));
const ownsDir = process.env.E2E_DATA_DIR === undefined;
const runtime = await ModelRuntime.create({
    refreshOnCreate: false,
    modelsPath: null,
    authPath: join(dataDir, "auth.json"),
});
const faux = fauxProvider({ models: [{ id: "faux-1" }] });

runtime.registerNativeProvider(faux.provider);
faux.setResponses(
    Array.from({ length: 40 }, () =>
        fauxAssistantMessage([fauxText("Hello from mock provider: streamed tokens complete.")]),
    ),
);

const server = createPocketServer({
    dbPath: join(dataDir, "pocket.db"),
    staticDir: resolve("apps/web/dist"),
    modelRuntime: runtime,
});

server.settings.patch({ defaultModel: { provider: "faux", modelId: "faux-1" } });

const port = Number(process.env.E2E_PORT ?? 0);
const host = process.env.E2E_HOST ?? "127.0.0.1";
const info = await server.listen(port, host);
const token = server.owner.takeInitialToken();

console.log(
    `E2E_READY ${JSON.stringify({
        url: info.url,
        signInLink:
            token === undefined
                ? `${info.url}/login`
                : `${info.url}/login?token=${encodeURIComponent(token)}`,
    })}`,
);

let closing = false;
const shutdown = (): void => {
    if (closing) {
        return;
    }

    closing = true;
    void server.close().finally(() => {
        if (ownsDir) {
            rmSync(dataDir, { recursive: true, force: true });
        }

        process.exit(0);
    });
};

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
