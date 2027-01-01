import type { Stats } from "node:fs";
/**
 * state.json file mechanics for SessionManager's CAS writer and journal pin commits.
 *
 * Owns the per-session state lock (proper-lockfile lease plus recovery of the
 * old regular-file orphan lock), the bounded synchronous retry schedule shared
 * by every CAS loop, the tmp+rename atomic write, carrying journal-owned
 * recovery invariants across a whole-state write, and rebasing a live state
 * object onto the persisted snapshot. Revision/generation/kind decisions stay
 * in SessionManager.saveStateAttempt.
 */

import { channel } from "node:diagnostics_channel";
import { basename, dirname } from "node:path";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { nanoid } from "nanoid";
import type { SessionState } from "../types.js";
import { preserveOutputCoverage } from "./output-coverage-state.js";
import { isLockHeldInProcess, lockSync } from "../utils/lockfile.js";
import { replaceFileAtomically } from "../utils/file-mutex.js";

const stateCommitted = channel("codeshell.session.state-committed");
const SESSION_STATE_LOCK_STALE_MS = 10_000;
// Allow for slow fsync while another process holds the same lease on a
// busy volume. Bound synchronous publication well below the stale interval.
const PUBLICATION_LOCK_WAIT_MS = 1_500;
/** Lock retry delays; CAS loops also make `length + 1` attempts. */
export const SESSION_STATE_LOCK_RETRY_DELAYS_MS = [5, 10, 20, 40] as const;
const syncSleepCell = new Int32Array(new SharedArrayBuffer(4));

export type StateSaveAttempt =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "generation_conflict"
        | "lock_conflict"
        | "revision_conflict"
        | "kind_conflict"
        | "goal_schema_conflict";
    };

function sleepSync(ms: number): void {
  Atomics.wait(syncSleepCell, 0, 0, ms);
}

export function writeStateAtomically(
  target: string,
  state: SessionState,
  label = "state",
  durable = false,
  publishInput?: () => void,
  beforeReplace?: () => void,
): void {
  const tmp = `${target}.${process.pid}.${nanoid(8)}.${label}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2), {
      encoding: "utf-8",
      mode: 0o600,
      flush: durable,
    });
    beforeReplace?.();
    replaceFileAtomically(tmp, target);
    if (durable && process.platform !== "win32") {
      const directory = openSync(dirname(target), "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
    publishInput?.();
    if (stateCommitted.hasSubscribers) {
      const directory = dirname(target);
      stateCommitted.publish({ root: dirname(directory), id: basename(directory) });
    }
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Preserve the original write/rename error; cleanup is best effort.
    }
  }
}

export function acquireStateLock(
  target: string,
  lockFs?: object,
  mode: "default" | "fields" | "journal" = "default",
): (() => void) | undefined {
  // A reentrant/asynchronous holder in this process cannot release while we
  // synchronously wait, including when recording an output failure barrier.
  if (isLockHeldInProcess(target, { realpath: false })) return undefined;
  const lockPath = `${target}.lock`;
  // Frequent title and usage saves can repeatedly overtake a publisher
  // sleeping on the same exponential schedule. Spread short probes over a
  // bounded window. Keep run admission's existing asynchronous retry budget.
  const deadline = mode === "default" ? undefined : performance.now() + PUBLICATION_LOCK_WAIT_MS;
  for (let attempt = 0; ; attempt++) {
    // Journal publication never removes a legacy file on the lock path.
    if (mode === "journal" || prepareLegacyStateLock(lockPath)) {
      try {
        return lockSync(target, {
          ...(lockFs && { fs: lockFs }),
          stale: SESSION_STATE_LOCK_STALE_MS,
          update: SESSION_STATE_LOCK_STALE_MS / 2,
          retries: 0,
          realpath: false,
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ELOCKED" && code !== "EEXIST") throw err;
      }
    }
    // Back off during a long flush to limit filesystem work by waiters.
    const jitterWindow = attempt < 16 ? 4 : 16;
    const delay =
      deadline === undefined
        ? SESSION_STATE_LOCK_RETRY_DELAYS_MS[attempt]
        : Math.min(deadline - performance.now(), 1 + Math.floor(Math.random() * jitterWindow));
    if (delay === undefined || delay <= 0) return undefined;
    sleepSync(delay);
  }
}

/** Keep contention retryable by the output policy without replaying an append. */
export function acquireJournalStateLock(target: string): () => void {
  const release = acquireStateLock(target, undefined, "journal");
  if (!release) throw Object.assign(new Error("Session state lock contention"), { code: "ELOCKED" });
  return release;
}

/** Recover only the old implementation's regular-file orphan lock. */
function prepareLegacyStateLock(lockPath: string): boolean {
  if (!existsSync(lockPath)) return true;
  let stat: Stats;
  try {
    stat = lstatSync(lockPath);
  } catch {
    return true;
  }
  if (stat.isDirectory()) return true;
  if (Date.now() - stat.mtimeMs <= SESSION_STATE_LOCK_STALE_MS) return false;
  try {
    rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * These recovery invariants can be committed by the run's journal writer
 * under the same state lock while an older Session bundle remains live, so a
 * whole-state write must carry the persisted values rather than its own.
 */
export function preservePersistedRecoveryFields(
  state: SessionState,
  persisted: SessionState | undefined,
): void {
  if (persisted?.outputJournalIdentity)
    state.outputJournalIdentity = persisted.outputJournalIdentity;
  if (persisted?.outputJournalHead)
    state.outputJournalHead = structuredClone(persisted.outputJournalHead);
  else delete state.outputJournalHead;
  if (persisted?.outputJournalStorage)
    state.outputJournalStorage = structuredClone(persisted.outputJournalStorage);
  else delete state.outputJournalStorage;
  if (persisted?.outputJournalBinding)
    state.outputJournalBinding = structuredClone(persisted.outputJournalBinding);
  else delete state.outputJournalBinding;
  if (persisted?.outputIdentityRecovery)
    state.outputIdentityRecovery = structuredClone(persisted.outputIdentityRecovery);
  else delete state.outputIdentityRecovery;
  if (persisted?.outputHistoryRecovery)
    state.outputHistoryRecovery = structuredClone(persisted.outputHistoryRecovery);
  else delete state.outputHistoryRecovery;
  if (persisted?.outputRecoveryIncomplete) state.outputRecoveryIncomplete = true;
  preserveOutputCoverage(state, persisted ?? {});
}

export function rebaseLiveState(live: SessionState, persisted: SessionState): void {
  for (const key of Object.keys(live) as Array<keyof SessionState>) {
    if (!(key in persisted)) delete live[key];
  }
  Object.assign(live, persisted);
}
