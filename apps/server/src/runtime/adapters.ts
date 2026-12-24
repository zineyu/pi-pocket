import { AppError } from "@pi-pocket/shared";
import { onnxPlatformUnsupportedReason } from "./onnx-runtime.ts";
import type { RuntimeAdapter } from "./manager.ts";
import { normalizeSpeechText } from "./voice.ts";

export interface ToolSafetyResult {
    readonly allowed: boolean;
    readonly reason?: string;
}

export interface ClassifierResult {
    readonly label: string;
    readonly score: number;
}

export interface VoiceAdapterValue {
    readonly normalizeSpeechText: typeof normalizeSpeechText;
    readonly unsupportedReason?: string;
}

export function createVoiceAdapter(): RuntimeAdapter {
    return {
        id: "voice",
        title: "Voice",
        description:
            "Optional on-demand Hush speech recognition and Pippen speech synthesis runtimes.",
        optional: true,
        async load(): Promise<VoiceAdapterValue> {
            return {
                normalizeSpeechText,
                unsupportedReason: onnxPlatformUnsupportedReason("Pippen voice"),
            };
        },
    };
}

export function createLocalClassifierAdapter(): RuntimeAdapter {
    return {
        id: "local-classifier",
        title: "Local classifier",
        description: "Optional on-demand Pulse Nano ONNX classifier runtime.",
        optional: true,
        async load(): Promise<{ classify(text: string): ClassifierResult }> {
            return {
                classify(text: string): ClassifierResult {
                    return { label: text.trim().length > 0 ? "content" : "empty", score: 1 };
                },
            };
        },
    };
}

export function createGuardAdapter(): RuntimeAdapter {
    return {
        id: "guard",
        title: "Guard",
        description: "Optional on-demand Lancet Guard tool-safety check hook.",
        optional: true,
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
    };
}

export function createSandboxAdapter(): RuntimeAdapter {
    return {
        id: "sandbox",
        title: "Sandbox",
        description: "Optional Gondolin isolated code runner.",
        optional: true,
        async load(): Promise<{ run(command: string): Promise<never> }> {
            return {
                async run(): Promise<never> {
                    throw new AppError(
                        "unavailable",
                        "The optional Gondolin sandbox runtime is not configured",
                    );
                },
            };
        },
    };
}

export function createDefaultRuntimeAdapters(): RuntimeAdapter[] {
    return [
        createVoiceAdapter(),
        createLocalClassifierAdapter(),
        createGuardAdapter(),
        createSandboxAdapter(),
    ];
}
