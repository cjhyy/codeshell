import { beforeEach, afterEach, expect, test } from "bun:test";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import {
  buildAgentDirectionMessage,
  type DirectionEnvelopeDraft,
  notificationQueue,
} from "../tool-system/builtin/agent-notifications.js";
import type { SessionSubagentControl } from "./session-v3.js";
import { observeSubagentControls, handleSubagentControl } from "./subagent-control.js";
import type { RpcResponse } from "./types.js";

const source = "mobile-test-source";
const child = "mobile-test-child";
const routed: DirectionEnvelopeDraft[] = [];
let stops = 0;
let currentControls: SessionSubagentControl[] = [];
const active = (id = child) => currentControls.find((c) => c.childSessionId === id);
beforeEach(() => {
  currentControls = [];
  return observeSubagentControls((value) => {
    if (value.sessionId === source) currentControls = value.subagents as SessionSubagentControl[];
  });
});
function register(agentId = "runtime-agent", childId = child) {
  asyncAgentRegistry.register({
    agentId,
    sessionId: source,
    childSessionId: childId,
    description: "Reading notes",
    startedAt: 12,
    status: "running",
    abort: () => {
      stops++;
    },
  });
  const generation = asyncAgentRegistry.get(agentId)!.runtimeGeneration!;
  const lease = asyncAgentRegistry.acquireWriterLease(childId, generation, "only-inside-worker")!;
  expect(
    asyncAgentRegistry.bindLiveControl(
      agentId,
      {
        childSessionId: childId,
        runtimeGeneration: generation,
        getState: () => "safe-point",
        routeDirection: (draft) => {
          routed.push(draft);
          const envelope = notificationQueue.enqueue(draft);
          if (!envelope || envelope.kind !== "direction")
            throw new Error("Direction failed validation");
          expect(buildAgentDirectionMessage([envelope])).toContain('source="user"');
          return {
            status: "queued",
            acceptedAt: 10,
            target: draft.to,
            sequence: 1,
            envelopeId: envelope.id,
          };
        },
      },
      lease,
    ),
  ).toBe(true);
}
async function request(action: string, extra: Record<string, unknown> = {}) {
  let response: RpcResponse | undefined;
  await handleSubagentControl(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "agent/subagentControl",
      params: { sessionId: source, childSessionId: child, action, ...extra },
    },
    {
      send: (value) => {
        response = value as RpcResponse;
      },
    },
  );
  return response as {
    result?: { status?: string };
    error?: unknown;
  };
}
afterEach(() => {
  asyncAgentRegistry.reset();
  stops = 0;
  routed.length = 0;
});
test("publishes one child, queues a user direction only once and stops only the inspected attempt", async () => {
  register();
  expect((await request("inspect")).error).toBeDefined();
  const control = active()!;
  expect(control.canGuide).toBe(true);
  expect(JSON.stringify(control)).not.toContain("only-inside-worker");
  expect((await request("guide", { attempt: control.attempt, prompt: "   " })).error).toBeDefined();
  const guide = { attempt: control.attempt, prompt: "Summarize chapter two" };
  const replies = await Promise.all([request("guide", guide), request("guide", guide)]);
  expect(replies.map((r) => r.result?.status).sort()).toEqual(["queued", "stale"]);
  expect(routed).toHaveLength(1);
  expect(routed[0]).toMatchObject({
    from: { sessionId: source, authority: "user" },
    to: { sessionId: child },
    delivery: "next-safe-point",
    payload: { origin: "user_direction", prompt: guide.prompt },
  });
  const next = active()!;
  expect(next).toMatchObject({
    itemId: "runtime-agent",
    parentSessionId: source,
    childSessionId: child,
    canStop: true,
  });
  expect(next.attempt).not.toBe(control.attempt);
  expect((await request("stop", { attempt: control.attempt })).result?.status).toBe("stale");
  expect(
    (await request("stop", { attempt: next.attempt, sessionId: "another-parent" })).result?.status,
  ).toBe("stale");
  expect((await request("stop", { attempt: next.attempt })).result?.status).toBe("stopping");
  expect(stops).toBe(1);
  expect(active()).toBeUndefined();
  asyncAgentRegistry.reset();
  register();
  expect(
    (await request("guide", { attempt: next.attempt, prompt: "Late reply" })).result?.status,
  ).toBe("stale");
  expect(routed).toHaveLength(1);
});

test("a sibling cannot consume the selected child's attempt or receive its direction or stop", async () => {
  register();
  register("other-runtime", "sibling");
  const sibling = { childSessionId: "sibling" };
  const other = active("sibling")!;
  const { attempt } = active()!;
  expect((await request("stop", { ...sibling, attempt })).result?.status).toBe("stale");
  expect((await request("guide", { attempt, prompt: "Continue" })).result?.status).toBe("queued");
  expect(routed.map((d) => d.to.sessionId)).toEqual([child]);
  const current = active()!;
  expect((await request("stop", current)).result?.status).toBe("stopping");
  expect((await request("stop", current)).result?.status).toBe("stale");
  expect(stops).toBe(1);
  expect(active("sibling")).toEqual(other);
});
