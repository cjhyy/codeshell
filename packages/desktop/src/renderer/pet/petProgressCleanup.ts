import type { PetLongTask } from "../../preload/types";
import { petFollowUpStateId } from "../../shared/pet-work-item-id";
import type { ProgressRow } from "./petProgress";

/** 待推进 rows untouched for this long are offered for bulk cleanup. */
export const PROGRESS_STALE_AFTER_MS = 7 * 24 * 60 * 60_000;

const LIVE_TASK = new Set<PetLongTask["status"]>(["queued", "running", "waiting"]);
const TERMINAL_TASK = new Set<PetLongTask["status"]>(["completed", "failed", "cancelled"]);

/** The project a row belongs to, or "" when the record names none. */
export function progressRowProject(row: ProgressRow): string {
  const entry = row.entry;
  return (entry.kind === "session" ? entry.item.workspace : entry.row.workspace) ?? "";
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
  /** Mimi's records on the cleaned sessions: cancel the unfinished ones, then clear all. */
  tasks: PetLongTask[];
}

/**
 * What cleaning a row means, or null when the row is still live (running,
 * queued, waiting on the user) or is a user-registered reminder, which keeps
 * its own controls. Cleaning a session Mimi dispatched also closes Mimi's
 * record of it, so one action is enough.
 */
export function progressRowCleanup(row: ProgressRow): ProgressCleanup | null {
  const entry = row.entry;
  if (entry.kind === "follow-up") {
    if (entry.row.kind === "registered") return null;
    if (entry.row.wakeState === "claimed" || entry.row.wakeState === "launched") return null;
    return { dismissIds: [petFollowUpStateId(entry.row.followUpId)], tasks: [] };
  }
  const live =
    entry.item.state === "running" ||
    entry.item.state === "queued" ||
    entry.item.state === "needs-action";
  const mimi = entry.mimi;
  if (live || (mimi && !mimi.stale && LIVE_TASK.has(mimi.current.status))) return null;
  return { dismissIds: mimi?.orphan ? [] : [entry.item.id], tasks: [...(mimi?.tasks ?? [])] };
}

/** Whether cleaning would give up work that has not ended, which deserves a confirmation. */
export function cleanupAbandonsWork(plan: ProgressCleanup): boolean {
  return plan.tasks.some((task) => !isTerminalTask(task));
}

export function mergeProgressCleanups(plans: readonly ProgressCleanup[]): ProgressCleanup {
  const tasks = new Map<string, PetLongTask>();
  for (const plan of plans) for (const task of plan.tasks) tasks.set(task.id, task);
  return {
    dismissIds: [...new Set(plans.flatMap((plan) => plan.dismissIds))],
    tasks: [...tasks.values()],
  };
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
  const plans: ProgressCleanup[] = [];
  for (const row of rows) {
    if (row.state !== "next" || now - row.updatedAt < maxAgeMs) continue;
    const plan = progressRowCleanup(row);
    if (plan) plans.push(plan);
  }
  return { count: plans.length, cleanup: mergeProgressCleanups(plans) };
}
