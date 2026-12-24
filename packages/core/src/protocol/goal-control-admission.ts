import { createHash, randomUUID } from "node:crypto";
import { trackRunStart } from "./run-start-claims.js";
import type { ChatSessionManager } from "./chat-session-manager.js";
import type { Transport } from "./transport.js";
import type { RpcRequest } from "./types.js";

type Claim = {
  token: string;
  intent: string;
  expiresAtMs: number;
  requestId: RpcRequest["id"];
  method: string;
  sessionId: string;
};

export type ClaimGoalControl = (claim: Claim) => Promise<boolean>;

/** One private envelope per Host request. A second response (even a refusal)
 * can steal the original caller's reply while its claim is in flight. */
export class GoalControlAdmissions {
  private readonly seen = new Map<string, number>();

  async dispatch(
    req: RpcRequest,
    claim: ClaimGoalControl | undefined,
    manager: ChatSessionManager | null,
    dispatch: (request: RpcRequest) => void | Promise<void>,
    refuse: () => void,
  ) {
    const { goalControlMethod: method, goalControlAdmission, ...params } = req.params ?? {};
    const { sessionId } = params;
    if (
      !claim ||
      typeof method !== "string" ||
      !["agent/goalUpdate", "agent/goalDelete", "agent/goalClear", "agent/goalExtend"].includes(
        method,
      ) ||
      typeof sessionId !== "string" ||
      !sessionId ||
      !goalControlAdmission ||
      typeof goalControlAdmission !== "object" ||
      Array.isArray(goalControlAdmission)
    )
      return refuse();
    const { token, expiresAtMs, intent } = goalControlAdmission as Partial<Claim>;
    const now = Date.now();
    const tick = performance.now();
    if (
      typeof token !== "string" ||
      !/^[a-f0-9-]{36}$/.test(token) ||
      typeof expiresAtMs !== "number" ||
      !Number.isSafeInteger(expiresAtMs) ||
      expiresAtMs - now > 30_000
    )
      return refuse();
    for (const [key, until] of this.seen) if (until <= tick) this.seen.delete(key);
    const key = JSON.stringify([token, req.id]);
    if (this.seen.has(key)) return;
    if (
      expiresAtMs <= now ||
      this.seen.size >= 1024 ||
      intent !== createHash("sha256").update(JSON.stringify(params)).digest("hex")
    )
      return refuse();
    const deadline = tick + expiresAtMs - now;
    this.seen.set(key, deadline);
    const start = new AbortController();
    const release =
      manager && method === "agent/goalUpdate" && params.paused === false
        ? trackRunStart(manager, sessionId, start)
        : undefined;
    try {
      if (
        !(await claim({ token, expiresAtMs, intent, requestId: req.id, method, sessionId })) ||
        start.signal.aborted ||
        manager?.isUnavailable(sessionId) ||
        Date.now() >= expiresAtMs ||
        performance.now() >= deadline
      )
        return refuse();
      // No await between this check and the original handler's synchronous CAS.
      // Its own claim ends here: the handler must see only other pending starts.
      release?.();
      return dispatch({ ...req, method, params });
    } finally {
      release?.();
    }
  }
}

/** Worker stdio client for the private, non-user-facing Host claim. */
export function createGoalControlClaimClient(transport: Pick<Transport, "send" | "onMessage">) {
  let disposed = false;
  const pending = new Map<string, (accepted: boolean) => void>();
  transport.onMessage((message) => {
    if (
      !message ||
      typeof message !== "object" ||
      "method" in message ||
      typeof message.id !== "string"
    )
      return;
    pending.get(message.id)?.(!message.error && message.result === true);
  });
  const claim: ClaimGoalControl = (input) =>
    new Promise((resolve) => {
      const remaining = input.expiresAtMs - Date.now();
      if (disposed || remaining <= 0 || pending.size >= 128) return resolve(false);
      const id = `goal-control-claim-${randomUUID()}`;
      const done = (accepted: boolean) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        resolve(accepted);
      };
      const timer = setTimeout(() => done(false), remaining);
      pending.set(id, done);
      try {
        transport.send({
          jsonrpc: "2.0",
          id,
          method: "desktop/goalControlClaim",
          params: { ...input },
        });
      } catch {
        done(false);
      }
    });
  return {
    claim,
    dispose() {
      disposed = true;
      for (const done of pending.values()) done(false);
    },
  };
}
