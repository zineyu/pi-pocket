import { zValidator } from "@hono/zod-validator";
import type { z } from "zod";
import { AppError } from "@pi-pocket/shared";
import type { AttachmentService } from "../../agent/attachments.ts";
import type { MessageStore } from "../../agent/messages.ts";
import type { TurnQueue } from "../../agent/queue.ts";
import type { ArtifactsService } from "../../artifacts/index.ts";
import type { OwnerAccessService } from "../../auth/owner.ts";
import type { WebhooksService } from "../../automation/hooks.ts";
import type { SchedulesService } from "../../automation/schedules.ts";
import type { WatchService } from "../../automation/watches.ts";
import type { BrowserService } from "../../browser/index.ts";
import type { ApprovalService } from "../../execution/approvals.ts";
import type { BackgroundService } from "../../execution/background.ts";
import type { MemoryService } from "../../memory/index.ts";
import type { LimitGate } from "../../models/limit-gate.ts";
import type { ProvidersService } from "../../models/providers.ts";
import type { SubagentsService } from "../../orchestration/subagents.ts";
import type { PipService } from "../../pip/index.ts";
import type { RuntimeManager } from "../../runtime/manager.ts";
import type { SessionsService } from "../../services/sessions.ts";
import type { SettingsService } from "../../services/settings.ts";
import type { SurfacesService } from "../../surfaces/index.ts";
import type { TaskService } from "../../tasks/service.ts";
import type { WorkspaceFilesService } from "../../workspace/files.ts";
import type { WorkspaceGitService } from "../../workspace/git.ts";
import type { WorktreesService } from "../../workspace/worktrees.ts";
import type { WsHub } from "../ws.ts";

export interface ApiDeps {
    readonly version: string;
    readonly settings: SettingsService;
    readonly sessions: SessionsService;
    readonly ws: WsHub;
    readonly messages: MessageStore;
    readonly agent: TurnQueue;
    readonly attachments: AttachmentService;
    readonly providers: ProvidersService;
    readonly limits: LimitGate;
    readonly tasks: TaskService;
    readonly subagents: SubagentsService;
    readonly workspaceFiles: WorkspaceFilesService;
    readonly workspaceGit: WorkspaceGitService;
    readonly worktrees: WorktreesService;
    readonly approvals: ApprovalService;
    readonly background: BackgroundService;
    readonly schedules: SchedulesService;
    readonly webhooks: WebhooksService;
    readonly watches: WatchService;
    readonly artifacts: ArtifactsService;
    readonly surfaces: SurfacesService;
    readonly browser: BrowserService;
    readonly runtime: RuntimeManager;
    readonly memory: MemoryService;
    readonly pip: PipService;
    readonly owner: OwnerAccessService;
    readonly requestRestart?: () => void | Promise<void>;
}

export function validateJson<T extends z.ZodType>(schema: T) {
    return zValidator("json", schema, (result) => {
        if (!result.success) {
            throw result.error;
        }
    });
}

export function validateQuery<T extends z.ZodType>(schema: T) {
    return zValidator("query", schema, (result) => {
        if (!result.success) {
            throw result.error;
        }
    });
}

export function requiredParam(value: string | undefined, name: string): string {
    if (!value) {
        throw new AppError("invalid", `${name} is required`);
    }

    return value;
}

export function positiveIntParam(value: string | undefined, label: string): number {
    const parsed = Number(requiredParam(value, label));

    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new AppError("invalid", `${label} must be a positive integer`);
    }

    return parsed;
}
