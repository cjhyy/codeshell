import { test, expect } from "bun:test";
import {
  user,
  delta,
  tool,
  result,
  done,
  type Frame,
} from "../../../scripts/session-items-fixture";
import { mount, props } from "../test-utils/v3Host.fixture";
const start = user("question", "automation:7:hash");
const agent: Frame = { type: "agent_start", agentId: "nested", description: "investigate" };
const asked = 1_700_000_000_000;
test("the selected Session, user, steer and final reply appear once, with original timing", async () => {
  const f = await mount({
    s: [
      { ...start, timestamp: asked },
      { type: "steer_injected", id: "q1", text: "change direction" },
      delta("answer"),
      done("answer", { timestamp: asked + 4000, completedAt: asked + 4000 }),
    ],
  });
  expect(f.client.current!.state.session?.sessionId).toBe("s");
  expect(f.times("question")).toBe(1);
  expect(f.times("answer")).toBe(1);
  expect(f.text()).toContain("change direction");
  expect(f.client.current!.state.items).toContainEqual(
    expect.objectContaining({ itemId: "q1", steer: true }),
  );
  expect(f.client.current!.state.turns[0]).toMatchObject({
    startedAt: asked,
    completedAt: asked + 4000,
  });
});
test("an interrupted turn folds with the original command timing on reopen", async () => {
  const f = await mount({
    s: [
      start,
      { ...tool("tc", "commandExecution", { command: "ls" }), timestamp: asked + 2000 },
      { ...result("tc", "out"), timestamp: asked + 5000 },
      done("", { reason: "aborted_streaming" }),
    ],
  });
  await f.select("s");
  expect(props(f.find("data-turn-id")[0])["data-turn-status"]).toBe("interrupted");
  expect(props(f.find("data-process")[0])["aria-expanded"]).toBe(false);
  await f.click("data-process");
  expect(f.text()).toContain("ls");
  expect(f.client.current!.state.items.find((i) => i.itemId === "tc")).toMatchObject({
    startedAt: asked + 2000,
    completedAt: asked + 5000,
  });
});
test("missing clocks and empty history stay absent", async () => {
  const f = await mount({ s: [], noClock: [start, delta("reply"), done("reply")] });
  expect(f.find("data-turn-id")).toHaveLength(0);
  await f.select("noClock");
  for (const item of f.client.current!.state.items) {
    expect(item.startedAt).toBeUndefined();
    expect(item.completedAt).toBeUndefined();
  }
  expect(f.text()).toContain("reply");
});
test("transferred context stays a separate boundary", async () => {
  const f = await mount({
    s: [
      {
        type: "context_transfer",
        summary: "portable background",
        sourceSessionId: "source",
        sourceEventCount: 12,
        estimatedTokens: 1500,
      },
    ],
  });
  expect(f.find("data-item-type", "agentMessage")).toHaveLength(0);
  expect(f.client.current!.state.items).toMatchObject([
    {
      type: "contextCompaction",
      boundary: "transfer",
      sourceSessionId: "source",
      transferSummary: { text: "portable background" },
    },
  ]);
});
test("subagent state comes from live and terminal items, never inferred from a read", async () => {
  for (const ending of [{ text: "finished" }, { error: "interrupted" }]) {
    const f = await mount({ s: [start, agent] });
    const child = () => f.client.current!.state.items.find((i) => i.type === "subAgent");
    expect(child()?.status).toBe("inProgress");
    await f.act(() =>
      f.append("s", [{ type: "agent_end", agentId: "nested", ...ending }, done("")]),
    );
    expect(child()?.status).toBe(ending.error ? "failed" : "completed");
    expect(JSON.stringify(child())).toContain(ending.text ?? ending.error);
  }
});
test("one turn snapshot follows the final answer", async () => {
  const f = await mount({
    s: [
      start,
      delta("summary"),
      done("summary"),
      {
        type: "turn_diff",
        turnId: "run",
        cwd: "/repo",
        trackedPaths: ["/repo/a.ts"],
        toolCallIds: ["edit"],
        complete: true,
        omissions: [],
        files: [{ path: "/repo/a.ts", status: "modified", added: 1, removed: 1, diff: "-a\n+b" }],
      },
    ],
  });
  expect(f.find("data-item-type").map((n) => props(n)["data-item-type"])).toEqual([
    "userMessage",
    "agentMessage",
    "fileChange",
  ]);
});
