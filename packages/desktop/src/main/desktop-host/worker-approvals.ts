import type { WorkerRpcOutcome } from "@cjhyy/code-shell-server/worker";
import type { SessionWorkerApprovals } from "@cjhyy/code-shell-host/session-v2";
import type { HostLiveDecisions } from "./live-decisions.js";

export function isWorkerDecision(method: unknown): method is "agent/approve" | "agent/approvalKeepWaiting" {
  return method === "agent/approve" || method === "agent/approvalKeepWaiting";
}

function rejected(message: string, gone = false): WorkerRpcOutcome {
  return {
    status: "error",
    error: { code: -32602, message, ...(gone && { data: { failure: "not_pending" } }) },
  };
}

/** All human answers, after each surface's own authorization. Never substitute
 * a client-provided route for the one observed on the current worker port. */
export function workerApprovalDispatch(pending: SessionWorkerApprovals, live?: HostLiveDecisions) {
  return async (
    method: "agent/approve" | "agent/approvalKeepWaiting",
    input: unknown,
    send: (params: unknown) => Promise<WorkerRpcOutcome>,
    publish: (line: string) => void,
    timeoutMs = 0,
  ): Promise<WorkerRpcOutcome> => {
    const params = input as Record<string, unknown> | undefined;
    if (!params || typeof params.sessionId !== "string" || typeof params.requestId !== "string")
      return rejected("Invalid approval");
    const { sessionId, requestId } = params;
    const route = pending.find(sessionId, requestId);
    if (!route) return rejected("No pending approval", true);
    const { connectionId, generation } = route;
    if ((params.connectionId !== undefined && params.connectionId !== connectionId) ||
        (params.generation !== undefined && params.generation !== generation))
      return rejected("Approval route mismatch");
    const answer = params.decision as { approved?: boolean; answer?: string } | undefined;
    if (method === "agent/approve" && typeof answer?.approved !== "boolean")
      return rejected("Invalid approval decision");
    const attempt = pending.begin(route);
    if (!attempt) return rejected("Approval already being handled");
    const address = { sessionId, requestId, connectionId, generation };
    // Core republishes a continued question before acknowledging the RPC.
    // Protect both projections until that frame has crossed the process boundary.
    live?.decisions.submitted(sessionId, requestId, true);
    const release = () => {
      if (attempt.finish("retry")) live?.decisions.submitted(sessionId, requestId, false);
    };
    const complete = async (): Promise<WorkerRpcOutcome> => {
      const outcome = await send({ ...params, ...address });
      if (method === "agent/approvalKeepWaiting") {
        release();
        return outcome;
      }
      const data = outcome.status === "error"
        ? (outcome.error as { data?: { failure?: string; delivery?: string } }).data
        : undefined;
      const gone = data?.failure === "not_pending";
      if (outcome.status === "result" || gone) {
        // Core normally publishes the ending first. An ACK can only complete
        // the original prompt if that ending has not already consumed it.
        if (attempt.finish("accepted")) publish(JSON.stringify({
          jsonrpc: "2.0", method: "agent/approvalResolved",
          params: { ...address, ...(!gone && { approved: answer?.approved, answer: answer?.answer }) },
        }));
      } else if (outcome.status === "sendFailed" || (outcome.status === "error" && data?.delivery !== "unknown")) {
        release();
      }
      return outcome;
    };
    // Bound the caller's wait, not the lifetime of the correlated Worker reply.
    const completion = complete();
    if (!(timeoutMs > 0)) return completion;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<WorkerRpcOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ status: "timeout" }), timeoutMs);
      timer.unref();
    });
    return Promise.race([completion, timeout]).finally(() => clearTimeout(timer));
  };
}
