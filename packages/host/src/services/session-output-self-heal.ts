import { statSync } from "node:fs";
import { join } from "node:path";
import { SessionError, SessionManager } from "@cjhyy/code-shell-core";
import {
  clearOutputRecoveryBarrier,
  discardUnpublishedOutputTail,
  isRetriableOutputFailure,
  verifyOutputJournalForRecovery,
} from "@cjhyy/code-shell-core/internal";

class Refused extends Error {}

/**
 * Lift a Session's sticky output failure barrier when its journal still
 * verifies completely, so one failed write does not lose the whole Session.
 * Runs on the Host's directory writer before it records a Session's facts
 * (state commit notices, startup reconcile, and every open/write inventory).
 *
 * The proof and the write happen under the Session state lock. The barrier
 * itself keeps every journal writer out, and a run recorded as active is left
 * alone unless the Host says that this very run is over. Any failed proof
 * keeps the barrier; it is retried only after the Session's state changes,
 * except a storage failure or a held state lock, which may have passed.
 */
export class SessionOutputSelfHeal {
  private readonly manager: SessionManager;
  /** Session id → state stamp whose proof was refused. */
  private readonly refused = new Map<string, string>();

  constructor(
    private readonly root: string,
    private readonly log: (event: string, data: Record<string, unknown>) => void = (event, data) =>
      console.info("[Session directory]", event, data),
  ) {
    this.manager = new SessionManager(root);
  }

  /**
   * `incarnation` is the registered coverage identity the journal must still prove.
   * `stoppedRunId` is a run the Host knows to be over, whatever the state says.
   */
  heal(sessionId: string, incarnation: string, stoppedRunId?: string): boolean {
    let stamp: string;
    try {
      const state = this.manager.readSessionState(sessionId);
      if (!state?.outputRecoveryIncomplete) {
        this.refused.delete(sessionId);
        return false;
      }
      if (state.status === "active" && (!stoppedRunId || state.runId !== stoppedRunId))
        return false;
      const file = statSync(join(this.root, sessionId, "state.json"));
      stamp = `${state.stateRevision}:${file.mtimeMs}:${file.size}`;
      if (this.refused.get(sessionId) === stamp) return false;
    } catch {
      return false;
    }
    let previousStatus: string | undefined;
    let status: string | undefined;
    try {
      const prove: Parameters<typeof clearOutputRecoveryBarrier>[2] = (latest, assertLease) => {
        let proof = verifyOutputJournalForRecovery(this.root, sessionId);
        if (!proof.ok && proof.reason === "uncommitted_tail") {
          // A full disk leaves part of the write that failed. It was never
          // published; keep it as evidence and prove what remains again.
          assertLease();
          discardUnpublishedOutputTail(this.root, sessionId, assertLease);
          proof = verifyOutputJournalForRecovery(this.root, sessionId);
        }
        if (!proof.ok) throw new Refused(proof.reason);
        if (proof.coverageIdentity !== incarnation) throw new Refused("coverage_identity");
        previousStatus = latest.status;
        // The journal's own terminal is the run's outcome; a run that never
        // reached one was cut off by the failure.
        const next = proof.lastTerminal ?? "aborted_streaming";
        status = next;
        // A run's terminal is appended after all of its output, and a failed
        // append fences every later one. With it on record nothing the run
        // showed is missing, unless a later write is the one that was cut, now
        // or by a repair that stopped before it could lift the barrier.
        return { status: next, paired: proof.lastTerminal !== undefined && !proof.tailCut };
      };
      const healed = clearOutputRecoveryBarrier(this.root, sessionId, prove, stoppedRunId);
      if (healed) {
        this.refused.delete(sessionId);
        this.log("output.recovery_self_healed", { sessionId, previousStatus, status });
      }
      return healed;
    } catch (error) {
      // A disk that is still full, or a state lock held elsewhere (the only
      // SessionError here), proves nothing about the journal: try again.
      if (!isRetriableOutputFailure(error) && !(error instanceof SessionError))
        this.refused.set(sessionId, stamp);
      if (this.refused.size > 4096) this.refused.delete(this.refused.keys().next().value!);
      this.log("output.recovery_self_heal_refused", {
        sessionId,
        reason: error instanceof Refused ? error.message : String(error),
      });
      return false;
    }
  }
}
