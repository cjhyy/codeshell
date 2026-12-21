import { join } from "node:path";
import {
  decisionEventPublisher,
  fileDecisionLedger,
  SessionLiveDecisions,
} from "@cjhyy/code-shell-host/session-v2";

/** The Host's one set of waiting requests and its own writer of their history events. */
export type HostLiveDecisions = {
  decisions: SessionLiveDecisions;
  /** False when the Session has no history; throws when the write failed. */
  publish(sessionId: string, event: Record<string, unknown>): boolean;
};

/**
 * `directory` is the Host's session-v2 data directory and `root` the sessions
 * root of a Session. Call `decisions.recover()` once at start, before any
 * worker or runtime can raise a request.
 */
export function hostLiveDecisions(
  directory: string,
  root: (sessionId: string) => string,
): HostLiveDecisions {
  const publish = decisionEventPublisher(root);
  return {
    publish,
    decisions: new SessionLiveDecisions({
      publish,
      ledger: fileDecisionLedger(join(directory, "live-decisions.json")),
    }),
  };
}
