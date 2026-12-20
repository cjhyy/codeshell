/**
 * §13.12: each kind of background work reports a start that names its
 * launching tool call, and its completion folds back into that same item,
 * in the turn that launched it, even when it finishes during a later turn.
 * The events below come from the real producers, not from hand-written frames.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundShellManager } from "../../runtime/background-shell.js";
import {
  applyFoldOps,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listTurns,
  type FoldSnapshot,
} from "../../session/item-fold/index.js";
import type { FoldEvent } from "../../session/item-fold/events.js";
import type { StreamEvent } from "../../types.js";
import type { SubAgentSpawner, ToolContext } from "../context.js";
import { ToolRegistry } from "../registry.js";
import { createFakeToolContext } from "../testing/tool-registry-harness.js";
import { agentTool } from "./agent.js";
import { asyncAgentRegistry } from "./agent-registry.js";
import {
  notificationEnvelopeToLegacyStreamEvent,
  notificationItemToStreamEvent,
  notificationQueue,
} from "./agent-notifications.js";
import { backgroundJobRegistry } from "./background-jobs.js";
import { bashTool } from "./bash.js";
import {
  __setVideoPollingLimitsForTests,
  __setVideoProviderForTests,
  generateVideoTool,
} from "./generate-video.js";
import { FakeVideoProvider } from "./video-providers.js";

const SESSION = "s-work-events";
const R1 = "run-1";
const R2 = "run-2";
const CLIENT = "client-1";
const shells = new BackgroundShellManager();
let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "work-events-"));
  notificationQueue.reset();
  backgroundJobRegistry.reset();
  asyncAgentRegistry.reset();
});
afterEach(async () => {
  await shells.killAll();
  shells._clear();
  __setVideoProviderForTests(null);
  __setVideoPollingLimitsForTests(null);
  notificationQueue.reset();
  backgroundJobRegistry.reset();
  asyncAgentRegistry.reset();
  rmSync(workspace, { recursive: true, force: true });
});

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("until() timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function fold(events: FoldEvent[]): FoldSnapshot {
  const state = createFoldState("session-1");
  const snapshot = createFoldSnapshot();
  events.forEach((event, index) => {
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: index + 1 }));
  });
  return snapshot;
}

/** One launching turn, then a later turn during which the completion lands. */
function acrossTurns(
  callId: string,
  toolName: string,
  presentation: string | undefined,
  launched: StreamEvent[],
  completion: StreamEvent[],
) {
  const tag = (runId: string) => (event: StreamEvent) => ({ ...event, runId }) as FoldEvent;
  return fold([
    { type: "session_started", sessionId: "session-1", promptTokens: 0, runId: R1 },
    { type: "session_user_message", text: "go", clientMessageId: CLIENT, runId: R1 } as FoldEvent,
    {
      type: "tool_use_start",
      toolCall: { id: callId, toolName, args: {}, ...(presentation ? { presentation } : {}) },
      runId: R1,
    } as FoldEvent,
    ...launched.map(tag(R1)),
    {
      type: "tool_result",
      result: { id: callId, toolName, result: "launched" },
      runId: R1,
    } as FoldEvent,
    { type: "turn_complete", reason: "completed", runId: R1 } as FoldEvent,
    { type: "session_started", sessionId: "session-1", promptTokens: 0, runId: R2 },
    ...completion.map(tag(R2)),
    { type: "turn_complete", reason: "completed", runId: R2 } as FoldEvent,
  ]);
}

const outline = (snapshot: FoldSnapshot) =>
  listTurns(snapshot).map((turn) => [
    turn.turnId,
    turn.items.map((item) => `${item.type}:${item.itemId}:${item.status}`),
  ]);

const item = (snapshot: FoldSnapshot, turnId: string, itemId: string) =>
  snapshot.items[turnId]?.[itemId] as Record<string, unknown> | undefined;

function completions(): StreamEvent[] {
  return notificationQueue
    .drainAll(SESSION)
    .map((envelope) => notificationEnvelopeToLegacyStreamEvent(envelope))
    .filter((event): event is StreamEvent => event !== undefined);
}

