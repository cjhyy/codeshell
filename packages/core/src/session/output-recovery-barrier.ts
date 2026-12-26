import { existsSync, readFileSync } from "node:fs";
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
  prove: (state: Readonly<SessionState>) => { status: SessionStatus; paired?: boolean },
  stoppedRunId?: string,
): boolean {
  assertSafeSessionId(sessionId);
  const target = join(sessionsDir, sessionId, "state.json");
  if (!existsSync(target)) return false;
  const release = acquireStateLock(target);
  if (!release) throw new SessionError(`Session state lock contention for ${sessionId}`);
  try {
    const state = JSON.parse(readFileSync(target, "utf-8")) as SessionState;
    if (
      state.sessionId !== sessionId ||
      !state.outputRecoveryIncomplete ||
      (state.status === "active" && (!stoppedRunId || state.runId !== stoppedRunId)) ||
      isProcessLocalSessionState(state)
    )
      return false;
    const { status, paired } = prove(structuredClone(state));
    delete state.outputRecoveryIncomplete;
    state.status = status;
    if (paired && state.outputCoverage?.unpaired)
      state.outputCoverage = { ...state.outputCoverage, unpaired: false };
    state.stateRevision = (state.stateRevision ?? 0) + 1;
    writeStateAtomically(target, state, "state", true);
    return true;
  } finally {
    try {
      release();
    } catch {
      // A compromised/reaped lease must not mask the persistence result.
    }
  }
}
