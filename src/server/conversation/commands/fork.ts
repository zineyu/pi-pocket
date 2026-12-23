/**
 * Forks and resends (`Commands` hands these on): a new session from a session's history through one of Pi's replies,
 * or one of its messages sent again, edited or to another model, in a fork that ends just before it (`pocket.resend`).
 * A fork passes on only the uploads its history placed and the server still holds as they were.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
    AgentChange,
    AgentState,
    Conversation,
    ConversationCreateOptions,
    ConversationId,
    Cursor,
    EntryId,
    Harness,
    Tx,
} from "@earendil-works/pi-durable";
import type { User } from "../../kernel/config.ts";
import {
    AuthorsDoc,
    DeletedDoc,
    IssuedUploadsDoc,
    PlanDoc,
    type SessionMeta,
    SessionsDoc,
} from "../../docs.ts";
import { CompactionAnchorsDoc } from "../compaction-evidence.ts";
import { RecallIndexDoc } from "../transcript-recall-core.ts";
import type { HiddenValues } from "../hidden.ts";
import type { Spend } from "../../billing/spend.ts";
import type { Transcripts } from "../transcripts.ts";
import type { UploadContent } from "../../uploads/upload-content.ts";

export interface ForksDeps {
    readonly dataDir: string;
    readonly harness: Pick<Harness, "commit" | "createConversation" | "snapshot" | "submission">;
    readonly hidden: Pick<HiddenValues, "replace">;
    readonly memory: {
        forked(tx: Tx, from: ConversationId, to: ConversationId, title: string): Promise<void>;
    };
    readonly models: Pick<ModelRuntime, "getModel">;
    readonly spend: Pick<Spend, "check">;
    readonly transcriptRecall: { enabled(): boolean };
    readonly transcripts: Pick<Transcripts, "visibleEntry">;
    readonly workspace: {
        uploadGrant(
            id: ConversationId,
        ): (ref: string, issued?: UploadContent) => Promise<UploadContent | undefined>;
    };
    agentState(id: ConversationId): Promise<AgentState | undefined>;
    conversation(id: ConversationId): Promise<Conversation>;
    requireActiveSession(id: ConversationId): void;
    sessionMeta(id: ConversationId): SessionMeta | undefined;
    workspaceScheme(cwd: string): string | undefined;
}
import {
    ATTACHMENTS_HEADING,
    FROM_PREFIX,
    splitAttachments,
    UPLOAD_INPUT,
} from "../entry-format.ts";
import { AppError, optionalText } from "../../kernel/errors.ts";
import { type Resend, resendDraft, type resendTask, userContent } from "../resend.ts";
import { sameContent, uploadContent } from "../../uploads/upload-content.ts";
import { uploadRefs } from "../../uploads/upload-references.ts";
import type { MessagePrep } from "./message-prep.ts";
import type { RunQueue } from "./queue.ts";
import { MAX_TITLE, type Place, type SessionCommands } from "./sessions.ts";

const context = BACKGROUND_CONTEXT;

type ResendTask = ReturnType<typeof resendTask>;

/** An entry id from a request, or a 400. */
function entryIdOf(value: unknown): number {
    const id = Number(value);

    if (!Number.isInteger(id) || id < 0) {
        throw new AppError("invalid", "entryId must be a message id");
    }

    return id;
}

