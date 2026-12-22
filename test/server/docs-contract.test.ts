// Persisted document definitions are stored data: renaming a kind or changing scope/history/fork breaks existing sessions.
import assert from "node:assert/strict";
import { test } from "vitest";
import * as docs from "../../src/server/docs.ts";

type DocContract = {
    kind: string;
    version: number;
    scope: string;
    family?: true;
    history?: string;
    fork?: string;
};

type DocDefinition = {
    kind: string;
    version: number;
    scope: string;
    family?: boolean;
    history?: string;
    fork?: string;
};

const EXPECTED_DOC_CONTRACTS: Record<string, DocContract> = {
    ArtifactAssetDoc: {
        kind: "pocket.artifact-asset",
        version: 1,
        scope: "session",
        family: true,
    },
    ArtifactBodyDoc: {
        kind: "pocket.artifact-body",
        version: 1,
        scope: "conversation",
        family: true,
        history: "latest",
        fork: "current",
    },
    ArtifactsDoc: {
        kind: "pocket.artifacts",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    ArtifactSharesDoc: {
        kind: "pocket.artifact-shares",
        version: 1,
        scope: "session",
    },
    ArtifactStateDoc: {
        kind: "pocket.artifact-state",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    ArtifactSweepDoc: {
        kind: "pocket.artifact-sweep",
        version: 1,
        scope: "session",
    },
    AuthorsDoc: {
        kind: "pocket.authors",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    BackgroundCallDoc: {
        kind: "pocket.background-call",
        version: 1,
        scope: "conversation",
        family: true,
        history: "latest",
        fork: "initial",
    },
    BackgroundDoc: {
        kind: "pocket.background",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    BrowserDoc: {
        kind: "pocket.browser",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    CodemodeStoreDoc: {
        kind: "pocket.codemode-store",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    CommandRequestsDoc: {
        kind: "pocket.extension-command-request",
        version: 1,
        scope: "conversation",
        family: true,
        history: "latest",
        fork: "initial",
    },
    CompactionAnchorsDoc: {
        kind: "pocket.compaction-anchors",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    DecisionsDoc: {
        kind: "pocket.decisions",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    DeletedDoc: {
        kind: "pocket.deleted",
        version: 1,
        scope: "session",
    },
    DesignCommentsDoc: {
        kind: "pocket.design-comments",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    FolderFavoritesDoc: {
        kind: "pocket.folder-favorites",
        version: 1,
        scope: "session",
    },
    FollowsDoc: {
        kind: "pocket.pip-follows",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    GoalDoc: {
        kind: "pocket.goal",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    HeldDoc: {
        kind: "pocket.held",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    HooksDoc: {
        kind: "pocket.hooks",
        version: 1,
        scope: "session",
    },
    InterruptsDoc: {
        kind: "pocket.interrupts",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    IssuedUploadsDoc: {
        kind: "pocket.issued-uploads",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    LinkedSessionCallsDoc: {
        kind: "pocket.linked-session-calls",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    LinkedSessionPeersDoc: {
        kind: "pocket.linked-session-peers",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    LinkedSessionRelayDoc: {
        kind: "pocket.linked-session-relay",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    MemoryDoc: {
        kind: "pocket.memory",
        version: 1,
        scope: "session",
    },
    PipAskedDoc: {
        kind: "pocket.pip-asked",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    PipCompactionDoc: {
        kind: "pocket.pip-compaction",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    PlanDoc: {
        kind: "pocket.plan",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    PublicLinksDoc: {
        kind: "pocket.public-links",
        version: 1,
        scope: "session",
    },
    RecallIndexDoc: {
        kind: "pocket.recall-index",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "current",
    },
    RepoWatchesDoc: {
        kind: "pocket.repo-watches",
        version: 1,
        scope: "session",
    },
    RunFailureDoc: {
        kind: "pocket.run-failure",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    ScheduleDoc: {
        kind: "pocket.schedules",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    SessionsDoc: {
        kind: "pocket.sessions",
        version: 1,
        scope: "session",
    },
    ShellRequestsDoc: {
        kind: "pocket.shell-requests",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    SpendDoc: {
        kind: "pocket.spend",
        version: 1,
        scope: "session",
    },
    SubagentsDoc: {
        kind: "pocket.subagents",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    SurfacesDoc: {
        kind: "pocket.surfaces",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
    WatchDoc: {
        kind: "pocket.pr-watch",
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
    },
};

function readActualDocContracts(): Record<string, DocContract> {
    const entries: Record<string, DocContract> = {};

    for (const [name, value] of Object.entries(docs).sort(([a], [b]) => a.localeCompare(b))) {
        if (value !== null && typeof value === "object" && "definition" in value) {
            const definition = (value as { definition: DocDefinition }).definition;

            entries[name] = {
                kind: definition.kind,
                version: definition.version,
                scope: definition.scope,
                ...(definition.family === true ? { family: true } : {}),
                ...(definition.history !== undefined ? { history: definition.history } : {}),
                ...(definition.fork !== undefined ? { fork: definition.fork } : {}),
            };
        }
    }

    return entries;
}

test("all persisted document definitions in src/server/docs.ts match the locked contract", () => {
    const actual = readActualDocContracts();

    assert.deepEqual(actual, EXPECTED_DOC_CONTRACTS);
});

test("every persisted document kind in src/server/docs.ts is unique", () => {
    const actual = readActualDocContracts();
    const kinds = Object.values(actual).map((entry) => entry.kind);

    assert.equal(new Set(kinds).size, kinds.length);
});
