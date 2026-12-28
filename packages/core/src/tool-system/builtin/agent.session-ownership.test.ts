import { afterEach, expect, test } from "bun:test";
import { HookRegistry } from "../../hooks/registry.js";
import { BUILTIN_AGENT_PRESETS } from "../../preset/index.js";
import type { SubAgentSpawner, ToolContext } from "../context.js";
import { ToolExecutor } from "../executor.js";
import { PermissionClassifier } from "../permission.js";
import { ToolRegistry } from "../registry.js";
import { asyncAgentRegistry, MAX_BACKGROUND_AGENTS } from "./agent-registry.js";
import { notificationQueue } from "./agent-notifications.js";

afterEach(() => {
  asyncAgentRegistry.reset();
  notificationQueue.reset();
});

/** One Session's tools, behind the default permission rules. */
function openSession(sessionId: string) {
  const spawner: SubAgentSpawner = {
    spawn: ({ signal }) =>
      new Promise((_resolve, reject) =>
        signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      ),
    parentStream: () => {},
    describe: () => ({ cwd: "/tmp", permissionMode: "default" }),
  };
  const executor = new ToolExecutor(
    new ToolRegistry({ builtinTools: ["Agent", "AgentStatus", "AgentCancel"] }),
    new PermissionClassifier([...BUILTIN_AGENT_PRESETS.general.defaultPermissionRules], "default", {
      requestApproval: async () => ({ approved: false }),
    }),
    new HookRegistry(),
  );
  executor.setContext({ sessionId, subAgentSpawner: spawner, cwd: "/tmp" } as ToolContext);
  let calls = 0;
  const call = async (toolName: string, args: Record<string, unknown>) => {
    const result = await executor.executeSingle({ id: `${sessionId}-${++calls}`, toolName, args });
    return String(result.error ?? result.result);
  };
  const launch = (description: string) =>
    call("Agent", { description, prompt: "work", run_in_background: true });
  const running = () =>
    asyncAgentRegistry.listForSession(sessionId).filter((agent) => agent.status === "running");
  return { call, launch, running };
}

test("a session cannot cancel another session's background agent", async () => {
  const owner = openSession("owner");
  const other = openSession("other");
  await owner.launch("long task");
  const [agent] = owner.running();

  expect(await other.call("AgentCancel", { agent_id: agent!.agentId })).toContain(
    "is not in this session",
  );
  expect(asyncAgentRegistry.get(agent!.agentId)?.status).toBe("running");

  expect(await owner.call("AgentCancel", { agent_id: agent!.agentId })).toContain("cancelled");
  expect(owner.running()).toEqual([]);
});

test("a full limit says whose agents fill it", async () => {
  const busy = openSession("busy");
  const other = openSession("other");
  await other.launch("own task");
  for (let i = 1; i < MAX_BACKGROUND_AGENTS; i++) await busy.launch(`task ${i}`);
  expect(busy.running()).toHaveLength(MAX_BACKGROUND_AGENTS - 1);

  // Nothing of its own to cancel: only waiting or a foreground run can help.
  const outsider = await openSession("outsider").launch("refused");
  expect(outsider).toContain("0 from this session, 6 from other sessions");
  expect(outsider).not.toContain("AgentCancel");

  const mixed = await other.launch("refused");
  expect(mixed).toContain("1 from this session, 5 from other sessions");
  expect(mixed).toContain("AgentCancel");

  await other.call("AgentCancel", { agent_id: other.running()[0]!.agentId });
  expect(await busy.launch("last")).toContain("launched successfully");
});

test("listing every session's agents marks which ones are this session's", async () => {
  const mine = openSession("mine");
  const other = openSession("other");
  await mine.launch("my task");
  await other.launch("their task");
  const line = (text: string, description: string) =>
    text.split("\n").find((row) => row.includes(description));

  const all = await mine.call("AgentStatus", { all: true });
  expect(line(all, "my task")).toContain("this session");
  expect(line(all, "their task")).toContain("other session");
});
