/** `/api/push`: phone notifications. */
import { map, obj, opt, unknown } from "@earendil-works/pi-schema";
import { pushDevice, setPushCookie } from "./auth.ts";
import { describe, HttpError } from "../kernel/errors.ts";
import { DEFAULT_PREFS, type PushStore } from "../infra/push.ts";
import type { ApiRequest } from "./io.ts";
import { ApiRouter } from "./router.ts";

const SubscribeBody = obj({
    subscription: opt(
        obj({
            endpoint: opt(unknown()),
            keys: opt(obj({ p256dh: opt(unknown()), auth: opt(unknown()) })),
        }),
    ),
});
const UnsubscribeBody = obj({ endpoint: opt(unknown()) });
const PrefsBody = map(unknown());

type PushContext = ApiRequest & { store: PushStore; device: string | undefined };

const pushRouter = new ApiRouter<PushContext>()
    .get("/", ({ store, user, device }) => {
        const devices = store.subscriptions(user.id);
        const current = devices.find((sub) => sub.device === device);

        return {
            publicKey: store.publicKey,
            prefs: store.prefs(user.id),
            devices: devices.length,
            endpoint: current?.endpoint ?? null,
        };
    })
    .get("/device", ({ store, user, device }) => {
        const current = store.subscriptions(user.id).find((sub) => sub.device === device);

        return { device: current?.device ?? null };
    })
    .post(
        "/subscribe",
        { body: SubscribeBody },
        ({ app, body, request, response, user, store, device }) => {
            const credential = app.config.pushCredential(user.id);
            const revision = store.revision;
            const sub = body.subscription;

            if (
                !credential ||
                credential !== app.config.pushCredential(user.id) ||
                revision !== store.revision
            ) {
                throw new HttpError(409, "The notification sign-in changed. Try again.");
            }

            try {
                const binding = store.subscribe(
                    user.id,
                    {
                        endpoint: String(sub?.endpoint ?? ""),
                        keys: {
                            p256dh: String(sub?.keys?.p256dh ?? ""),
                            auth: String(sub?.keys?.auth ?? ""),
                        },
                    },
                    String(request.headers["user-agent"] ?? "").slice(0, 200),
                    device,
                );

                setPushCookie(request, response, binding);
            } catch (error) {
                throw new HttpError(400, describe(error));
            }

            return { ok: true, devices: store.subscriptions(user.id).length };
        },
    )
    .post("/unsubscribe", { body: UnsubscribeBody }, ({ body, user, store }) => {
        store.unsubscribe(String(body.endpoint ?? ""), user.id);

        return { ok: true, devices: store.subscriptions(user.id).length };
    })
    .post("/prefs", { body: PrefsBody }, ({ body, user, store }) => {
        const patch: Record<string, boolean> = {};

        // Every kind there is: a new one (limit) must not need a second list here.
        for (const key of Object.keys(DEFAULT_PREFS)) {
            if (typeof body[key] === "boolean") {
                patch[key] = body[key] as boolean;
            }
        }

        return { prefs: store.setPrefs(user.id, patch) };
    })
    .post("/test", async ({ app, user, store }) => {
        const test = {
            title: "Pi Pocket",
            body: `Notifications work on this device, ${user.name}.`,
            url: "/",
            tag: "test",
        };
        const sent =
            (await store.notify(user.id, test)) +
            app.notifyEmbedders(user.id, { ...test, urgency: "normal" });

        if (sent === 0) {
            throw new HttpError(
                409,
                "No device took the test notification. Turn notifications on again on this device.",
            );
        }

        return { sent };
    });

/** Phone notifications: this device's subscription, what to notify about, and a test. */
export async function pushRoutes(api: ApiRequest, action: string | undefined): Promise<void> {
    const store = api.app.pushStore;

    if (store === undefined) {
        throw new HttpError(503, "Push notifications are not available on this server.");
    }

    const path = action === undefined ? "/" : `/${action}`;

    await pushRouter.dispatch(
        { ...api, store, device: pushDevice(api.request) },
        api.request.method ?? "GET",
        path,
        "Unknown push route",
    );
}
