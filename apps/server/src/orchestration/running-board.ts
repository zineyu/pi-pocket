import type { RunningTask } from "@pi-pocket/shared";
import type { TaskService } from "../tasks/service.ts";

export async function listRunningBoard(tasks: TaskService): Promise<RunningTask[]> {
    return tasks.listActive();
}
