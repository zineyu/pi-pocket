// Pocket's documents keep a short stored history: a cold read must not replay every change ever made.
import { type App, cleanUp, context, openApp, root, scriptedModel } from "../support/helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, test } from "vitest";
import {
    ArtifactAssetDoc,
    ArtifactBodyDoc,
    ArtifactsDoc,
    AuthorsDoc,
    BackgroundDoc,
    DecisionsDoc,
    DeletedDoc,
    FolderFavoritesDoc,
    FollowsDoc,
    GoalDoc,
    HeldDoc,
    HooksDoc,
    InterruptsDoc,
    IssuedUploadsDoc,
    LinkedSessionPeersDoc,
    MemoryDoc,
    PlanDoc,
    RepoWatchesDoc,
    RunFailureDoc,
    ScheduleDoc,
    SessionsDoc,
    SubagentsDoc,
    WatchDoc,
} from "../../src/server/docs.ts";
import { ArtifactSweepDoc } from "../../src/server/artifacts/artifacts.ts";
import { ArtifactStateDoc } from "../../src/server/artifacts/state.ts";
import { PipCompactionDoc } from "../../src/server/assistant/pip/compact.ts";
import { PipAskedDoc } from "../../src/server/assistant/pip/model-guard.ts";
import { BrowserDoc } from "../../src/server/browser/doc.ts";
import { CompactionAnchorsDoc } from "../../src/server/conversation/compaction-evidence.ts";
import { RecallIndexDoc } from "../../src/server/conversation/transcript-recall-core.ts";
import { BackgroundCallDoc } from "../../src/server/execution/background/index.ts";
import { ShellRequestsDoc } from "../../src/server/execution/shell.ts";
import { CommandRequestsDoc } from "../../src/server/extension-host/commands.ts";
import { CodemodeStoreDoc } from "../../src/server/extensions/codemode.ts";
import { LinkedSessionCallsDoc } from "../../src/server/orchestration/linked-session-doc.ts";
import { SurfacesDoc } from "../../src/server/surfaces/doc.ts";

let app: App;

beforeAll(async () => {
    app = await openApp(scriptedModel());
});

afterAll(async () => {
    await app.close();
    cleanUp();
});

test("a document changed many times is stored as a recent base and a few deltas", async () => {
    for (let index = 0; index < 150; index++) {
        await app.harness.commit(async (tx) => {
            (await tx.doc(FolderFavoritesDoc)).users.someone = [`/folder/${index}`];
        }, context);
    }

    const db = new DatabaseSync(join(root, "data", "pocket.sqlite"), { readOnly: true });
    const { revisions } = db
        .prepare(
            `SELECT count(*) AS revisions FROM document_revisions WHERE document_id =
                (SELECT id FROM documents WHERE kind = ? AND retired_at IS NULL)`,
        )
        .get(JSON.stringify(FolderFavoritesDoc.definition.kind)) as { revisions: number };

    db.close();
    assert.ok(revisions <= 65, `${revisions} revisions`);
    assert.deepEqual((await app.harness.snapshot(FolderFavoritesDoc, context))?.users.someone, [
        "/folder/149",
    ]);
});

