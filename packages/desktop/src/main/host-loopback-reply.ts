export interface HostLoopbackReplyRoute {
  connectionId?: string;
  generation?: number;
  sessionId?: string;
  requestId: string;
}

/** Complete an internal Worker request with its original route and JSON answer. */
export function buildHostLoopbackReply(route: HostLoopbackReplyRoute, resultJson: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: replyId(),
    method: "agent/approve",
    params: {
      ...(route.connectionId ? { connectionId: route.connectionId } : {}),
      ...(route.generation !== undefined ? { generation: route.generation } : {}),
      sessionId: route.sessionId,
      requestId: route.requestId,
      decision: { approved: true, answer: resultJson },
    },
  });
}

export function encodeHostLoopbackError(error: unknown, field: "error" | "detail"): string {
  return JSON.stringify({
    ok: false,
    [field]: error instanceof Error ? error.message : String(error),
  });
}

// Monotonic-ish id for the reply RPC. The worker only matches on requestId
// inside params, so this id just needs to be present/unique-enough.
let n = 0;
function replyId(): number {
  n = (n + 1) % 1_000_000;
  return 900_000_000 + n;
}
