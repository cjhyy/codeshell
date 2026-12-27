import { currentProcessMark } from "../utils/process-identity.js";
import { cachedProcessMarkStatus } from "../utils/process-marker.js";

/**
 * The process that drives a Goal: its run, or the background work it waits on,
 * lives there and dies with it. Only that process may keep the Goal's clock
 * running, and only its death (never a user's stop, which removes the record)
 * marks a Goal as cut off.
 */
export interface GoalDriver {
  pid: number;
  atMs: number;
  /** Tells this process from a later one with the same pid; absent in older records. */
  start?: string;
  /** An interactive Host drove it, so a later one may continue it by itself. */
  continues?: true;
}

/** When this process wrote its own records, so a clock change cannot disown them. */
const writtenHere = new Set<number>();

export function currentGoalDriver(continues = false): GoalDriver {
  const { pid, at: atMs, start } = currentProcessMark();
  writtenHere.add(atMs);
  return { pid, atMs, ...(start ? { start } : {}), ...(continues ? { continues } : {}) };
}

export function decodeGoalDriver(value: unknown): GoalDriver | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { pid, atMs, start, continues } = value as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return undefined;
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0) return undefined;
  return {
    pid,
    atMs,
    ...(typeof start === "string" && start ? { start } : {}),
    ...(continues === true ? { continues } : {}),
  };
}

/** False only when the process is proven gone: no record, a dead pid, or one used again since. */
export function goalDriverAlive(driver: GoalDriver | undefined): boolean {
  if (!driver) return false;
  if (driver.pid === process.pid && writtenHere.has(driver.atMs)) return true;
  const { pid, atMs: at, start } = driver;
  return cachedProcessMarkStatus({ pid, at, ...(start ? { start } : {}) }) !== "dead";
}
