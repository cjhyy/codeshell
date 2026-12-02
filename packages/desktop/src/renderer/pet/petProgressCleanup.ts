import type { PetLongTask } from "../../preload/types";
import { petFollowUpStateId } from "../../shared/pet-work-item-id";
import type { ProgressRow } from "./petProgress";

/** 待推进 rows untouched for this long are offered for bulk cleanup. */
export const PROGRESS_STALE_AFTER_MS = 7 * 24 * 60 * 60_000;

const LIVE_TASK = new Set<PetLongTask["status"]>(["queued", "running", "waiting"]);
const TERMINAL_TASK = new Set<PetLongTask["status"]>(["completed", "failed", "cancelled"]);

function basename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** The project a row belongs to, or "" when the record names none. */
export function progressRowProject(row: ProgressRow): string {
  const entry = row.entry;
  if (entry.kind === "session") return entry.item.workspace ?? "";
  if (entry.kind === "follow-up") return entry.row.workspace ?? "";
  const path = entry.tasks.find((task) => task.workspacePath)?.workspacePath;
  return path ? basename(path) : "";
}

/** Rows grouped by project in first-seen order, which keeps the newest project first. */
export function groupProgressRowsByProject(
  rows: readonly ProgressRow[],
): Array<{ project: string; rows: ProgressRow[] }> {
  const groups = new Map<string, ProgressRow[]>();
  for (const row of rows) {
    const project = progressRowProject(row);
    const list = groups.get(project) ?? [];
    list.push(row);
    groups.set(project, list);
  }
  return [...groups].map(([project, list]) => ({ project, rows: list }));
}

export interface ProgressCleanup {
  /** Work-inbox ids to hide; hidden sessions can be restored. */
  dismissIds: string[];
  /** Ended or abandonable delegation steps: cancel the unfinished ones, then clear all. */
  tasks: PetLongTask[];
}

/**
 * What cleaning a row means, or null when the row is still live (running,
 * queued, waiting on the user) or is a user-registered reminder, which keeps
 * its own controls.
 */
export function progressRowCleanup(row: ProgressRow): ProgressCleanup | null {
  const entry = row.entry;
  if (entry.kind === "session") {
    const live =
      entry.item.state === "running" ||
      entry.item.state === "queued" ||
      entry.item.state === "needs-action";
    return live ? null : { dismissIds: [entry.item.id], tasks: [] };
  }
  if (entry.kind === "follow-up") {
    if (entry.row.kind === "registered") return null;
    if (entry.row.wakeState === "claimed" || entry.row.wakeState === "launched") return null;
    return { dismissIds: [petFollowUpStateId(entry.row.followUpId)], tasks: [] };
  }
  if (entry.requests.length || entry.tasks.some((task) => LIVE_TASK.has(task.status))) return null;
  return { dismissIds: [], tasks: [...entry.tasks] };
}

export function isTerminalTask(task: PetLongTask): boolean {
  return TERMINAL_TASK.has(task.status);
}

/** 待推进 rows older than the threshold that can be cleaned, merged into one plan. */
export function staleProgressCleanup(
  rows: readonly ProgressRow[],
  now: number,
  maxAgeMs = PROGRESS_STALE_AFTER_MS,
): { count: number; cleanup: ProgressCleanup } {
  const cleanup: ProgressCleanup = { dismissIds: [], tasks: [] };
  let count = 0;
  for (const row of rows) {
    if (row.state !== "next" || now - row.updatedAt < maxAgeMs) continue;
    const plan = progressRowCleanup(row);
    if (!plan) continue;
    count += 1;
    cleanup.dismissIds.push(...plan.dismissIds);
    cleanup.tasks.push(...plan.tasks);
  }
  return { count, cleanup };
}
