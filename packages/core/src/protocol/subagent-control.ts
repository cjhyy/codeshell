import { randomUUID } from "node:crypto";
import { asyncAgentRegistry, type AsyncAgentEntry } from "../tool-system/builtin/agent-registry.js";
import { createErrorResponse, createResponse, ErrorCodes, type RpcRequest } from "./types.js";
import type { Transport } from "./transport.js";

// A fresh receipt belongs to this registry entry in this worker process. Consume it
// synchronously so a duplicate click, lost reply or replacement cannot apply twice.
const attempts = new WeakMap<AsyncAgentEntry, string>();

export async function handleSubagentControl(req: RpcRequest, transport: Pick<Transport, "send">) {
  const { sessionId, childSessionId, action, attempt, prompt } = req.params ?? {};
  const validTarget = (id: unknown): id is string =>
    typeof id === "string" &&
    id !== "." &&
    !id.includes("..") &&
    /^[a-zA-Z0-9_.-]{1,128}$/.test(id);
  const validAction =
    action === "inspect" ||
    (typeof attempt === "string" &&
      attempt.length === 36 &&
      ((action === "stop" && prompt === undefined) ||
        (action === "guide" &&
          typeof prompt === "string" &&
          prompt.length <= 8000 &&
          prompt.trim().length > 0)));
  if (
    !validTarget(sessionId) ||
    !validTarget(childSessionId) ||
    sessionId === childSessionId ||
    !validAction
  ) {
    transport.send(
      createErrorResponse(req.id, ErrorCodes.InvalidParams, "Invalid subagent control request"),
    );
    return;
  }
  const entry = asyncAgentRegistry
    .listForSession(sessionId)
    .find((item) => item.childSessionId === childSessionId && item.status === "running");
  const canGuide = Boolean(
    entry?.liveControl &&
    entry.writerLease &&
    !["closing", "terminal"].includes(entry.liveControl.getState()),
  );
  if (action === "inspect") {
    if (entry && !attempts.has(entry)) attempts.set(entry, randomUUID());
    transport.send(
      createResponse(req.id, {
        control: entry ? { attempt: attempts.get(entry), canGuide } : null,
      }),
    );
    return;
  }
  let status: "stale" | "queued" | "stopping" = "stale";
  if (entry && attempts.get(entry) === attempt) {
    attempts.delete(entry);
    if (action === "stop") {
      if (asyncAgentRegistry.cancel(entry.agentId)) status = "stopping";
    } else if (canGuide && typeof prompt === "string") {
      const receipt = await asyncAgentRegistry.routeDirection({
        agentId: entry.agentId,
        callerSessionId: sessionId,
        callerIsSubAgent: false,
        source: "user",
        prompt: prompt.trim(),
        delivery: "next-safe-point",
      });
      if (receipt.status !== "rejected") status = "queued";
    }
  }
  transport.send(createResponse(req.id, { status }));
}