/** A request's model, when it names one, must name a provider and a model id. */
export function checkModel(asked: { provider?: unknown; modelId?: unknown } | undefined): void {
    if (
        asked !== undefined &&
        (typeof asked !== "object" ||
            asked === null ||
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string")
    ) {
        throw new AppError("invalid", "model must name a provider and a model id");
    }
}

export class Forks {
    readonly #app: ForksDeps;
    readonly #sessions: SessionCommands;
    readonly #prep: MessagePrep;
    readonly #queue: RunQueue;
    readonly #resendTask: ResendTask;

    constructor(
        app: ForksDeps,
        sessions: SessionCommands,
        prep: MessagePrep,
        queue: RunQueue,
        resendTask: ResendTask,
    ) {
        this.#app = app;
        this.#sessions = sessions;
        this.#prep = prep;
        this.#queue = queue;
        this.#resendTask = resendTask;
    }

    async fork(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        this.#requireForkable(id, user);

        if (request.entryId === undefined) {
            return {
                id: await this.#branch(id, user, {
                    at: await this.#latestReply(id),
                    label: "fork",
                    worktree: request.worktree === true,
                }),
            };
        }

        const entryId = entryIdOf(request.entryId);
        const entry = await this.#app.transcripts.visibleEntry(id, entryId);

        if (entry === undefined) {
            throw new AppError("not_found", "No such message");
        }

        // A fork goes on from one of Pi's replies. One that called tools would leave the fork waiting for their results.
        const reply = entry.model?.[0];

        if (
            entry.kind !== "pi.assistant" ||
            (reply?.role === "assistant" && reply.stopReason === "toolUse")
        ) {
            throw new AppError("invalid", "Fork from one of Pi's finished replies.");
        }

        return {
            id: await this.#branch(id, user, {
                at: entryId,
                label: "fork",
                worktree: request.worktree === true,
            }),
        };
    }

    /**
     * Send one of this session's messages again in a fork that ends just before it: edited (`text`), or as it was, maybe
     * to another model (`model`). The original stays as it is.
     */
    async resend(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; text?: unknown; model?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        const app = this.#app;

        this.#requireForkable(id, user);
        const entryId = entryIdOf(request.entryId);
        const edited = optionalText(request.text, "text")?.trim();
        const asked = request.model as { provider?: unknown; modelId?: unknown } | undefined;

        checkModel(asked);

        const entry = await app.transcripts.visibleEntry(id, entryId);

        if (entry?.kind !== "pi.user" && entry?.kind !== UPLOAD_INPUT) {
            throw new AppError("not_found", "No such message to Pi");
        }

        app.spend.check(user, id);
        const source = await app.agentState(id);
        const ref =
            asked === undefined
                ? source?.model
                : { provider: asked.provider as string, modelId: asked.modelId as string };
        const model =
            ref === undefined ? undefined : app.models.getModel(ref.provider, ref.modelId);

        if (ref === undefined || model === undefined) {
            throw new AppError(
                "invalid",
                ref === undefined
                    ? "Pick a model first."
                    : `Unknown model ${ref.provider}/${ref.modelId}`,
            );
        }

        const original = userContent(entry.model?.[0]);
        // Who sent it comes first, then the heading, whole or (from before 0.14.0) without its blank line.
        const [written, files] = splitAttachments(original.text.replace(FROM_PREFIX, ""));
        // An edit that changes nothing is the same as sending the message again.
        const edit =
            edited !== undefined && edited !== written.trim()
                ? app.hidden.replace(edited, id)
                : undefined;

        if (edit === "" && files === undefined) {
            throw new AppError("invalid", "Nothing to send");
        }

        // Sent again, edited or not, the message is from whoever sent it again, with the original's files attached: what
        // Pi does next is on them.
        const body = edit ?? written.trim();
        const text = files === undefined ? body : `${body}${ATTACHMENTS_HEADING}${files}`;
        const images = model.input.includes("image") ? original.images : [];
        const allows = await this.#approvedUploads(id);
        const contentByRef: Record<string, UploadContent> = {};

        for (const ref of new Set(uploadRefs(entry))) {
            const content = await allows(ref);

            if (content) {
                contentByRef[ref] = content;
            }
        }

        const refs = Object.keys(contentByRef);
        const resend: Resend = {
            text,
            ...(refs.length === 0 ? {} : { uploads: refs, uploadsApproved: true, contentByRef }),
            by: user.id,
            ...(images.length === 0 ? {} : { images: { entry: entryId as unknown as EntryId } }),
        };

        const previous = (
            await (
                await app.conversation(id)
            ).entries({ maxEntryId: (entryId - 1) as unknown as EntryId }, 1, undefined, context)
        ).items[0];
        const agent: AgentChange = {
            model: ref,
            thinkingLevel: clampThinkingLevel(
                model,
                (source?.thinkingLevel ?? "off") as ModelThinkingLevel,
            ),
        };
        const label = edit !== undefined ? "edit" : asked !== undefined ? model.name : "retry";
        const forked = await this.#branch(id, user, {
            at: previous?.id as unknown as number | undefined,
            label,
            agent,
            worktree: request.worktree === true,
            resend,
        });
        const conversation = await app.conversation(forked);
        const grants = await this.resendGrants(forked, resend);
        const submissionId = await app.harness.commit(async (tx) => {
            const fork = (await tx.doc(SessionsDoc)).items[String(forked)];

            this.#queue.requireRequester(forked, user.id);
            const placed = await conversation.admit(tx, resendDraft(resend, images, grants, fork));

            this.#queue.requireRequester(forked, user.id);

            return placed;
        }, context);
        const submission = (await app.harness.submission(submissionId, context))!;

        this.#prep.reportUnanswered(forked, submission.wait(context));

        return { id: forked };
    }

    /** A reply that called tools is not finished: a fork from it would wait for their results. */
    async #latestReply(id: ConversationId): Promise<number | undefined> {
        const conversation = await this.#app.conversation(id);
        let cursor: Cursor | undefined;

        do {
            const page = await conversation.entries({}, 64, cursor, context);

            for (const entry of page.items) {
                const reply = entry.model?.[0];

                if (
                    entry.kind === "pi.assistant" &&
                    !(reply?.role === "assistant" && reply.stopReason === "toolUse")
                ) {
                    return Number(entry.id);
                }
            }

            cursor = page.next;
        } while (cursor !== undefined);

        return undefined;
    }

    /** Forks are new sessions: who may start one may fork, from a session they can see. */
    #requireForkable(id: ConversationId, user: User): void {
        const app = this.#app;

        app.requireActiveSession(id);

        if (app.sessionMeta(id) === undefined) {
            throw new AppError("invalid", "Only sessions can be forked");
        }

        // The fork works in this session's folder: a remote one is the owner's to start sessions in.

        // A fork would carry PiP's tools and none of PiP: they act as PiP's person, which a fork is not.
        if (app.sessionMeta(id)?.pip !== undefined) {
            throw new AppError(
                "invalid",
                "PiP's conversation cannot be forked. Start fresh instead.",
            );
        }
    }

    /**
     * Start a session from this one's history through entry `at`, or from none of it, named after this one with
     * `label`; in a git worktree of its own when asked.
     */
    async #branch(
        id: ConversationId,
        user: User,
        branch: {
            at: number | undefined;
            label: string;
            agent?: AgentChange;
            worktree: boolean;
            resend?: Resend;
        },
    ): Promise<ConversationId> {
        const app = this.#app;
        const meta = app.sessionMeta(id)!;
        const source = await app.agentState(id);
        const sourceTitle = meta.title ?? "New session";
        const title = `${sourceTitle} · ${branch.label}`.slice(0, MAX_TITLE);

        const sourceCwd = source?.cwd ?? meta.cwd;

        if (branch.worktree && app.workspaceScheme(sourceCwd) !== undefined) {
            throw new AppError("invalid", "Remote workspaces do not support worktrees.");
        }

        return this.#sessions.inPlace(sourceCwd, branch.worktree, title, (place) =>
            this.#fork(id, user, { ...branch, title, sourceTitle, place }),
        );
    }

    async #approvedUploads(id: ConversationId) {
        const app = this.#app;
        const allows = app.workspace.uploadGrant(id);
        const own = String(id) + "/";
        const issued = (await app.harness.snapshot(IssuedUploadsDoc, id, context))?.files ?? {};

        return (ref: string) =>
            allows(
                ref,
                ref.startsWith(own) && Object.hasOwn(issued, ref.slice(own.length))
                    ? issued[ref.slice(own.length)]
                    : undefined,
            );
    }

    async resendGrants(id: ConversationId, resend: Resend): Promise<Set<string>> {
        const refs = new Set<string>();

        if (
            resend.uploadsApproved === true &&
            resend.contentByRef &&
            Array.isArray(resend.uploads)
        ) {
            const allows = this.#app.workspace.uploadGrant(id);

            for (const ref of new Set(resend.uploads)) {
                if (
                    typeof ref === "string" &&
                    sameContent(await allows(ref), uploadContent(resend.contentByRef[ref]))
                ) {
                    refs.add(ref);
                }
            }
        }

        return refs;
    }

    /** Only placed inputs in the durable branch through `at` can pass their uploads on. */
    async #forkUploads(
        id: ConversationId,
        at: number | undefined,
        resend?: Resend,
    ): Promise<Record<string, UploadContent>> {
        const app = this.#app;
        const inherited = app.sessionMeta(id)?.inheritedUploads;
        const refs = new Set<string>();

        if (
            at !== undefined &&
            (inherited?.length || existsSync(join(app.dataDir, "uploads", String(id))))
        ) {
            const source = await app.conversation(id);
            let cursor: Cursor | undefined;

            do {
                const page = await source.entries(
                    { maxEntryId: at as unknown as EntryId },
                    32,
                    cursor,
                    context,
                );

                for (const entry of page.items) {
                    for (const ref of uploadRefs(entry)) {
                        refs.add(ref);
                    }
                }

                cursor = page.next;
            } while (cursor !== undefined);
        }

        const content: Record<string, UploadContent> = {};

        if (refs.size === 0 && !resend?.uploads?.length) {
            return content;
        }

        const allowed = await this.#approvedUploads(id);

        for (const ref of new Set([...refs, ...(resend?.uploads ?? [])])) {
            const verified = await allowed(ref);

            if (verified && (refs.has(ref) || sameContent(verified, resend?.contentByRef?.[ref]))) {
                content[ref] = verified;
            }
        }

        return content;
    }

    /**
     * Make the fork in `place`. It starts its own chat, with the pins of messages it inherited; both sessions get an
     * activity line about it. With `resend`, the fork comes with the task that sends that message.
     */
    async #fork(
        id: ConversationId,
        user: User,
        fork: {
            at: number | undefined;
            title: string;
            sourceTitle: string;
            agent?: AgentChange;
            place: Place;
            resend?: Resend;
        },
    ): Promise<ConversationId> {
        const app = this.#app;
        const source = await app.agentState(id);
        const { at, title, place } = fork;
        const inheritedUploadContent = await this.#forkUploads(id, at, fork.resend);
        // The fork works in the folder `inPlace` checked, not the one its source had at the fork point: that one may be
        // a worktree removed since, or a folder the source left.
        const agent: AgentChange = { ...fork.agent, cwd: place.cwd };
        const now = Date.now();
        // A new session rather than a fork gets plan mode and the notes by hand.
        const plan =
            at === undefined ? await app.harness.snapshot(PlanDoc, id, context) : undefined;
        const recallEnabledAtFork = at !== undefined && app.transcriptRecall.enabled();
        const hasSourceCompactionAnchors =
            recallEnabledAtFork &&
            (await app.harness.snapshot(CompactionAnchorsDoc, id, context)) !== undefined;

        const init: ConversationCreateOptions["init"] = async (tx, forked) => {
            // Removed while the fork was made: its uploads may be on their way out (`session-cleanup.ts`).
            if ((await tx.doc(DeletedDoc)).items[String(id)] !== undefined) {
                throw new AppError("conflict", "That session was removed.");
            }

            this.#requireForkable(id, this.#queue.requireRequester(id, user.id));
            const sessions = await tx.doc(SessionsDoc);

            sessions.items[String(forked)] = {
                cwd: place.cwd,
                title,
                createdAt: now,
                updatedAt: now,
                createdBy: user.id,
                forkedFrom: { id: Number(id), ...(at === undefined ? {} : { entryId: at }) },
                inheritedUploads: Object.keys(inheritedUploadContent),
                inheritedUploadContent,
                ...(place.worktree === undefined ? {} : { worktree: place.worktree }),
            };
            await app.memory.forked(tx, id, forked, title);

            if (fork.resend !== undefined) {
                await tx.createTask(this.#resendTask, fork.resend, {
                    ownership: { kind: "conversation" },
                    background: true,
                    conversationId: forked,
                });
            }

            if (at === undefined) {
                if (plan !== undefined) {
                    Object.assign(await tx.doc(PlanDoc, forked), structuredClone(plan));
                }

                return;
            }

            // Authors of the parent's later messages did not take part here.
            const authors = await tx.doc(AuthorsDoc, forked);

            for (const entryId of Object.keys(authors.entries)) {
                if (Number(entryId) > at) {
                    delete authors.entries[entryId];
                }
            }

            if (app.transcriptRecall.enabled()) {
                // Compaction provenance anchors past the fork point belong only to the parent's later history.
                if (hasSourceCompactionAnchors) {
                    const compactionAnchors = await tx.doc(CompactionAnchorsDoc, forked);

                    if (app.transcriptRecall.enabled()) {
                        compactionAnchors.epochs = compactionAnchors.epochs
                            .filter((epoch) => epoch.tail <= at && epoch.firstKept <= at)
                            .map((epoch) => {
                                const points = epoch.points
                                    .map((point) => {
                                        const sources = point.sources.filter(
                                            (sourceId) => sourceId <= at,
                                        );

                                        if (sources.length === 0) {
                                            return undefined;
                                        }

                                        const clipped = point.clipped?.filter(
                                            (sourceId) => sourceId <= at,
                                        );

                                        return {
                                            section: point.section,
                                            index: point.index,
                                            sources,
                                            ...(clipped !== undefined && clipped.length > 0
                                                ? { clipped }
                                                : {}),
                                        };
                                    })
                                    .filter((point) => point !== undefined);

                                return { ...epoch, points };
                            });
                    }
                } else {
                    await tx.retireDoc(CompactionAnchorsDoc, forked);
                }

                // Re-check after awaiting storage I/O so an opt-out mid-fork never leaves live recall docs.
                if (!app.transcriptRecall.enabled()) {
                    await tx.retireDoc(CompactionAnchorsDoc, forked);
                }
            } else {
                // While Total Recall is off, never create recall docs on forks and retire any
                // fork-copied docs inherited from an earlier opt-in so stale metadata is never resurrected.
                await tx.retireDoc(CompactionAnchorsDoc, forked);
            }

            // A fork's recall index starts from its parent's, cut at the fork point, when recall first needs it.
            await tx.retireDoc(RecallIndexDoc, forked);
        };

        const ownership = { kind: "ownerless" } as const;

        if (
            at !== undefined &&
            (await app.harness.snapshot(DeletedDoc, context))?.items[String(id)] !== undefined
        ) {
            throw new AppError("conflict", "That session was removed.");
        }

        const forked =
            at === undefined
                ? // Before the first message there is nothing to fork: a new session that runs like this one.
                  await app.harness.createConversation(
                      {
                          ownership,
                          agent: {
                              ...(source?.model === undefined ? {} : { model: source.model }),
                              ...(source?.thinkingLevel === undefined
                                  ? {}
                                  : { thinkingLevel: source.thinkingLevel }),
                              ...(source?.instructions === undefined
                                  ? {}
                                  : { instructions: source.instructions }),
                              cwd: place.cwd,
                              ...agent,
                          },
                          init,
                      },
                      context,
                  )
                : await (
                      await app.conversation(id)
                  )
                      .fork(at as unknown as EntryId, { ownership, agent, init }, context)
                      .catch(async (error: unknown) => {
                          if (
                              !(error instanceof AppError) &&
                              (await app.harness.snapshot(DeletedDoc, context))?.items[
                                  String(id)
                              ] !== undefined
                          ) {
                              throw new AppError("conflict", "That session was removed.");
                          }

                          throw error;
                      });

        return forked.id;
    }
}
