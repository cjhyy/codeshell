import {
  approvalLogEntry,
  approvalLogSubject,
  deliveredDecision,
  recordQuietly,
  type ApprovalLogEntry,
  type ApprovalLogSink,
} from "../../shared/approval-log.js";
import type { ImDecisionLog } from "../pet/pet-im-decisions.js";

/** Desktop's approval log, as Mimi's IM decisions write to it. */
export function imDecisionLog(sink: ApprovalLogSink): ImDecisionLog {
  return {
    delivered: deliveredDecision,
    record: ({ via, decision, request, sessionId, requestId }) =>
      recordQuietly(
        (record: ApprovalLogEntry) => sink.append(record),
        () =>
          approvalLogEntry({
            at: Date.now(),
            via,
            decision,
            subject: approvalLogSubject(request),
            sessionId,
            requestId,
          }),
        (error) => sink.failed(error),
      ),
  };
}