describe("background work binds to its launching call by id", () => {
  test("a background command is its own commandExecution, settled in the launching turn", async () => {
    const events: StreamEvent[] = [];
    const ctx = createFakeToolContext(new ToolRegistry(), {
      sessionId: SESSION,
      overrides: {
        backgroundShells: shells,
        allowBackgroundShells: true,
        cwd: workspace,
        toolCallId: "call-shell",
        originClientMessageId: CLIENT,
        streamCallback: (event: StreamEvent) => events.push(event),
      },
    });
    const result = await bashTool(
      { command: "exit 3", run_in_background: true, background_behavior: "continue" },
      ctx,
    );
    const text = typeof result === "string" ? result : result.ok ? result.result : result.error;
    const shellId = /^shell_id: (\S+)$/m.exec(text ?? "")?.[1];
    expect(shellId).toBeDefined();
    expect(events).toEqual([
      expect.objectContaining({
        type: "background_work_started",
        workId: shellId,
        toolCallId: "call-shell",
        workKind: "shell",
        background: true,
        originClientMessageId: CLIENT,
      }),
    ]);
    await until(() => notificationQueue.getSnapshot(SESSION).length > 0);
    const done = completions();
    expect(done).toEqual([
      expect.objectContaining({ agentId: shellId, originClientMessageId: CLIENT, exitCode: 3 }),
    ]);
    const snapshot = acrossTurns("call-shell", "Bash", "commandExecution", events, done);
    expect(outline(snapshot)).toEqual([
      [R1, ["userMessage:client-1:completed", "commandExecution:call-shell:failed"]],
      [R2, []],
    ]);
    expect(item(snapshot, R1, "call-shell")).toMatchObject({ workId: shellId, background: true });
  });

  test("a video job reports under its registry id and settles the launching toolCall", async () => {
    __setVideoProviderForTests(new FakeVideoProvider({ succeedAfterPolls: 1, bytes: "MP4DATA" }));
    const events: StreamEvent[] = [];
    const ctx = {
      cwd: workspace,
      sessionId: SESSION,
      toolCallId: "call-video",
      originClientMessageId: CLIENT,
      streamCallback: (event: StreamEvent) => events.push(event),
    } as unknown as ToolContext;
    await generateVideoTool({ prompt: "placeholder clip", pollIntervalMs: 10 }, ctx);
    const [job] = backgroundJobRegistry.listForSession(SESSION);
    expect(events).toEqual([
      expect.objectContaining({
        type: "background_work_started",
        workId: job!.jobId,
        toolCallId: "call-video",
        workKind: "video",
        background: true,
      }),
    ]);
    await until(() => notificationQueue.getSnapshot(SESSION).length > 0);
    const done = completions();
    expect(done).toEqual([
      expect.objectContaining({
        agentId: job!.jobId,
        workKind: "video",
        status: "completed",
        originClientMessageId: CLIENT,
      }),
    ]);
    const snapshot = acrossTurns("call-video", "GenerateVideo", undefined, events, done);
    expect(outline(snapshot)).toEqual([
      [R1, ["userMessage:client-1:completed", "toolCall:call-video:completed"]],
      [R2, []],
    ]);
  });

  test("a background native agent names its launching call, so the call folds into the card", async () => {
    const events: StreamEvent[] = [];
    let finish!: (text: string) => void;
    const spawner: SubAgentSpawner = {
      spawn: async (req) => ({
        text: await new Promise<string>((resolve) => {
          finish = resolve;
        }),
        sessionId: req.agentId,
      }),
      parentStream: (event) => events.push(event),
      describe: () => ({ cwd: workspace, permissionMode: "acceptEdits" }),
    };
    const ctx = {
      subAgentSpawner: spawner,
      sessionId: SESSION,
      toolCallId: "call-agent",
      originClientMessageId: CLIENT,
      runYield: { request: () => {}, peek: () => false, consume: () => false },
    } as unknown as ToolContext;
    await agentTool({ description: "placeholder", prompt: "p", run_in_background: true }, ctx);
    await until(() => events.some((event) => event.type === "agent_start"));
    const start = events.find((event) => event.type === "agent_start");
    expect(start).toMatchObject({ toolCallId: "call-agent" });
    const agentId = (start as { agentId: string }).agentId;
    finish("placeholder result");
    await until(() => notificationQueue.getSnapshot(SESSION).length > 0);
    const launched = events.splice(0);
    const snapshot = acrossTurns("call-agent", "Agent", undefined, launched, completions());
    expect(outline(snapshot)[0]).toEqual([
      R1,
      ["userMessage:client-1:completed", `subAgent:${agentId}:completed`],
    ]);
  });
});

describe("worktree metadata on a completion", () => {
  test("a valid worktree reaches the journal event; a malformed one is dropped", () => {
    const base = {
      agentId: "cc-fixture",
      description: "placeholder",
      status: "completed" as const,
      workKind: "cc" as const,
      enqueuedAt: 1,
    };
    const worktree = {
      path: "/placeholder/wt",
      branch: "worktree/x",
      disposition: "kept" as const,
    };
    expect(notificationQueue.enqueue({ ...base, worktree }, SESSION)).toBeDefined();
    const malformed = { path: "", disposition: "gone" } as never;
    expect(
      notificationQueue.enqueue({ ...base, agentId: "cc-bad", worktree: malformed }, SESSION),
    ).toBeDefined();
    const events = completions();
    expect(events.map((event) => (event as { agentId: string }).agentId)).toEqual([
      "cc-fixture",
      "cc-bad",
    ]);
    expect(events[0]).toMatchObject({ worktree });
    expect(events[1]).not.toHaveProperty("worktree");
    expect(notificationItemToStreamEvent({ ...base, worktree })).toMatchObject({ worktree });
  });
});
