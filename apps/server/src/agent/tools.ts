import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import type { ImageContent, TextContent, Tool } from "@earendil-works/pi-ai";
import { Type, type Static, type TSchema } from "typebox";

export interface ToolExecutionContext {
    readonly cwd: string;
    readonly signal: AbortSignal;
}

export interface AgentToolResult {
    readonly content: (TextContent | ImageContent)[];
    readonly details?: unknown;
}

export interface ToolDefinition<TParams extends TSchema = TSchema> {
    readonly name: string;
    readonly label: string;
    readonly description: string;
    readonly parameters: TParams;
    execute(
        toolCallId: string,
        params: Static<TParams>,
        context: ToolExecutionContext,
    ): Promise<AgentToolResult>;
}

export function defineTool<TParams extends TSchema>(
    tool: ToolDefinition<TParams>,
): ToolDefinition<TParams> {
    return tool;
}

export function toToolDeclaration(tool: ToolDefinition): Tool {
    return {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as unknown as Record<string, unknown>,
    };
}

function toolText(text: string): AgentToolResult {
    return { content: [{ type: "text", text }] };
}

function resolveInputPath(cwd: string, path: string): string {
    if (path.trim() === "") {
        throw new Error("A non-empty path is required");
    }

    return resolve(cwd, path);
}

function displayPath(cwd: string, path: string): string {
    const rel = relative(cwd, path);

    return rel === "" ? "." : rel;
}

const READ_MAX_BYTES = 512 * 1024;

const readTool = defineTool({
    name: "read",
    label: "Read file",
    description: "Read a UTF-8 text file from the session workspace.",
    parameters: Type.Object({
        path: Type.String({ minLength: 1 }),
        offset: Type.Optional(Type.Integer({ minimum: 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5_000 })),
    }),
    execute: async (_toolCallId, params, context) => {
        const path = resolveInputPath(context.cwd, params.path);
        const content = await readFile(path);
        const clipped = content.byteLength > READ_MAX_BYTES;
        const text = content.subarray(0, READ_MAX_BYTES).toString("utf8");
        let output = text;

        if (params.offset !== undefined || params.limit !== undefined) {
            const lines = text.split("\n");
            const start = (params.offset ?? 1) - 1;
            const end = params.limit === undefined ? lines.length : start + params.limit;

            output = lines.slice(start, end).join("\n");
        }

        return toolText(clipped ? `${output}\n[file truncated]` : output);
    },
});

const writeTool = defineTool({
    name: "write",
    label: "Write file",
    description: "Create or replace a UTF-8 text file in the session workspace.",
    parameters: Type.Object({
        path: Type.String({ minLength: 1 }),
        content: Type.String(),
    }),
    execute: async (_toolCallId, params, context) => {
        const path = resolveInputPath(context.cwd, params.path);

        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, params.content, "utf8");

        return toolText(`Wrote ${displayPath(context.cwd, path)}`);
    },
});

const editTool = defineTool({
    name: "edit",
    label: "Edit file",
    description: "Replace the first exact match of oldText with newText in a UTF-8 text file.",
    parameters: Type.Object({
        path: Type.String({ minLength: 1 }),
        oldText: Type.String({ minLength: 1 }),
        newText: Type.String(),
    }),
    execute: async (_toolCallId, params, context) => {
        const path = resolveInputPath(context.cwd, params.path);
        const content = await readFile(path, "utf8");

        if (!content.includes(params.oldText)) {
            throw new Error("oldText was not found in the file");
        }

        await writeFile(path, content.replace(params.oldText, params.newText), "utf8");

        return toolText(`Edited ${displayPath(context.cwd, path)}`);
    },
});

