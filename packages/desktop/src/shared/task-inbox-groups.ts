import type { TaskInboxRecordV1, TaskStatus } from "../main/task-inbox/task-inbox-types";

/** Task page grouping, shared so Main can count groups the renderer will show. */
export const TASK_INBOX_GROUPS = ["waiting", "running", "failed", "interrupted", "done"] as const;
export type TaskInboxGroup = (typeof TASK_INBOX_GROUPS)[number];

export function taskInboxGroup(status: TaskStatus): TaskInboxGroup {
  if (status === "waiting" || status === "paused") return "waiting";
  if (status === "queued" || status === "running") return "running";
  if (status === "failed") return "failed";
  // Cut off before finishing: an app restart or crash, a stopped Mimi delegation (which may still offer
  // resume, retry or verify), or a session halted by the turn limit or a Goal stop. Not a pending
  // request, so it must not look like one.
  if (status === "interrupted") return "interrupted";
  return "done";
}

/** Ordinary conversations and schedule definitions are navigation records, not background work. */
export function isBackgroundWork(record: TaskInboxRecordV1): boolean {
  return (
    ["mimi-delegation", "subagent", "background-shell", "background-job"].includes(record.source) ||
    record.capabilities.includes("verify") ||
    (record.source === "session" && !!(record.automationId || record.parentSessionId))
  );
}

/** Missing project IDs still have a useful workspace filter and visible path. */
export function taskInboxProject(record: TaskInboxRecordV1): string {
  return record.projectId ?? record.workspacePath ?? "";
}
