/**
 * Request ids of messages to Pi say whose each message is, and they are stored durably with Pi Durable's record of
 * the message. `u:<user id>:<key>` is a person's own message. `p:<user id>:<key>` is a message Pi Pocket sends for a
 * person, such as a scheduled message Pi set up or a subagent's task. A request id is unique in its conversation, so
 * a message retried with the same one is not sent twice.
 */
import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { DocumentWatch, LiveState } from "@earendil-works/pi-durable";

/** The key a browser gave a request it may retry, made safe for an id; a new one when it gave none. */
export const clientKey = (key: string) =>
    key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || randomUUID();

/** A person's own message. */
export const ownRequest = (userId: string, key: string) => `u:${userId}:${key}`;

/** A message Pi Pocket sends for a person: they did not write it, but Pi works for them on it. */
export const requestFor = (userId: string, key: string) => `p:${userId}:${key}`;

/** Whose a message is, from its request id, and whether they wrote it. Undefined for messages that are nobody's. */
export function requestPerson(
    requestId: string | undefined,
): { userId: string; wrote: boolean } | undefined {
    const match = /^([up]):([^:]+):/.exec(requestId ?? "");

    return match === null ? undefined : { userId: match[2]!, wrote: match[1] === "u" };
}

/**
 * Wait for a submitted message, withdrawing it if the target conversation becomes idle while it is
 * still queued (e.g. after a failed run leaves its inbox untouched).
 */
export async function waitOrWithdrawWhenIdle<TSettled>(
    watch: DocumentWatch<LiveState> | undefined,
    submission: {
        wait(context: Context): Promise<TSettled>;
        abort(context: Context): Promise<string>;
    },
    context: Context,
): Promise<{
    settled: TSettled;
    withdrawn: boolean;
}> {
    let withdrawn = false;
    let withdrawing: Promise<unknown> = Promise.resolve();
    let settled: TSettled;

    try {
        if (watch !== undefined) {
            const strand = async (live: LiveState | null) => {
                if (live !== null && live.run === undefined) {
                    const abort = submission.abort(context);

                    withdrawing = abort;

                    if ((await abort) === "aborted") {
                        withdrawn = true;
                    }
                }
            };

            await strand(watch.value);
            watch.start(async (call) => {
                if (call.kind === "value") {
                    await strand(call.value);
                }
            });
        }

        settled = await submission.wait(context);
    } finally {
        await watch?.stop();
        await withdrawing.catch(() => {});
    }

    return { settled, withdrawn };
}