const expected = [
    ["DeletedDoc", "pocket.deleted", 1, "session", null, null],
    ["SessionsDoc", "pocket.sessions", 1, "session", null, null],
    ["IssuedUploadsDoc", "pocket.issued-uploads", 1, "conversation", "latest", "initial"],
    ["InterruptsDoc", "pocket.interrupts", 1, "conversation", "latest", "initial"],
    ["HeldDoc", "pocket.held", 1, "conversation", "latest", "initial"],
    ["FolderFavoritesDoc", "pocket.folder-favorites", 1, "session", null, null],
    [
        "LinkedSessionPeersDoc",
        "pocket.linked-session-peers",
        1,
        "conversation",
        "latest",
        "initial",
    ],
    [
        "LinkedSessionCallsDoc",
        "pocket.linked-session-calls",
        1,
        "conversation",
        "latest",
        "initial",
    ],
    ["AuthorsDoc", "pocket.authors", 1, "conversation", "latest", "current"],
    ["ArtifactsDoc", "pocket.artifacts", 1, "conversation", "latest", "current"],
    ["ArtifactBodyDoc", "pocket.artifact-body", 1, "conversation", "latest", "current"],
    ["ArtifactAssetDoc", "pocket.artifact-asset", 1, "session", null, null],
    ["ArtifactStateDoc", "pocket.artifact-state", 1, "conversation", "latest", "initial"],
    ["ArtifactSweepDoc", "pocket.artifact-sweep", 1, "session", null, null],
    ["CodemodeStoreDoc", "pocket.codemode-store", 1, "conversation", "latest", "current"],
    ["SubagentsDoc", "pocket.subagents", 1, "conversation", "latest", "initial"],
    ["DecisionsDoc", "pocket.decisions", 1, "conversation", "latest", "current"],
    ["PlanDoc", "pocket.plan", 1, "conversation", "latest", "current"],
    ["ScheduleDoc", "pocket.schedules", 1, "conversation", "latest", "initial"],
    ["BackgroundDoc", "pocket.background", 1, "conversation", "latest", "initial"],
    ["BackgroundCallDoc", "pocket.background-call", 1, "conversation", "latest", "initial"],
    ["GoalDoc", "pocket.goal", 1, "conversation", "latest", "initial"],
    ["MemoryDoc", "pocket.memory", 1, "session", null, null],
    ["BrowserDoc", "pocket.browser", 1, "conversation", "latest", "current"],
    [
        "CommandRequestsDoc",
        "pocket.extension-command-request",
        1,
        "conversation",
        "latest",
        "initial",
    ],
    ["ShellRequestsDoc", "pocket.shell-requests", 1, "conversation", "latest", "initial"],
    ["RunFailureDoc", "pocket.run-failure", 1, "conversation", "latest", "initial"],
    ["FollowsDoc", "pocket.pip-follows", 1, "conversation", "latest", "initial"],
    ["PipAskedDoc", "pocket.pip-asked", 1, "conversation", "latest", "initial"],
    ["PipCompactionDoc", "pocket.pip-compaction", 1, "conversation", "latest", "initial"],
    ["WatchDoc", "pocket.pr-watch", 1, "conversation", "latest", "initial"],
    ["HooksDoc", "pocket.hooks", 1, "session", null, null],
    ["RepoWatchesDoc", "pocket.repo-watches", 1, "session", null, null],
    ["SurfacesDoc", "pocket.surfaces", 1, "conversation", "latest", "initial"],
    ["CompactionAnchorsDoc", "pocket.compaction-anchors", 1, "conversation", "latest", "current"],
    ["RecallIndexDoc", "pocket.recall-index", 1, "conversation", "latest", "current"],
] as const;

test("all durable document definitions keep their stored metadata", () => {
    const docs: Record<string, { definition: Record<string, unknown> }> = {
        DeletedDoc,
        SessionsDoc,
        IssuedUploadsDoc,
        InterruptsDoc,
        HeldDoc,
        FolderFavoritesDoc,
        LinkedSessionPeersDoc,
        LinkedSessionCallsDoc,
        AuthorsDoc,
        ArtifactsDoc,
        ArtifactBodyDoc,
        ArtifactAssetDoc,
        ArtifactStateDoc,
        ArtifactSweepDoc,
        CodemodeStoreDoc,
        SubagentsDoc,
        DecisionsDoc,
        PlanDoc,
        ScheduleDoc,
        BackgroundDoc,
        BackgroundCallDoc,
        GoalDoc,
        MemoryDoc,
        BrowserDoc,
        CommandRequestsDoc,
        ShellRequestsDoc,
        RunFailureDoc,
        FollowsDoc,
        PipAskedDoc,
        PipCompactionDoc,
        WatchDoc,
        HooksDoc,
        RepoWatchesDoc,
        SurfacesDoc,
        CompactionAnchorsDoc,
        RecallIndexDoc,
    };

    assert.equal(Object.keys(docs).length, expected.length);

    for (const [symbol, kind, version, scope, history, fork] of expected) {
        const definition = docs[symbol]!.definition;

        assert.deepEqual(
            {
                kind: definition.kind,
                version: definition.version,
                scope: definition.scope,
                history: definition.history ?? null,
                fork: definition.fork ?? null,
            },
            { kind, version, scope, history, fork },
            symbol,
        );
    }
});
