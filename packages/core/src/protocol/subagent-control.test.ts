import { afterEach, expect, test } from "bun:test";
import { asyncAgentRegistry } from "../tool-system/builtin/agent-registry.js";
import {
  buildAgentDirectionMessage,
  type DirectionEnvelopeDraft,
  notificationQueue,
} from "../tool-system/builtin/agent-notifications.js";
import { handleSubagentControl } from "./subagent-control.js";
import type { RpcResponse } from "./types.js";

const source = "mobile-test-source";
const child = "mobile-test-child";
const routed: DirectionEnvelopeDraft[] = [];
let stops = 0;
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
    result?: { control?: { attempt: string; canGuide: boolean } | null; status?: string };
    error?: unknown;
  };
}
afterEach(() => {
  asyncAgentRegistry.reset();
  stops = 0;
  routed.length = 0;
});
test("inspects one child, queues a user direction only once and stops only the inspected attempt", async () => {
  register();
  expect((await request("inspect", { sessionId: "another-parent" })).result?.control).toBeNull();
  const control = (await request("inspect")).result!.control!;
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
  const next = (await request("inspect")).result!.control!;
  expect(
    (await request("stop", { attempt: next.attempt, sessionId: "another-parent" })).result?.status,
  ).toBe("stale");
  expect((await request("stop", { attempt: next.attempt })).result?.status).toBe("stopping");
  expect(stops).toBe(1);
  expect((await request("inspect")).result?.control).toBeNull();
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
  const other = (await request("inspect", sibling)).result!.control!;
  const { attempt } = (await request("inspect")).result!.control!;
  expect((await request("stop", { ...sibling, attempt })).result?.status).toBe("stale");
  expect((await request("guide", { attempt, prompt: "Continue" })).result?.status).toBe("queued");
  expect(routed.map((d) => d.to.sessionId)).toEqual([child]);
  const current = (await request("inspect")).result!.control!;
  expect((await request("stop", current)).result?.status).toBe("stopping");
  expect((await request("stop", current)).result?.status).toBe("stale");
  expect(stops).toBe(1);
  expect((await request("inspect", sibling)).result?.control).toEqual(other);
});
