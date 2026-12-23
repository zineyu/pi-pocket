/**
 * Model-choice guard for PiP: ensures PiP only selects or names models that its person named.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
    type CheckpointInfo,
    CompactionEntry,
    type Conversation,
    type ConversationId,
    type Cursor,
    type Harness,
    defineDoc,
    ResetEntry,
} from "@earendil-works/pi-durable";
import { AuthorsDoc } from "../../docs.ts";
import {
    type EntryPresentations,
    presentationOptions,
} from "../../conversation/entry-presentation.ts";
import { projectEntry } from "../../conversation/projection.ts";
import type { HookView } from "../../execution/hooks.ts";
import type { RepoWatchRequest, RepoWatchView } from "../../execution/repo-watches.ts";
import type { User } from "../../kernel/config.ts";
import { indexed, modelsNamed, personNamed, sharePhrase, words } from "../../agent/names.ts";
import { findModel } from "../../models/models.ts";
import type { Providers } from "../../models/providers.ts";
import { NAMED_IN_ENTRIES, NAMED_IN_PAGE } from "./format.ts";

const context = BACKGROUND_CONTEXT;

const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/**
 * Which provider pays, as PiP was last told to ask its person (`pip.ts`): the models their words named, at more than one
 * provider, and the newest entry of PiP's conversation then (`at`). Their next message answers it when it is just one of
 * those providers' whole name or id, in the same context.
 */
