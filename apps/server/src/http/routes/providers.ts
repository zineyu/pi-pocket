import { Hono } from "hono";
import {
    AppError,
    AuthFlowActionBodySchema,
    CreateCustomProviderSchema,
    RefreshUsageSchema,
    StartLoginSchema,
    UpdateCustomProviderSchema,
} from "@pi-pocket/shared";
import { requiredParam, validateJson, type ApiDeps } from "./shared.ts";

export function createProvidersRoutes(deps: ApiDeps) {
    return new Hono()
        .get("/providers", async (c) => c.json(await deps.providers.list()))
        .post("/providers/:id/login", validateJson(StartLoginSchema), async (c) => {
            const providerId = requiredParam(c.req.param("id"), "Provider id");

            return c.json(await deps.providers.startLogin(providerId, c.req.valid("json").type));
        })
        .post("/auth/flows/:flowId/:action", validateJson(AuthFlowActionBodySchema), (c) => {
            const flowId = requiredParam(c.req.param("flowId"), "Flow id");
            const action = requiredParam(c.req.param("action"), "Flow action");
            const body = c.req.valid("json");

            if (action === "poll") {
                return c.json(deps.providers.pollLogin(flowId));
            }

            if (action === "cancel") {
                return c.json(deps.providers.cancelLogin(flowId));
            }

            if (action === "respond") {
                return c.json(deps.providers.respondLogin(flowId, body));
            }

            throw new AppError("not_found", `Unknown auth flow action: ${action}`);
        })
        .post("/providers/:id/logout", async (c) => {
            const providerId = requiredParam(c.req.param("id"), "Provider id");

            await deps.providers.logout(providerId);

            return c.json({ ok: true });
        })
        .get("/custom-providers", (c) => c.json(deps.providers.listCustom()))
        .post("/custom-providers", validateJson(CreateCustomProviderSchema), async (c) => {
            return c.json(await deps.providers.createCustom(c.req.valid("json")), 201);
        })
        .put("/custom-providers/:id", validateJson(UpdateCustomProviderSchema), async (c) => {
            const id = requiredParam(c.req.param("id"), "Provider id");

            return c.json(await deps.providers.updateCustom(id, c.req.valid("json")));
        })
        .delete("/custom-providers/:id", async (c) => {
            const id = requiredParam(c.req.param("id"), "Provider id");

            await deps.providers.deleteCustom(id);

            return c.json({ ok: true });
        })
        .get("/usage", async (c) => c.json(await deps.providers.usage()))
        .post("/usage/refresh", validateJson(RefreshUsageSchema), async (c) => {
            void c.req.valid("json");

            return c.json(await deps.providers.refreshUsage());
        });
}
