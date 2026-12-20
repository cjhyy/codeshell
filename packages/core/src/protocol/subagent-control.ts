import { randomUUID } from "node:crypto";
import { asyncAgentRegistry, type AsyncAgentEntry } from "../tool-system/builtin/agent-registry.js";
import { createErrorResponse, createResponse, ErrorCodes, type RpcRequest } from "./types.js";
import type { Transport } from "./transport.js";

// A fresh receipt belongs to this registry entry in this worker process. Consume it
// synchronously so a duplicate click, lost reply or replacement cannot apply twice.
const attempts = new WeakMap<AsyncAgentEntry, string>();

const consumed = new Set<() => void>();
function guideAvailable(entry: AsyncAgentEntry) {
  return Boolean(
    entry.liveControl &&
    entry.writerLease &&
    !["closing", "terminal"].includes(entry.liveControl.getState()) &&
    asyncAgentRegistry.acceptsDirection(entry.agentId),
  );
}

/** One snapshot per root, including nested children. The child id addresses a
 * command, the agent id addresses its item in the parent journal. */
export function observeSubagentControls(send: (value: Record<string, unknown>) => void) {
  let previous = new Map<string, string>();
  const publish = () => {
    const entries = asyncAgentRegistry.getSnapshot();
    const parents = new Map(entries.map((e) => [e.childSessionId, e.sessionId]));
    const groups = new Map<string, import("./session-v3.js").SessionSubagentControl[]>();
    for (const entry of entries) {
      const { sessionId, childSessionId, agentId } = entry;
      if (!sessionId || !childSessionId || entry.status !== "running") continue;
      let root = sessionId;
      const seen = new Set<string>();
      while (parents.get(root) && !seen.has(root)) {
        seen.add(root);
        root = parents.get(root)!;
      }
      if (seen.has(root)) continue;
      let attempt = attempts.get(entry);
      if (!attempt) attempts.set(entry, (attempt = randomUUID()));
      const controls = groups.get(root) ?? [];
      controls.push({
        itemId: agentId,
        parentSessionId: sessionId,
        childSessionId,
        attempt,
        canStop: true,
        canGuide: guideAvailable(entry),
      });
      groups.set(root, controls);
    }
    const next = new Map<string, string>();
    for (const [sessionId, subagents] of groups) {
      const key = JSON.stringify(subagents);
      if (key !== previous.get(sessionId)) send({ sessionId, subagents });
      next.set(sessionId, key);
    }
    for (const sessionId of previous.keys())
      if (!next.has(sessionId)) send({ sessionId, subagents: [] });
    previous = next;
  };
  consumed.add(publish);
  const off = asyncAgentRegistry.subscribe(publish);
  publish();
  return () => {
    off();
    consumed.delete(publish);
  };
}

export async function handleSubagentControl(req: RpcRequest, transport: Pick<Transport, "send">) {
  const { sessionId, childSessionId, action, attempt, prompt } = req.params ?? {};
  const validTarget = (id: unknown): id is string =>
    typeof id === "string" &&
    id !== "." &&
    !id.includes("..") &&
    /^[a-zA-Z0-9_.-]{1,128}$/.test(id);
  const validAction =
    typeof attempt === "string" &&
    attempt.length === 36 &&
    ((action === "stop" && prompt === undefined) ||
      (action === "guide" &&
        typeof prompt === "string" &&
        prompt.length <= 8000 &&
        prompt.trim().length > 0));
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
  let status: "stale" | "queued" | "stopping" = "stale";
  if (entry && attempts.get(entry) === attempt) {
    attempts.delete(entry);
    if (action === "guide") for (const publish of consumed) publish();
    if (action === "stop") {
      if (asyncAgentRegistry.cancel(entry.agentId)) status = "stopping";
    } else if (guideAvailable(entry) && typeof prompt === "string") {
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
