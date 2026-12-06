import { describe, test, expect } from "bun:test";
import { StreamingToolQueue } from "./streaming-tool-queue.js";
import type { ToolExecutor } from "../tool-system/executor.js";
import type { ToolCall, ToolResult } from "../types.js";

// A fake executor that lets each test decide how a given tool call behaves:
// resolve to a ToolResult, or REJECT (mirrors permission.handleAsk throwing
// outside executeSingle's try/catch). isConcurrencySafe is configurable so we
// can exercise both the "started immediately" and "unsafe queue" paths.
function fakeExecutor(opts: {
  behavior: (call: ToolCall) => Promise<ToolResult>;
  concurrencySafe?: (name: string) => boolean;
  runsAfterCommittedReply?: (name: string) => boolean;
}): ToolExecutor {
  return {
    isConcurrencySafe: (name: string) => opts.concurrencySafe?.(name) ?? false,
    runsAfterCommittedReply: (name: string) => opts.runsAfterCommittedReply?.(name) ?? false,
    executeSingle: (call: ToolCall) => opts.behavior(call),
  } as unknown as ToolExecutor;
}

function call(id: string, toolName = "T"): ToolCall {
  return { id, toolName, args: {} } as unknown as ToolCall;
}

describe("StreamingToolQueue.drain result integrity", () => {
  test("a fast tool settles while its sibling runs, with canonical results in model order", async () => {
    let release!: (result: ToolResult) => void;
    const slow = new Promise<ToolResult>((resolve) => {
      release = resolve;
    });
    const exec = fakeExecutor({
      concurrencySafe: () => true,
      behavior: async (tool) =>
        tool.id === "slow" ? slow : { id: tool.id, toolName: tool.toolName, result: "fast result" },
    });
    let reportedFast!: () => void;
    const fast = new Promise<void>((resolve) => {
      reportedFast = resolve;
    });
    const outcomes: string[] = [];
    const q = new StreamingToolQueue(exec, {
      onSettled: (id, settlement) => {
        outcomes.push(`${id}:${settlement.outcome}`);
        if (id === "fast") reportedFast();
      },
    });
    q.enqueue(call("slow"));
    q.enqueue(call("fast"));
    const pending = q.drain();
    try {
      await fast;
      expect(outcomes).toEqual(["fast:completed"]);
    } finally {
      release({ id: "slow", toolName: "T", result: "slow result" });
    }
    expect((await pending).map((result) => result.id)).toEqual(["slow", "fast"]);
    expect(outcomes).toEqual(["fast:completed", "slow:completed"]);
  });

  test("a rejecting tool does not lose results for the OTHER tools, and yields no undefined", async () => {
    const exec = fakeExecutor({
      concurrencySafe: () => true, // all start immediately
      behavior: async (c) => {
        if (c.id === "b") throw new Error("handleAsk blew up");
        return { id: c.id, toolName: c.toolName, result: `ok-${c.id}` } as ToolResult;
      },
    });
    const q = new StreamingToolQueue(exec);
    q.enqueue(call("a"));
    q.enqueue(call("b")); // this one rejects
    q.enqueue(call("c"));

    const results = await q.drain();

    // Every enqueued call must have a result, in order, with NO undefined holes.
    expect(results.length).toBe(3);
    expect(results.every((r) => r != null)).toBe(true);
    expect(results.map((r) => r.id)).toEqual(["a", "b", "c"]);
    // a and c succeeded
    expect((results[0] as ToolResult).result).toBe("ok-a");
    expect((results[2] as ToolResult).result).toBe("ok-c");
    // b became a synthetic error result rather than vanishing or crashing drain
    expect(results[1].isError).toBe(true);
    expect(String(results[1].error)).toContain("handleAsk blew up");
  });

  test("a rejecting UNSAFE tool still lets later unsafe tools run", async () => {
    const ran: string[] = [];
    const exec = fakeExecutor({
      concurrencySafe: () => false, // all sequential
      behavior: async (c) => {
        ran.push(c.id);
        if (c.id === "x") throw new Error("nope");
        return { id: c.id, toolName: c.toolName, result: `ok-${c.id}` } as ToolResult;
      },
    });
    const q = new StreamingToolQueue(exec);
    q.enqueue(call("x")); // rejects
    q.enqueue(call("y"));

    const results = await q.drain();

    expect(ran).toEqual(["x", "y"]); // y still executed after x threw
    expect(results.map((r) => r.id)).toEqual(["x", "y"]);
    expect(results[0].isError).toBe(true);
    expect((results[1] as ToolResult).result).toBe("ok-y");
  });

  test("a terminal boundary skips later unsafe tools without leaving result holes", async () => {
    const ran: string[] = [];
    let terminalReason: string | undefined;
    const exec = fakeExecutor({
      concurrencySafe: () => false,
      behavior: async (c) => {
        ran.push(c.id);
        if (c.id === "commit") terminalReason = "the reply is already committed";
        return { id: c.id, toolName: c.toolName, result: `ok-${c.id}` } as ToolResult;
      },
    });
    const q = new StreamingToolQueue(exec, {
      pendingUnsafeSkipReason: () => terminalReason,
    });
    q.enqueue(call("commit", "GatewayReply"));
    q.enqueue(call("duplicate", "GatewayReply"));
    q.enqueue(call("side-effect", "Write"));

    const results = await q.drain();

    expect(ran).toEqual(["commit"]);
    expect(results.map((result) => result.id)).toEqual(["commit", "duplicate", "side-effect"]);
    expect(results[0].isError).not.toBe(true);
    expect(results[1]).toMatchObject({
      toolName: "GatewayReply",
      isError: true,
      error: expect.stringContaining("reply is already committed"),
    });
    expect(results[2]).toMatchObject({
      toolName: "Write",
      isError: true,
      error: expect.stringContaining("reply is already committed"),
    });
  });
  test("a tool declaring runsAfterCommittedReply still runs after the reply commits", async () => {
    const ran: string[] = [];
    let terminalReason: string | undefined;
    const exec = fakeExecutor({
      concurrencySafe: () => false,
      runsAfterCommittedReply: (name) => name === "DelegateWork",
      behavior: async (c) => {
        ran.push(c.id);
        if (c.id === "first") terminalReason = "the reply is already committed";
        return { id: c.id, toolName: c.toolName, result: `ok-${c.id}` } as ToolResult;
      },
    });
    const q = new StreamingToolQueue(exec, { pendingUnsafeSkipReason: () => terminalReason });
    q.enqueue(call("first", "DelegateWork"));
    q.enqueue(call("note", "SaveContextNote"));
    q.enqueue(call("second", "DelegateWork"));

    const results = await q.drain();

    expect(ran).toEqual(["first", "second"]);
    expect(results[1]).toMatchObject({ toolName: "SaveContextNote", isError: true });
    expect(results[2].isError).not.toBe(true);
  });
  test("unsafe SaveContextNote then GatewayReply execute sequentially in emission order", async () => {
    const ran: string[] = [];
    const exec = fakeExecutor({
      concurrencySafe: () => false,
      behavior: async (c) => {
        ran.push(c.toolName);
        await new Promise((r) => setTimeout(r, c.toolName === "SaveContextNote" ? 10 : 0));
        return { id: c.id, toolName: c.toolName, result: "ok" } as ToolResult;
      },
    });
    const q = new StreamingToolQueue(exec);
    q.enqueue(call("note", "SaveContextNote"));
    q.enqueue(call("reply", "GatewayReply"));

    const results = await q.drain();

    expect(ran).toEqual(["SaveContextNote", "GatewayReply"]);
    expect(results.map((r) => r.id)).toEqual(["note", "reply"]);
  });
});