const lsTool = defineTool({
    name: "ls",
    label: "List directory",
    description: "List entries in a workspace directory.",
    parameters: Type.Object({
        path: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params, context) => {
        const path = resolveInputPath(context.cwd, params.path ?? ".");
        const entries = await readdir(path, { withFileTypes: true });
        const lines = entries
            .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
            .sort();

        return toolText(lines.join("\n"));
    },
});

function parseWildcard(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");

    return new RegExp(`^${escaped}$`, "i");
}

async function collectFiles(root: string, limit: number): Promise<string[]> {
    const files: string[] = [];
    const queue = [root];

    while (queue.length > 0 && files.length < limit) {
        const current = queue.shift()!;
        const entries = await readdir(current, { withFileTypes: true });

        for (const entry of entries) {
            if (entry.name === "node_modules" || entry.name === ".git") {
                continue;
            }

            const full = resolve(current, entry.name);

            if (entry.isDirectory()) {
                queue.push(full);
            } else if (entry.isFile()) {
                files.push(full);

                if (files.length >= limit) {
                    break;
                }
            }
        }
    }

    return files;
}

const findTool = defineTool({
    name: "find",
    label: "Find files",
    description: "Find workspace files whose relative path matches a simple wildcard pattern.",
    parameters: Type.Object({
        pattern: Type.String({ minLength: 1 }),
        path: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params, context) => {
        const root = resolveInputPath(context.cwd, params.path ?? ".");
        const matcher = parseWildcard(params.pattern);
        const files = await collectFiles(root, 2_000);
        const matches = files
            .map((file) => relative(root, file))
            .filter((file) => matcher.test(file))
            .slice(0, 500);

        return toolText(matches.join("\n"));
    },
});

const grepTool = defineTool({
    name: "grep",
    label: "Search files",
    description: "Search workspace text files for a regular expression.",
    parameters: Type.Object({
        pattern: Type.String({ minLength: 1 }),
        path: Type.Optional(Type.String()),
    }),
    execute: async (_toolCallId, params, context) => {
        const root = resolveInputPath(context.cwd, params.path ?? ".");
        const expression = new RegExp(params.pattern, "i");
        const rootStat = await stat(root);
        const files = rootStat.isDirectory() ? await collectFiles(root, 500) : [root];
        const lines: string[] = [];

        for (const file of files) {
            const content = await readFile(file, "utf8").catch(() => null);

            if (content === null || content.includes("\u0000")) {
                continue;
            }

            const fileLines = content.split("\n");

            for (let index = 0; index < fileLines.length; index += 1) {
                const line = fileLines[index]!;

                if (expression.test(line)) {
                    lines.push(`${displayPath(context.cwd, file)}:${index + 1}:${line}`);

                    if (lines.length >= 200) {
                        return toolText(`${lines.join("\n")}\n[results truncated]`);
                    }
                }
            }
        }

        return toolText(lines.join("\n"));
    },
});

const bashTool = defineTool({
    name: "bash",
    label: "Run shell command",
    description: "Run a shell command in the session workspace and return its output.",
    parameters: Type.Object({
        command: Type.String({ minLength: 1 }),
        timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: 120_000 })),
    }),
    execute: async (_toolCallId, params, context) => {
        const timeoutMs = params.timeout ?? 30_000;

        return new Promise<AgentToolResult>((resolveResult) => {
            const child = spawn("/bin/bash", ["-lc", params.command], {
                cwd: context.cwd,
                env: process.env,
                stdio: ["ignore", "pipe", "pipe"],
            });
            const chunks: string[] = [];
            let total = 0;
            let settled = false;
            const append = (chunk: Buffer): void => {
                if (total >= 200_000) {
                    return;
                }

                const text = chunk.toString("utf8");
                const remaining = 200_000 - total;

                chunks.push(text.slice(0, remaining));
                total += Math.min(text.length, remaining);
            };
            const finish = (status: string): void => {
                if (settled) {
                    return;
                }

                settled = true;
                clearTimeout(timer);
                context.signal.removeEventListener("abort", abort);
                resolveResult(toolText(`${chunks.join("")}\n[${status}]`.trim()));
            };
            const abort = (): void => {
                child.kill("SIGTERM");
                finish("aborted");
            };
            const timer = setTimeout(() => {
                child.kill("SIGTERM");
                finish("timed out");
            }, timeoutMs);

            timer.unref();
            child.stdout.on("data", append);
            child.stderr.on("data", append);
            child.once("error", (error) => {
                chunks.push(error.message);
                finish("failed");
            });
            child.once("close", (code, signal) => {
                finish(signal === null ? `exit ${code ?? 0}` : `exit ${signal}`);
            });

            if (context.signal.aborted) {
                abort();
            } else {
                context.signal.addEventListener("abort", abort, { once: true });
            }
        });
    },
});

export function builtinTools(): ToolDefinition[] {
    return [
        readTool as ToolDefinition,
        writeTool as ToolDefinition,
        editTool as ToolDefinition,
        lsTool as ToolDefinition,
        findTool as ToolDefinition,
        grepTool as ToolDefinition,
        bashTool as ToolDefinition,
    ];
}
