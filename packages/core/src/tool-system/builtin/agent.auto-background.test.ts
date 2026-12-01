/**
 * 4.1 — a synchronous Agent(...) that runs past the auto-background threshold
 * is DETACHED into the background (not killed), so the main turn isn't blocked
 * for up to 30min. The agent keeps running on the same signal; when it
 * finishes, its result arrives via the notification queue (like an explicit
 * run_in_background agent). User-confirmed semantics: "转后台 + 立即回结果提示,
 * 下轮接".
 *
 * Threshold is overridden to a few ms via CODE_SHELL_AGENT_BG_MS so the test
 * doesn't wait the real 120s.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { agentTool } from "./agent.js";
import type { SubAgentSpawner, ToolContext, ToolRunYieldReason } from "../context.js";
import { asyncAgentRegistry } from "./agent-registry.js";
import { notificationQueue } from "./agent-notifications.js";
import type { TokenUsage } from "../../types.js";

function makeCtx(
  spawnText: (req: { agentId: string; prompt: string }) => Promise<string>,
  sessionId = "s-test",
  onEvent?: (e: { type: string; agentId?: string; error?: string }) => void,
  usage?: TokenUsage,
  recordBilledUsage?: (usage: TokenUsage) => void,
): ToolContext {
  const spawner: SubAgentSpawner = {
    // Wrap the text-returning mock into spawn()'s { text, sessionId } shape.
    spawn: async (req) => ({
      text: await spawnText(req),
      sessionId: req.resumeSessionId ?? req.agentId,
      usage: usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    }),
    parentStream: onEvent ? (e) => onEvent(e as never) : () => {},
    describe: () => ({ cwd: "/tmp", permissionMode: "acceptEdits" }),
  };
  const yields = new Set<ToolRunYieldReason>();
  return {
    subAgentSpawner: spawner,
    sessionId,
    recordBilledUsage,
    runYield: {
      request: (reason) => {
        yields.add(reason);
      },
      peek: (reason) => yields.has(reason),
      consume: (reason) => yields.delete(reason),
    },
  } as ToolContext;
}

beforeEach(() => {
  asyncAgentRegistry.reset();
  notificationQueue.reset();
  process.env.CODE_SHELL_AGENT_BG_MS = "30"; // tiny threshold for the test
});
afterEach(() => {
  asyncAgentRegistry.reset();
  notificationQueue.reset();
  delete process.env.CODE_SHELL_AGENT_BG_MS;
});

async function until(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error("until() timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("synchronous Agent auto-backgrounds past the threshold", () => {
  it("a slow sync agent returns a 'moved to background' handle, not a blocked wait", async () => {
    // Spawn takes 200ms > 30ms threshold → should auto-background.
    const ctx = makeCtx(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return "slow result";
    });

    const started = Date.now();
    const out = (await agentTool({ description: "long task", prompt: "p" }, ctx)) as string;
    const elapsed = Date.now() - started;

    // Returned quickly (around the threshold), NOT after the full 200ms.
    expect(elapsed).toBeLessThan(150);
    expect(out).toMatch(/background/i);
    expect(out).toMatch(/agent_id|notified/i);

    // The agent is now tracked as a running background agent.
    expect(asyncAgentRegistry.hasRunningForSession("s-test")).toBe(true);
    expect(ctx.runYield?.peek("background_notification")).toBe(true);

    // When it finishes, the result lands in the notification queue.
    await until(() => notificationQueue.getSnapshot("s-test").length > 0);
    const notif = notificationQueue.getSnapshot("s-test")[0];
    expect(notif.status).toBe("completed");
    expect(notif.finalText).toBe("slow result");
    expect(out).toContain(`AgentSendInput(agent_id="${notif.agentId}"`);
  });

  it("reports an auto-backgrounded child's usage once without emitting duplicate usage UI", async () => {
    const billed: TokenUsage[] = [];
    const events: Array<{ type: string }> = [];
    const usage = {
      promptTokens: 80,
      completionTokens: 20,
      totalTokens: 100,
      cacheReadTokens: 40,
      cacheCreationTokens: 10,
    };
    const ctx = makeCtx(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return "slow result";
      },
      "s-test",
      (event) => events.push(event),
      usage,
      (childUsage) => billed.push(childUsage),
    );

    await agentTool({ description: "long task", prompt: "p" }, ctx);
    await until(() => billed.length === 1);

    expect(billed).toEqual([usage]);
    expect(events.filter((event) => event.type === "usage_update")).toHaveLength(0);
  });

  it("a fast sync agent (under threshold) returns its continuation handle and text inline", async () => {
    const ctx = makeCtx(async () => "quick result");
    const out = await agentTool({ description: "d", prompt: "p" }, ctx);
    expect(out).toMatch(/^agent_id: [A-Za-z0-9_-]+\b/m);
    expect(out).toContain("AgentSendInput");
    expect(out.endsWith("\n\nquick result")).toBe(true);
    // No background agent left running; no notification needed.
    expect(asyncAgentRegistry.hasRunningForSession("s-test")).toBe(false);
    expect(notificationQueue.getSnapshot("s-test")).toHaveLength(0);
    expect(ctx.runYield?.peek("background_notification")).toBe(false);
  });

  it("marks an explicitly detached Agent as waiting for its eventual result", async () => {
    let finish!: (text: string) => void;
    const completion = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const ctx = makeCtx(() => completion);
    try {
      const out = await agentTool({ prompt: "p", run_in_background: true }, ctx);
      expect(out).toContain("Async agent launched successfully");
      expect(out).toContain("AgentSendInput");
      expect(ctx.runYield?.peek("background_notification")).toBe(true);
      expect(notificationQueue.getSnapshot("s-test")).toHaveLength(0);
    } finally {
      finish("verified final result");
      await until(() => notificationQueue.getSnapshot("s-test").length > 0);
    }
    expect(notificationQueue.getSnapshot("s-test")[0]?.finalText).toBe("verified final result");
  });

  it("does not request a background wait when a foreground Agent fails inline", async () => {
    const ctx = makeCtx(async () => {
      throw new Error("spawn failed");
    });
    expect(await agentTool({ prompt: "p" }, ctx)).toContain("spawn failed");
    expect(ctx.runYield?.peek("background_notification")).toBe(false);
  });

  it("emits a UI agent_end marker when an auto-backgrounded agent later completes", async () => {
    // Regression (session s-mq0xsmes-e17c5a11): a sync agent that auto-backgrounded
    // emitted agent_start (so the UI card showed 'working') but, because the
    // handoff path bypassed runSubAgent's agent_end, the card never resolved —
    // it hung 'working' forever. The handoff completion must still emit agent_end.
    const events: Array<{ type: string; agentId?: string; error?: string }> = [];
    const ctx = makeCtx(
      async () => {
        await new Promise((r) => setTimeout(r, 200));
        return "slow result";
      },
      "s-test",
      (e) => events.push(e),
    );

    await agentTool({ description: "long task", prompt: "p" }, ctx);

    // agent_start fired up front (card → working).
    expect(events.some((e) => e.type === "agent_start")).toBe(true);
    // After the background run completes, agent_end must arrive (card → done).
    await until(() => events.some((e) => e.type === "agent_end"));
    const end = events.find((e) => e.type === "agent_end")!;
    expect(end.error).toBeUndefined();
  });

  it("emits a UI agent_end{error} marker when an auto-backgrounded agent later fails", async () => {
    const events: Array<{ type: string; agentId?: string; error?: string }> = [];
    const ctx = makeCtx(
      async () => {
        await new Promise((r) => setTimeout(r, 200));
        throw new Error("late boom");
      },
      "s-test",
      (e) => events.push(e),
    );

    await agentTool({ description: "d", prompt: "p" }, ctx);
    await until(() => events.some((e) => e.type === "agent_end"));
    const end = events.find((e) => e.type === "agent_end")!;
    expect(end.error).toContain("late boom");
  });

  it("an auto-backgrounded agent that later fails enqueues a failed notification", async () => {
    const ctx = makeCtx(async () => {
      await new Promise((r) => setTimeout(r, 200));
      throw new Error("late boom");
    });
    const out = (await agentTool({ description: "d", prompt: "p" }, ctx)) as string;
    expect(out).toMatch(/background/i);
    await until(() => notificationQueue.getSnapshot("s-test").length > 0);
    const notif = notificationQueue.getSnapshot("s-test")[0];
    expect(notif.status).toBe("failed");
    expect(notif.error).toContain("late boom");
  });

  it("emits agent_backgrounded when a sync agent hands off (so the UI can show 转后台·运行中)", async () => {
    // A (feature): the handoff moment must tell the UI "this agent is now
    // running in the background", distinct from agent_start (foreground) and
    // agent_end (done). Without it, turn_complete's cleanSweep marks the still-
    // running agent done and the card collapses / shows no "running".
    const events: Array<{ type: string; agentId?: string }> = [];
    const ctx = makeCtx(
      async () => {
        await new Promise((r) => setTimeout(r, 200));
        return "slow result";
      },
      "s-test",
      (e) => events.push(e),
    );

    await agentTool({ description: "long task", prompt: "p" }, ctx);

    const bg = events.find((e) => e.type === "agent_backgrounded");
    expect(bg).toBeDefined();
    expect(bg!.agentId).toBeTruthy();
    // Ordering: agent_start (foreground working) → agent_backgrounded (handoff).
    const iStart = events.findIndex((e) => e.type === "agent_start");
    const iBg = events.findIndex((e) => e.type === "agent_backgrounded");
    expect(iStart).toBeGreaterThanOrEqual(0);
    expect(iBg).toBeGreaterThan(iStart);
  });
});
