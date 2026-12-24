import { hc } from "hono/client";
import type { ApiRoutes } from "@pi-pocket/server";
import { AppError, ErrorPayloadSchema } from "@pi-pocket/shared";

export const api = hc<ApiRoutes>("/api", { headers: { "X-Pocket": "1" } });

/** Unwrap a Hono RPC response, throwing a typed `AppError` on non-2xx responses. */
export async function unwrap<T>(response: Response): Promise<T> {
    if (response.ok) {
        return (await response.json()) as T;
    }

    const raw: unknown = await response.json().catch(() => null);
    const parsed = ErrorPayloadSchema.safeParse(raw);

    if (parsed.success) {
        throw new AppError(parsed.data.error.code, parsed.data.error.message);
    }

    throw new AppError("internal", `Request failed with HTTP ${response.status}`);
}
