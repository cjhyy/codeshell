import { randomUUID } from "node:crypto";
import type { Transport } from "./transport.js";
import type { RpcRequest } from "./types.js";

type Claim = {
  token: string;
  expiresAtMs: number;
  requestId: RpcRequest["id"];
  method: string;
  sessionId: string;
};

export type ClaimGoalControl = (claim: Claim) => Promise<boolean>;

/** The Host must accept the exact request before Core enters any Goal mutation. */
export async function admitGoalControl(req: RpcRequest, claim: ClaimGoalControl | undefined) {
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
    return;
  const { token, expiresAtMs } = goalControlAdmission as Partial<Claim>;
  const now = Date.now();
  if (
    typeof token !== "string" ||
    !/^[a-f0-9-]{36}$/.test(token) ||
    typeof expiresAtMs !== "number" ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= now ||
    expiresAtMs - now > 30_000
  )
    return;
  if (
    (await claim({ token, expiresAtMs, requestId: req.id, method, sessionId })) &&
    Date.now() < expiresAtMs
  ) {
    return { ...req, method, params } satisfies RpcRequest;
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