export const PipAskedDoc = defineDoc<{
    asked?: { models: { provider: string; id: string }[]; at: number };
}>({
    kind: "pocket.pip-asked",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

export interface PipModelGuardDeps {
    readonly harness: Pick<Harness, "commit" | "snapshot">;
    readonly hooks: { list(user: User): Promise<readonly HookView[]> };
    readonly models: ModelRuntime;
    readonly providers: Pick<Providers, "problem">;
    readonly repoWatches: {
        add(person: User, request: RepoWatchRequest, callContext?: Context): Promise<RepoWatchView>;
        list(user: User): Promise<readonly RepoWatchView[]>;
        remove(user: User, id: string): Promise<RepoWatchView>;
    };
    readonly webs: { presentations(): EntryPresentations };
    conversation(id: ConversationId): Promise<Conversation>;
}

/**
 * What PiP's person said to it in their own words: their messages in its context now, newest first (since its last
 * new context, and those its last compaction kept), and the standing instructions of the watches and webhooks to it
 * that they set up.
 */
export async function personWords(
    app: PipModelGuardDeps,
    pipId: ConversationId,
    user: User,
): Promise<{
    words: string[];
    messages: { id: number; text: string }[];
    newest: number | undefined;
    since: number;
}> {
    const own = (await app.harness.snapshot(AuthorsDoc, pipId, context))?.entries ?? {};
    const conversation = await app.conversation(pipId);
    const messages: { id: number; text: string }[] = [];
    // A compaction keeps the newest messages before it as they were: down to its head, they are still in context.
    let keptFrom: number | undefined;
    let cursor: Cursor | undefined;
    let read = 0;
    let newest: number | undefined;
    let since = 0;

    scan: do {
        const page = await conversation.entries({}, NAMED_IN_PAGE, cursor, context);

        for (const entry of page.items) {
            newest ??= Number(entry.id);

            if (entry.kind === ResetEntry.kind) {
                since = Number(entry.id);

                break scan;
            }

            if (keptFrom !== undefined && entry.id < keptFrom) {
                since = keptFrom;

                break scan;
            }

            since = Number(entry.id);

            if (entry.kind === CompactionEntry.kind) {
                keptFrom ??= entry.head ?? Number(entry.id);

                continue;
            }

            const shown = projectEntry(
                entry,
                false,
                presentationOptions(app.webs.presentations(), own, Number(entry.id)),
            );

            if (shown?.kind === "user" && own[String(shown.id)] === user.id) {
                messages.push({ id: shown.id, text: shown.text });
            }
        }

        read += page.items.length;
        cursor = page.next;
    } while (cursor !== undefined && read < NAMED_IN_ENTRIES);

    const target = Number(pipId);
    const standing = [
        ...(await app.repoWatches.list(user)).filter(
            (watch) => watch.by === user.id && !watch.byPi && watch.target === target,
        ),
        ...(await app.hooks.list(user)).filter(
            (hook) => hook.by === user.id && hook.target === target,
        ),
    ];

    return {
        words: [
            ...messages.map((each) => each.text),
            ...standing.map((each) => each.instructions ?? ""),
        ],
        messages,
        newest,
        since,
    };
}

/**
 * Whether the person's newest message (`person`'s) answers the question PiP was last told to ask, which provider pays
 * (`PipAskedDoc`), with `model`'s.
 */
async function answeredModelQuestion(
    app: PipModelGuardDeps,
    pipId: ConversationId,
    model: { provider: string; id: string },
    person: { messages: readonly { id: number; text: string }[]; since: number },
    providerName: (provider: string) => string,
): Promise<boolean> {
    const asked = (await app.harness.snapshot(PipAskedDoc, pipId, context))?.asked;
    const [newest, before] = person.messages;

    if (
        typeof asked?.at !== "number" ||
        asked.at < person.since ||
        newest === undefined ||
        newest.id <= asked.at ||
        (before !== undefined && before.id > asked.at) ||
        !asked.models.some((each) => each.provider === model.provider && each.id === model.id)
    ) {
        return false;
    }

    const answer = words(newest.text).join(" ");
    const answering = [...new Set(asked.models.map((each) => each.provider))].filter(
        (provider) =>
            answer !== "" &&
            [provider, providerName(provider)].some((full) => words(full).join(" ") === answer),
    );

    return answering.length === 1 && answering[0] === model.provider;
}

/**
 * The signed-in model PiP may start a session on: one its person named, whose sign-in works now. Anything else is
 * refused, telling PiP to leave the model out or ask, never to pick another.
 */
export async function resolvePersonsModel(
    app: PipModelGuardDeps,
    pipId: ConversationId,
    user: User,
    spec: string,
): Promise<{ provider: string; modelId: string }> {
    const model = findModel(app.models, spec);

    if (model === undefined) {
        throw new Error(
            `${spec} is not a model signed in here. Leave model out (the session starts on the default model), or ask your person which model they mean; do not pick another.`,
        );
    }

    // Read once for the checks below: it can be long.
    const person = await personWords(app, pipId, user);
    const said = indexed(person.words);
    const available = app.models.getAvailableSnapshot();
    // Every model Pi knows: words that name one not signed in name no shorter one that is.
    const known = app.models.getModels();
    const providerName = (provider: string) => app.models.getProvider(provider)?.name ?? provider;
    const theirs = modelsNamed(said, [model], true, [...available, ...known]).includes(model);
    const named =
        personNamed(said, model, available, providerName, known) ||
        (theirs && (await answeredModelQuestion(app, pipId, model, person, providerName)));

    // Their words name it, but at more than one provider: which one pays is theirs to say. What PiP asks about is kept,
    // for their answer (`answeredModelQuestion`).
    if (!named && theirs) {
        const asked = [
            model,
            ...available.filter(
                (other) => other.provider !== model.provider && sharePhrase(said, model, other),
            ),
        ];

        await app.harness.commit(async (tx) => {
            (await tx.doc(PipAskedDoc, pipId)).asked = {
                models: asked.map((each) => ({ provider: each.provider, id: each.id })),
                at: person.newest ?? 0,
            };
        }, context);

        throw new Error(
            `Your person named ${model.name}, which more than one signed-in provider has: ${[...new Set(asked.map((each) => providerName(each.provider)))].join(", ")}. Ask them which one to use (their answer may be just its name); do not pick one.`,
        );
    }

    if (!named) {
        throw new Error(
            `Your person did not name ${model.provider}/${model.id}. Models are theirs to choose: leave model out (the session starts on the default model), or ask them which model to use.`,
        );
    }

    const problem = await app.providers.problem(
        { provider: model.provider, modelId: model.id },
        true,
    );

    if (problem !== undefined) {
        throw new Error(
            `${model.provider}/${model.id} cannot be used now: ${problem}. Tell your person; do not pick another model.`,
        );
    }

    return { provider: model.provider, modelId: model.id };
}

/**
 * Refuse text from PiP that names a model its person did not name: which model to use is theirs to say.
 */
export async function requireNoModelChoice(
    app: PipModelGuardDeps,
    pipId: ConversationId,
    user: User,
    text: string,
): Promise<void> {
    const available = app.models.getAvailableSnapshot();
    const known = app.models.getModels();
    const written = indexed(text);
    const named = modelsNamed(written, available, true, known, false);

    if (named.length === 0) {
        return;
    }

    const theirs = modelsNamed(
        indexed((await personWords(app, pipId, user)).words),
        available,
        true,
        known,
    );
    const chosen = named.filter(
        (model) =>
            !theirs.includes(model) && !theirs.some((other) => sharePhrase(written, model, other)),
    );

    if (chosen.length > 0) {
        throw new Error(
            `This names ${chosen.map((model) => `${model.provider}/${model.id}`).join(", ")}, which your person did not name. Which model to use is theirs to say: take it out (a session uses its default model, and its subagents and linked sessions the owner's allowed ones), or ask them first.`,
        );
    }
}
