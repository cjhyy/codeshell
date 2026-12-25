import { uptime } from "node:os";

/**
 * The process that drives a Goal: its run, or the background work it waits on,
 * lives there and dies with it. Only that process may keep the Goal's clock
 * running, and only its death (never a user's stop, which removes the record)
 * marks a Goal as cut off.
 */
export interface GoalDriver {
  pid: number;
  atMs: number;
  /** An interactive Host drove it, so a later one may continue it by itself. */
  continues?: true;
}

/** When this process wrote its own records, so a clock change cannot disown them. */
const writtenHere = new Set<number>();

export function currentGoalDriver(continues = false): GoalDriver {
  const atMs = Date.now();
  writtenHere.add(atMs);
  return { pid: process.pid, atMs, ...(continues ? { continues } : {}) };
}

export function decodeGoalDriver(value: unknown): GoalDriver | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { pid, atMs, continues } = value as Record<string, unknown>;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return undefined;
  if (typeof atMs !== "number" || !Number.isFinite(atMs) || atMs < 0) return undefined;
  return { pid, atMs, ...(continues === true ? { continues } : {}) };
}

/** False only when the process is proven gone: a missing record, a reboot or a dead pid. */
export function goalDriverAlive(driver: GoalDriver | undefined): boolean {
  if (!driver) return false;
  if (driver.pid === process.pid && writtenHere.has(driver.atMs)) return true;
  // After a reboot the pid may belong to an unrelated process.
  if (driver.atMs < Date.now() - uptime() * 1_000 - 5_000) return false;
  try {
    process.kill(driver.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
