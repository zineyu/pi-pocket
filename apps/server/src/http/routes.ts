import { Hono } from "hono";
import { createAutomationRoutes } from "./routes/automation.ts";
import { createFeaturesRoutes } from "./routes/features.ts";
import { createOutputsRoutes } from "./routes/outputs.ts";
import { createProvidersRoutes } from "./routes/providers.ts";
import { createSessionsRoutes } from "./routes/sessions.ts";
import type { ApiDeps } from "./routes/shared.ts";
import { createWorkspaceRoutes } from "./routes/workspace.ts";

export type { ApiDeps };

export function createApiRoutes(deps: ApiDeps) {
    return new Hono()
        .route("/", createSessionsRoutes(deps))
        .route("/", createWorkspaceRoutes(deps))
        .route("/", createProvidersRoutes(deps))
        .route("/", createAutomationRoutes(deps))
        .route("/", createOutputsRoutes(deps))
        .route("/", createFeaturesRoutes(deps));
}

export type ApiRoutes = ReturnType<typeof createApiRoutes>;
