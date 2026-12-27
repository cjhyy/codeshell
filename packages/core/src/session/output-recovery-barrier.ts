import * as fs from "node:fs";
import { join } from "node:path";
import { SessionError } from "../exceptions.js";
import type { SessionState, SessionStatus } from "../types.js";
import { assertSafeSessionId } from "./session-paths.js";
import { isProcessLocalSessionState } from "./session-state-shape.js";
import { acquireStateLock, writeStateAtomically } from "./session-state-file.js";

/**
 * Lift a sticky output failure barrier (`outputRecoveryIncomplete`) once
 * `prove` verified the Session's frozen output. Runs under the same state.json
 * lock as every SessionManager write; the barrier itself keeps every journal
 * writer out, so the proof cannot race an append. Field and whole-state
 * writers can never clear the barrier (see preservePersistedRecoveryFields).
 *
 * A process-local Session is never healed, nor is a run recorded as active,
 * unless it is `stoppedRunId`: the run the Host knows to be over although its
 * process left no end. `prove` receives the locked state, throws to refuse,
 * and returns the status to record, with `paired` when the journal also proves
 * that no run output is missing: that retires an `unpaired` coverage mark.
 * Returns false when there was nothing to heal.
 */
export function clearOutputRecoveryBarrier(
  sessionsDir: string,
  sessionId: string,
  prove: (
    state: Readonly<SessionState>,
    assertLease: () => void,
  ) => { status: SessionStatus; paired?: boolean },
  stoppedRunId?: string,
): boolean {
  assertSafeSessionId(sessionId);
  const target = join(sessionsDir, sessionId, "state.json");
  if (!fs.existsSync(target)) return false;
  // The synchronous scan can outlast the lease heartbeat. A competing writer
  // may then have acquired the same path, even with the same state revision.
  const path = target + ".lock";
  let pin: fs.BigIntStats | undefined;
  function owned(): boolean {
    try {
      const now = fs.lstatSync(path, { bigint: true });
      return (
        !!pin &&
        now.isDirectory() &&
        now.dev === pin.dev &&
        now.ino === pin.ino &&
        now.birthtimeNs === pin.birthtimeNs
      );
    } catch {
      return false;
    }
  }
  const lost = () => new SessionError(`Session recovery lost its state lease for ${sessionId}`);
  const assertLease = () => {
    if (!owned()) throw lost();
  };
  let acquiring = true;
  let replaced = false;
  const release = acquireStateLock(target, {
    ...fs,
    // Always let the lock library retire its timer and process-local record.
    // During acquisition it may also remove a stale directory before pinning.
    rmdirSync(directory: string) {
      if (!acquiring && !owned()) replaced = true;
      else fs.rmdirSync(directory);
    },
  });
  if (!release) throw new SessionError(`Session state lock contention for ${sessionId}`);
  acquiring = false;
  const heal = () => {
    pin = fs.lstatSync(path, { bigint: true });
    const state = JSON.parse(fs.readFileSync(target, "utf-8")) as SessionState;
    if (
      state.sessionId !== sessionId ||
      !state.outputRecoveryIncomplete ||
      (state.status === "active" && (!stoppedRunId || state.runId !== stoppedRunId)) ||
      isProcessLocalSessionState(state)
    )
      return false;
    const { status, paired } = prove(structuredClone(state), assertLease);
    assertLease();
    delete state.outputRecoveryIncomplete;
    state.status = status;
    if (paired && state.outputCoverage?.unpaired)
      state.outputCoverage = { ...state.outputCoverage, unpaired: false };
    state.stateRevision = (state.stateRevision ?? 0) + 1;
    writeStateAtomically(target, state, "state", true, undefined, assertLease);
    return true;
  };
  let healed: boolean;
  try {
    healed = heal();
  } finally {
    release();
  }
  if (replaced) throw lost();
  return healed;
}
