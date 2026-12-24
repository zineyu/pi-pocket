import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";

function listeningPorts(): Map<number, { v6only: boolean }> {
    const ports = new Map<number, { v4: boolean; v6: boolean }>();

    for (const [file, v6] of [
        ["/proc/net/tcp", false],
        ["/proc/net/tcp6", true],
    ] as const) {
        let text: string;

        try {
            text = readFileSync(file, "utf8");
        } catch {
            continue;
        }

        for (const line of text.split("\n").slice(1)) {
            const fields = line.trim().split(/\s+/);

            if (fields[3] !== "0A") {
                continue;
            }

            const [address = "", hex = ""] = (fields[1] ?? "").split(":");
            const port = Number.parseInt(hex, 16);

            if (!Number.isInteger(port)) {
                continue;
            }

            const local = v6
                ? /^(0{32}|0{24}01000000|0{16}FFFF0000(0{8}|[0-9A-F]{6}7F))$/i.test(address)
                : /^(00000000|[0-9A-F]{6}7F)$/i.test(address);

            if (!local) {
                continue;
            }

            const entry = ports.get(port) ?? { v4: false, v6: false };

            if (v6) {
                entry.v6 = true;
            } else {
                entry.v4 = true;
            }

            ports.set(port, entry);
        }
    }

    return new Map([...ports].map(([port, entry]) => [port, { v6only: entry.v6 && !entry.v4 }]));
}

function probe(port: number, v6only: boolean): Promise<{ title: string } | undefined> {
    return new Promise((done) => {
        const request = httpRequest(
            {
                host: v6only ? "::1" : "127.0.0.1",
                port,
                path: "/",
                method: "GET",
                timeout: 800,
                headers: { accept: "text/html" },
            },
            (response) => {
                let body = "";

                response.setEncoding("utf8");
                response.on("data", (chunk: string) => {
                    body += chunk;

                    if (body.length > 65_536) {
                        response.destroy();
                    }
                });
                const finish = () =>
                    done({
                        title: (/<title[^>]*>([^<]*)<\/title>/i.exec(body)?.[1] ?? "")
                            .replace(/\s+/g, " ")
                            .trim()
                            .slice(0, 80),
                    });

                response.on("end", finish);
                response.on("close", finish);
            },
        );

        request.on("timeout", () => request.destroy());
        request.on("error", () => done(undefined));
        request.end();
    });
}

export async function localServers(
    exclude: readonly number[] = [],
): Promise<{ port: number; url: string; title: string }[]> {
    const ports = [...listeningPorts()]
        .filter(([port]) => port >= 1024 && port <= 32767 && !exclude.includes(port))
        .slice(0, 40);
    const found = await Promise.all(
        ports.map(async ([port, { v6only }]) => ({ port, answer: await probe(port, v6only) })),
    );

    return found
        .filter((each) => each.answer !== undefined)
        .map((each) => ({
            port: each.port,
            url: `http://localhost:${each.port}/`,
            title: each.answer!.title,
        }))
        .sort((a, b) => a.port - b.port);
}
