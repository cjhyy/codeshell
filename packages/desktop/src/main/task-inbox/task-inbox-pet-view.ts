import type { TaskInboxSnapshot, TaskStatus } from "./task-inbox-types.js";
import {
  compareTaskInboxRecords,
  deduplicateTaskInboxRecords,
  isTaskInboxDefaultVisible,
} from "./task-inbox-mappers.js";

export interface TaskInboxPetViewOptions {
  /** Keep only these statuses; applied before the cut so they cannot be crowded out. */
  statuses?: readonly TaskStatus[];
  now?: number;
}

/** Bounded disclosure only: registry payloads, commands, artifact URIs and errors stay in Main. */
export function taskInboxPetView(
  snapshot: TaskInboxSnapshot,
  limit = 100,
  options: TaskInboxPetViewOptions = {},
) {
  const now = options.now ?? Date.now();
  const visible = deduplicateTaskInboxRecords(snapshot.records)
    .filter(
      (record) =>
        isTaskInboxDefaultVisible(record, now) &&
        (!options.statuses || options.statuses.includes(record.status)),
    )
    .sort(compareTaskInboxRecords);
  const records = visible.slice(0, Math.max(1, Math.min(100, limit)));
  return {
    version: snapshot.version,
    total: visible.length,
    truncated: records.length < visible.length,
    staleSources: snapshot.errors.map(({ source }) => source),
    tasks: records.map((record) => ({
      taskKey: record.taskKey,
      source: record.source,
      title: record.title.slice(0, 240),
      status: record.status,
      updatedAt: record.updatedAt,
      ...(record.source === "mimi-delegation" ? { taskId: record.sourceId } : {}),
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record.automationId ? { automationId: record.automationId } : {}),
      ...(record.projectId ? { projectId: record.projectId } : {}),
      ...(record.workspacePath ? { workspacePath: record.workspacePath } : {}),
      ...(record.summary ? { summary: record.summary.slice(0, 800) } : {}),
      ...(record.stale ? { stale: true } : {}),
    })),
  };
}

export type TaskInboxPetView = ReturnType<typeof taskInboxPetView>;
