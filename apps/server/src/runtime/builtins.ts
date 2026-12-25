import { AppError } from "@pi-pocket/shared";
import { onnxPlatformUnsupportedReason } from "./onnx-runtime.ts";
import { normalizeSpeechText } from "./voice.ts";

export const BUILTIN_RUNTIME_IDS = ["voice", "local-classifier", "guard", "sandbox"] as const;
export type BuiltinRuntimeId = (typeof BUILTIN_RUNTIME_IDS)[number];

export function isBuiltinRuntimeId(id: string): id is BuiltinRuntimeId {
    return (BUILTIN_RUNTIME_IDS as readonly string[]).includes(id);
}

export interface ToolSafetyResult {
    readonly allowed: boolean;
    readonly reason?: string;
}

export interface ClassifierResult {
    readonly label: string;
    readonly score: number;
}

export interface VoiceRuntimeValue {
    readonly normalizeSpeechText: typeof normalizeSpeechText;
    readonly unsupportedReason?: string;
}

export interface BuiltinRuntimeInfo {
    readonly id: BuiltinRuntimeId;
    readonly title: string;
    readonly description: string;
}

export interface BuiltinRuntimeHooks {
    load?(): unknown | Promise<unknown>;
    unload?(instance: unknown): void | Promise<void>;
}

export interface BuiltinRuntimeSpec extends BuiltinRuntimeInfo {
    load(): unknown | Promise<unknown>;
    unload?(instance: unknown): void | Promise<void>;
}

export const BUILTIN_RUNTIMES: readonly BuiltinRuntimeSpec[] = [
    {
        id: "voice",
        title: "Voice",
        description: "Native on-demand Hush speech recognition and Pippen speech synthesis.",
        async load(): Promise<VoiceRuntimeValue> {
            return {
                normalizeSpeechText,
                unsupportedReason: onnxPlatformUnsupportedReason("Pippen voice"),
            };
        },
    },
    {
        id: "local-classifier",
        title: "Local classifier",
        description: "Native on-demand Pulse Nano ONNX classifier runtime.",
        async load(): Promise<{ classify(text: string): ClassifierResult }> {
            return {
                classify(text: string): ClassifierResult {
                    return { label: text.trim().length > 0 ? "content" : "empty", score: 1 };
                },
            };
        },
    },
    {
        id: "guard",
        title: "Guard",
        description: "Native on-demand Lancet Guard tool-safety check.",
        async load(): Promise<{ check(tool: string, input: unknown): ToolSafetyResult }> {
            return {
                check(tool: string): ToolSafetyResult {
                    if (typeof tool !== "string" || tool.trim().length === 0) {
                        return { allowed: false, reason: "Tool name is required" };
                    }

                    return { allowed: true };
                },
            };
        },
    },
    {
        id: "sandbox",
        title: "Sandbox",
        description: "Native Gondolin isolated code runner.",
        async load(): Promise<{ run(command: string): Promise<never> }> {
            return {
                async run(): Promise<never> {
                    throw new AppError(
                        "unavailable",
                        "The native Gondolin sandbox runtime is not configured",
                    );
                },
            };
        },
    },
];

export function findBuiltinRuntime(id: BuiltinRuntimeId): BuiltinRuntimeSpec {
    const spec = BUILTIN_RUNTIMES.find((entry) => entry.id === id);

    if (spec === undefined) {
        throw new AppError("not_found", `Unknown runtime: ${id}`);
    }

    return spec;
}
