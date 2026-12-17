import { describe, expect, test } from "bun:test";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import { parseUnifiedDiff } from "./diff/parseUnifiedDiff";
import { goalElapsedMs } from "./goalClock";
import {
  INITIAL_STATE,
  applyStreamEvent,
  appendUserMessage,
  appendTurnEndMessage,
  bgCompletionText,
  removePendingSteerMessages,
  type AgentMessage,
  type AssistantMessage,
  type GoalProgressMessage,
  type Message,
  type MessagesReducerState,
  type TurnEndMessage,
} from "./types";

test("tool settlement updates one pending card and leaves its result for canonical delivery", () => {
  const slow = { id: "slow", toolName: "Read", args: {} };
  const fast = { id: "fast", toolName: "Read", args: {} };
  let state = applyStreamEvent(INITIAL_STATE, { type: "tool_use_start", toolCall: slow });
  state = applyStreamEvent(state, { type: "tool_use_start", toolCall: fast });
  state = applyStreamEvent(state, {
    type: "tool_execution_settled",
    toolCallId: fast.id,
    batchId: "batch",
    outcome: "completed",
    elapsedMs: 2,
    settledAt: 10,
  });
  expect(state.messages.filter((item) => item.kind === "tool")).toMatchObject([
    { id: "slow", status: "running" },
    { id: "fast", status: "succeeded", durationMs: 2 },
  ]);
  expect(
    state.messages.find((item) => item.kind === "tool" && item.id === fast.id),
  ).not.toHaveProperty("result");
  state = applyStreamEvent(state, {
    type: "tool_result",
    result: { id: fast.id, toolName: fast.toolName, result: "canonical result" },
  });
  expect(state.messages.find((item) => item.kind === "tool" && item.id === fast.id)).toHaveProperty(
    "result",
    "canonical result",
  );
});

describe("steer_injected → user bubble (引导不打断注入)", () => {
  test("appends the steered text as a user message in the feed", () => {
    const s = applyStreamEvent(INITIAL_STATE, {
      type: "steer_injected",
      text: "顺便也看看收藏页",
    } as StreamEvent);
    const last = s.messages[s.messages.length - 1];
    expect(last.kind).toBe("user");
    expect((last as { text: string }).text).toBe("顺便也看看收藏页");
    // It must NOT open/close an assistant streaming message — steering only
    // adds a user bubble; the running turn keeps its own assistant message.
    expect(s.streamingAssistantId).toBe(INITIAL_STATE.streamingAssistantId);
  });

  test("confirms an optimistic pending steer bubble instead of appending a duplicate", () => {
    const pending = appendUserMessage(INITIAL_STATE, "queued draft", 100, false, true, "q-1", true);
    const s = applyStreamEvent(pending, {
      type: "steer_injected",
      id: "q-1",
      text: "queued draft confirmed",
    } as StreamEvent);
    const users = s.messages.filter((m) => m.kind === "user");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      kind: "user",
      text: "queued draft confirmed",
      injected: true,
      steerId: "q-1",
      pending: false,
    });
  });

  test("matches a Mimi queued bubble by client message id", () => {
    const pending = appendUserMessage(
      INITIAL_STATE,
      "queued Mimi message",
      100,
      false,
      false,
      undefined,
      true,
      "pet-client-1",
    );
    const next = applyStreamEvent(pending, {
      type: "steer_injected",
      id: "pet-client-1",
      text: "queued Mimi message",
    } as StreamEvent);

    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]).toMatchObject({
      kind: "user",
      clientMessageId: "pet-client-1",
      pending: false,
      injected: true,
    });
  });

  test("drops only matching pending steer bubbles when a queued steer is revoked", () => {
    let s = appendUserMessage(INITIAL_STATE, "keep", 1, false, true, "keep", true);
    s = appendUserMessage(s, "drop", 2, false, true, "drop", true);
    s = appendUserMessage(s, "real", 3);

    const next = removePendingSteerMessages(s, ["drop"]);

    expect(next.messages.map((m) => (m.kind === "user" ? m.text : ""))).toEqual(["keep", "real"]);
    expect(next.messages.some((m) => m.kind === "user" && m.steerId === "drop")).toBe(false);
  });
});

describe("appendTurnEndMessage (TODO 2.8)", () => {
  test("appends a turn_end marker with reason + elapsed", () => {
    const s = appendTurnEndMessage(INITIAL_STATE, "stopped", 18_000);
    const last = s.messages[s.messages.length - 1] as TurnEndMessage;
    expect(last.kind).toBe("turn_end");
    expect(last.reason).toBe("stopped");
    expect(last.elapsedMs).toBe(18_000);
  });

  test("replaces a trailing turn_end instead of stacking (double-stop)", () => {
    let s = appendTurnEndMessage(INITIAL_STATE, "stopped", 1000);
    s = appendTurnEndMessage(s, "stopped", 2000);
    const ends = s.messages.filter((m) => m.kind === "turn_end");
    expect(ends).toHaveLength(1);
    expect((ends[0] as TurnEndMessage).elapsedMs).toBe(2000);
  });

  // Interrupt-relay fix: stopping a turn must CLEAR the streaming pointers so
  // the killed turn can't leave a stale non-null streamingAssistantId behind —
  // otherwise the relayed (re-sent) turn never lights "正在思考…", and the
  // cancelled turn's late abort event races to clear it after the new turn
  // started. (missing thinking state on 打断接力)
  test("clears streamingAssistantId/streamingThinkingId so the next turn isn't poisoned", () => {
    const mid: MessagesReducerState = {
      ...INITIAL_STATE,
      streamingAssistantId: "assistant-stale",
      streamingThinkingId: "thinking-stale",
    };
    const s = appendTurnEndMessage(mid, "stopped", 1000);
    expect(s.streamingAssistantId).toBeNull();
    expect(s.streamingThinkingId).toBeNull();
  });
});

describe("applyStreamEvent — usage_update promptTokens", () => {
  test("does not clear the known context reading on abort-time zero usage", () => {
    const withUsage: MessagesReducerState = { ...INITIAL_STATE, promptTokens: 123_456 };

    const afterUsage = applyStreamEvent(withUsage, {
      type: "usage_update",
      promptTokens: 0,
      singleTurnPromptTokens: 0,
      singleTurnCacheReadTokens: 0,
      singleTurnCacheCreationTokens: 0,
    } as StreamEvent);
    const afterAbort = applyStreamEvent(afterUsage, {
      type: "turn_complete",
      reason: "aborted_streaming",
    } as StreamEvent);

    expect(afterUsage.promptTokens).toBe(123_456);
    expect(afterAbort.promptTokens).toBe(123_456);
  });

  test("does not clear the known context reading when runtime usage lacks promptTokens", () => {
    const withUsage: MessagesReducerState = { ...INITIAL_STATE, promptTokens: 77_000 };
    const after = applyStreamEvent(withUsage, {
      type: "usage_update",
      singleTurnPromptTokens: 0,
    } as unknown as StreamEvent);

    expect(after.promptTokens).toBe(77_000);
  });
});

// ── helpers ─────────────────────────────────────────────────────────
function dispatch(state: MessagesReducerState, events: StreamEvent[]): MessagesReducerState {
  return events.reduce((s, e) => applyStreamEvent(s, e), state);
}

describe("goal_progress approaching_limit (TODO 3.1)", () => {
  const goalCount = (s: MessagesReducerState, status: string) =>
    s.messages.filter((m) => m.kind === "goal_progress" && m.status === status).length;

  test("approaching_limit marker carries turnsRemaining", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_progress", { status: "approaching_limit", round: 0, turnsRemaining: 2 } as never),
    ]);
    const m = s.messages.find((x) => x.kind === "goal_progress");
    expect(m && m.kind === "goal_progress" && m.turnsRemaining).toBe(2);
  });

  test("a second approaching_limit replaces the first (no stacking)", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_progress", { status: "approaching_limit", round: 0, turnsRemaining: 2 } as never),
      ev("goal_progress", { status: "approaching_limit", round: 0, turnsRemaining: 2 } as never),
    ]);
    expect(goalCount(s, "approaching_limit")).toBe(1);
  });

  test("met/exhausted prune the approaching_limit marker (the moment passed)", () => {
    const sMet = dispatch(INITIAL_STATE, [
      ev("goal_progress", { status: "approaching_limit", round: 0, turnsRemaining: 2 } as never),
      ev("goal_progress", { status: "met", round: 3 } as never),
    ]);
    expect(goalCount(sMet, "approaching_limit")).toBe(0);
    expect(goalCount(sMet, "met")).toBe(1);

    const sExhausted = dispatch(INITIAL_STATE, [
      ev("goal_progress", { status: "approaching_limit", round: 0, turnsRemaining: 2 } as never),
      ev("goal_progress", { status: "exhausted", round: 5 } as never),
    ]);
    expect(goalCount(sExhausted, "approaching_limit")).toBe(0);
  });

  test("not_met does NOT prune the approaching_limit marker (still advancing — B2)", () => {
    // The goal is still working and may still be nearing the cap, so the "再续"
    // button must survive a not_met that lands in the same window.
    const s = dispatch(INITIAL_STATE, [
      ev("goal_progress", {
        status: "approaching_limit",
        round: 0,
        stopBlocksRemaining: 2,
        nearest: "stopBlocks",
      } as never),
      ev("goal_progress", { status: "not_met", round: 1, gaps: "still going" } as never),
    ]);
    expect(goalCount(s, "approaching_limit")).toBe(1);
    expect(goalCount(s, "not_met")).toBe(1);
  });
});

function ev<T extends StreamEvent["type"]>(
  type: T,
  rest: Omit<Extract<StreamEvent, { type: T }>, "type">,
): StreamEvent {
  return { type, ...rest } as StreamEvent;
}

const mainTurn = (): StreamEvent[] => [ev("stream_request_start", { turnNumber: 1 } as any)];

const startAgent = (agentId: string, name = "Sub", description = "doing work"): StreamEvent =>
  ev("agent_start", { agentId, name, description } as any);

const findAgent = (state: MessagesReducerState, agentId: string): AgentMessage => {
  const m = state.messages.find((x) => x.kind === "agent" && x.id === agentId);
  if (!m || m.kind !== "agent") throw new Error(`no agent ${agentId}`);
  return m;
};

const findMainAssistant = (state: MessagesReducerState): AssistantMessage => {
  const m = state.messages.find(
    (x) => x.kind === "assistant" && x.id === state.streamingAssistantId,
  );
  if (!m || m.kind !== "assistant") throw new Error("no streaming assistant");
  return m;
};

function withMessages(
  messages: Message[],
  over: Partial<MessagesReducerState> = {},
): MessagesReducerState {
  return { ...INITIAL_STATE, messages, ...over };
}

// A cleanly-completed turn — the only kind that bumps turnEpoch (and thus
// collapses tool cards). Abnormal ends carry a different reason and must not.
const turnComplete: StreamEvent = { type: "turn_complete", reason: "completed" } as StreamEvent;

// ── tests ───────────────────────────────────────────────────────────

test("a question's recorded outcome stays on its tool card for later redraws", () => {
  let state = applyStreamEvent(INITIAL_STATE, {
    type: "tool_use_start",
    toolCall: { id: "ask", toolName: "AskUserQuestion", args: {} },
  });
  state = applyStreamEvent(state, {
    type: "tool_result",
    result: {
      id: "ask",
      toolName: "AskUserQuestion",
      result: "看到了",
      question: { status: "answered", answer: "看到了" },
    },
  });
  expect(state.messages.find((item) => item.kind === "tool")).toMatchObject({
    id: "ask",
    question: { status: "answered", answer: "看到了" },
  });
});

describe("applyStreamEvent — tool_use_start idempotency", () => {
  test("keeps live assistant text interleaved with external-runtime tool cards", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1, messageId: "assistant-first" } as any),
      ev("text_delta", { text: "先检查文件。" } as any),
      ev("tool_use_start", {
        toolCall: { id: "command-1", toolName: "commandExecution", args: { command: "rg foo" } },
      } as any),
      ev("tool_result", {
        result: { id: "command-1", toolName: "commandExecution", result: "found" },
      } as any),
      ev("text_delta", { text: "再检查调用方。" } as any),
      ev("tool_use_start", {
        toolCall: { id: "command-2", toolName: "commandExecution", args: { command: "rg bar" } },
      } as any),
      ev("tool_result", {
        result: { id: "command-2", toolName: "commandExecution", result: "found" },
      } as any),
      ev("text_delta", { text: "结论。" } as any),
      turnComplete,
    ]);

    expect(s.messages.map((message) => message.kind)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(
      s.messages
        .filter((message): message is AssistantMessage => message.kind === "assistant")
        .map((message) => ({ text: message.text, done: message.done })),
    ).toEqual([
      { text: "先检查文件。", done: true },
      { text: "再检查调用方。", done: true },
      { text: "结论。", done: true },
    ]);
  });

  test("drops a tool-first empty assistant placeholder before live rendering", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1, messageId: "assistant-empty" } as any),
      ev("tool_use_start", {
        toolCall: { id: "command-1", toolName: "commandExecution", args: {} },
      } as any),
      ev("tool_result", {
        result: { id: "command-1", toolName: "commandExecution", result: "done" },
      } as any),
      ev("text_delta", { text: "工具之后的说明。" } as any),
    ]);

    expect(s.messages.map((message) => message.kind)).toEqual(["tool", "assistant"]);
    expect(s.messages[1]).toMatchObject({
      kind: "assistant",
      text: "工具之后的说明。",
      done: false,
    });
  });

  test("preserves host-projected Browser Runtime visibility through the result", () => {
    let state = applyStreamEvent(
      INITIAL_STATE,
      ev("tool_use_start", {
        toolCall: {
          id: "browser-1",
          toolName: "browser_act",
          args: { action: "scroll" },
          uiVisibility: "hidden",
        },
      } as any),
    );
    state = applyStreamEvent(
      state,
      ev("tool_result", {
        result: {
          id: "browser-1",
          toolName: "browser_act",
          result: "Scrolled",
          uiVisibility: "hidden",
        },
      } as any),
    );
    const tool = state.messages.find((message) => message.kind === "tool");
    expect(tool).toMatchObject({ uiVisibility: "hidden", status: "succeeded" });
  });

  // Regression: a duplicate tool_use_start for the same call id (provider
  // re-emit, stream replay/overlap) must not append a second tool message with
  // the same id — that caused duplicate React keys + a doubled card.
  test("duplicate main-feed tool_use_start does not append a second tool", () => {
    const dup = ev("tool_use_start", {
      toolCall: { id: "call_dup", toolName: "Skill", args: { skill: "x" } },
    } as any);
    const s = dispatch(INITIAL_STATE, [...mainTurn(), dup, dup]);
    const tools = s.messages.filter((m) => m.kind === "tool");
    expect(tools.length).toBe(1);
    expect(tools[0]!.id).toBe("call_dup");
  });

  // Screenshot echo: a tool_result carrying image contentBlocks (browser_observe
  // vision/image, view_image) must surface them on the ToolMessage so the card
  // can render thumbnails — they used to be dropped at this conversion step.
  test("tool_result image contentBlocks are surfaced on the ToolMessage", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("tool_use_start", {
        toolCall: { id: "shot1", toolName: "browser_observe", args: { mode: "vision" } },
      } as any),
      ev("tool_result", {
        result: {
          id: "shot1",
          toolName: "browser_observe",
          result: "[screenshot loaded]",
          contentBlocks: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
          ],
        },
      } as any),
    ]);
    const tool = s.messages.find((m) => m.kind === "tool" && m.id === "shot1");
    if (!tool || tool.kind !== "tool") throw new Error("no tool msg");
    expect(tool.images).toEqual([{ mediaType: "image/jpeg", data: "QUJD" }]);
    expect(tool.status).toBe("succeeded");
  });

  test("tool_result without image blocks leaves images undefined", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("tool_use_start", {
        toolCall: { id: "r1", toolName: "Read", args: { file: "x" } },
      } as any),
      ev("tool_result", { result: { id: "r1", toolName: "Read", result: "ok" } } as any),
    ]);
    const tool = s.messages.find((m) => m.kind === "tool" && m.id === "r1");
    if (!tool || tool.kind !== "tool") throw new Error("no tool msg");
    expect(tool.images).toBeUndefined();
  });

  test("terminal turn seals a tool whose result event was lost", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("tool_use_start", {
        toolCall: { id: "orphan", toolName: "Read", args: { file: "x" } },
      } as any),
      turnComplete,
    ]);
    const tool = s.messages.find((m) => m.kind === "tool" && m.id === "orphan");
    if (!tool || tool.kind !== "tool") throw new Error("no tool msg");
    expect(tool.status).toBe("failed");
    expect(tool.error).toContain("without a result");
    expect(tool.endedAt).toBeDefined();
  });

  test("duplicate agent tool_use_start does not append a second toolCall", () => {
    const dup = ev("tool_use_start", {
      agentId: "A",
      toolCall: { id: "call_dup", toolName: "Read", args: {} },
    } as any);
    const s = dispatch(INITIAL_STATE, [...mainTurn(), startAgent("A"), dup, dup]);
    const agent = findAgent(s, "A");
    expect(agent.toolCalls.length).toBe(1);
    expect(agent.toolCount).toBe(1);
  });
});

describe("applyStreamEvent — tool_summary routing", () => {
  test("routes top-level summaries by toolCallIds instead of latest tool", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("tool_use_start", {
        toolCall: { id: "t1", toolName: "Read", args: { file: "a.ts" } },
      } as any),
      ev("tool_result", { result: { id: "t1", toolName: "Read", result: "ok" } } as any),
      ev("tool_use_start", {
        toolCall: { id: "t2", toolName: "Bash", args: { command: "pwd" } },
      } as any),
      ev("tool_summary", { toolCallIds: ["t1"], summary: "read a.ts" } as any),
    ]);

    const t1 = s.messages.find((m) => m.kind === "tool" && m.id === "t1");
    const t2 = s.messages.find((m) => m.kind === "tool" && m.id === "t2");
    expect(t1 && t1.kind === "tool" && t1.summary).toBe("read a.ts");
    expect(t2 && t2.kind === "tool" && t2.summary).toBeUndefined();
  });

  test("routes agent summaries to that agent toolCall only", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("tool_use_start", {
        toolCall: { id: "main1", toolName: "Read", args: { file: "main.ts" } },
      } as any),
      ev("tool_result", { result: { id: "main1", toolName: "Read", result: "ok" } } as any),
      startAgent("A"),
      ev("tool_use_start", {
        agentId: "A",
        toolCall: { id: "a1", toolName: "Read", args: { file: "child.ts" } },
      } as any),
      ev("tool_result", {
        agentId: "A",
        result: { id: "a1", toolName: "Read", result: "ok" },
      } as any),
      ev("tool_summary", {
        agentId: "A",
        toolCallIds: ["a1"],
        summary: "child read",
      } as any),
    ]);

    const main = s.messages.find((m) => m.kind === "tool" && m.id === "main1");
    const agent = findAgent(s, "A");
    expect(main && main.kind === "tool" && main.summary).toBeUndefined();
    expect(agent.toolCalls[0]!.summary).toBe("child read");
  });

  test("does not fallback to latest top-level tool when toolCallIds miss", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("tool_use_start", {
        toolCall: { id: "main1", toolName: "Read", args: { file: "main.ts" } },
      } as any),
      ev("tool_summary", { toolCallIds: ["missing"], summary: "wrong target" } as any),
    ]);

    const main = s.messages.find((m) => m.kind === "tool" && m.id === "main1");
    expect(main && main.kind === "tool" && main.summary).toBeUndefined();
  });

  test("preserves legacy no-id summary fallback to the latest top-level tool", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("tool_use_start", {
        toolCall: { id: "main1", toolName: "Read", args: { file: "main.ts" } },
      } as any),
      ev("tool_summary", { summary: "legacy summary" } as any),
    ]);

    const main = s.messages.find((m) => m.kind === "tool" && m.id === "main1");
    expect(main && main.kind === "tool" && main.summary).toBe("legacy summary");
  });
});

describe("applyStreamEvent — subagent isolation", () => {
  test("keeps child events routed after a main tool removes an empty assistant", () => {
    const s = dispatch(INITIAL_STATE, [
      startAgent("A"),
      ...mainTurn(),
      startAgent("B"),
      startAgent("C"),
      ev("tool_use_start", {
        toolCall: { id: "parent-tool", toolName: "Bash", args: {} },
      } as any),
      ev("text_delta", { agentId: "A", text: "first child" } as any),
      ev("text_delta", { agentId: "B", text: "second child" } as any),
      ev("text_delta", { agentId: "C", text: "third child" } as any),
      ev("tool_use_start", {
        agentId: "B",
        toolCall: { id: "child-tool", toolName: "Read", args: {} },
      } as any),
      ev("tool_use_args_delta", {
        agentId: "B",
        toolCallId: "child-tool",
        args: { file: "child.ts" },
      } as any),
      ev("tool_result", {
        agentId: "B",
        result: { id: "child-tool", toolName: "Read", result: "child file contents" },
      } as any),
      ev("agent_end", { agentId: "B" } as any),
      ev("text_delta", { text: "parent continues" } as any),
    ]);

    for (const agentId of ["A", "B", "C"]) {
      expect(s.messages[s.agentMessageIndex[agentId]!]).toBe(findAgent(s, agentId));
    }
    expect(findAgent(s, "A").textBuffer).toBe("first child");
    expect(findAgent(s, "C").textBuffer).toBe("third child");
    expect(findAgent(s, "C").toolCalls).toHaveLength(0);
    expect(findAgent(s, "B")).toMatchObject({
      done: true,
      text: "second child",
      textBuffer: "",
      toolCount: 1,
      toolCalls: [
        {
          id: "child-tool",
          argsLive: { file: "child.ts" },
          result: "child file contents",
          status: "succeeded",
        },
      ],
    });
    expect(findMainAssistant(s).text).toBe("parent continues");
  });

  test("a child error preserves the parent stream and is shown on the child terminal card", () => {
    const before = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("text_delta", { text: "parent" } as any),
      ev("thinking_delta", { text: "working" } as any),
      startAgent("A"),
    ]);
    const after = applyStreamEvent(
      before,
      ev("error", { agentId: "A", error: "child failed" } as any),
    );
    expect(after).toBe(before);

    const continued = dispatch(after, [
      ev("thinking_delta", { text: " still" } as any),
      ev("text_delta", { text: " continues" } as any),
      ev("agent_end", { agentId: "A", error: "child failed" } as any),
    ]);
    expect(findMainAssistant(continued).text).toBe("parent continues");
    expect(continued.streamingThinkingId).toBe(before.streamingThinkingId);
    // The parent's reasoning kept growing in the same row; the answer text that
    // followed it then closed that row.
    expect(continued.messages.find((m) => m.id === before.streamingThinkingId)).toMatchObject({
      text: "working still",
      done: true,
    });
    expect(findAgent(continued, "A")).toMatchObject({ done: true, error: "child failed" });
    expect(continued.messages.some((m) => m.kind === "system")).toBe(false);
  });

  test("1. text_delta with agentId does not touch main assistant", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("text_delta", { text: "main says hi" } as any),
      startAgent("A"),
      ev("text_delta", { agentId: "A", text: "child noise" } as any),
    ]);
    expect(findMainAssistant(s).text).toBe("main says hi");
    expect(findAgent(s, "A").textBuffer).toBe("child noise");
  });

  test("2. tool_use_start/result with agentId routes to that agent's toolCalls", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("tool_use_start", {
        agentId: "A",
        toolCall: { id: "t1", toolName: "Read", args: { file: "x" } },
      } as any),
      ev("tool_result", {
        agentId: "A",
        result: { id: "t1", toolName: "Read", result: "ok" },
      } as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.toolCalls.length).toBe(1);
    expect(agent.toolCalls[0]!.toolName).toBe("Read");
    expect(agent.toolCalls[0]!.status).toBe("succeeded");
    expect(agent.toolCount).toBe(1);
    // And no top-level tool message:
    expect(s.messages.filter((m) => m.kind === "tool").length).toBe(0);
  });

  test("2b. agent_end seals a nested tool whose result event was lost", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("tool_use_start", {
        agentId: "A",
        toolCall: { id: "nested-orphan", toolName: "Read", args: { file: "x" } },
      } as any),
      ev("agent_end", { agentId: "A", text: "finished" } as any),
    ]);
    const tool = findAgent(s, "A").toolCalls[0]!;
    expect(tool.status).toBe("failed");
    expect(tool.error).toContain("without a result");
    expect(tool.endedAt).toBeDefined();
  });

  test("3. concurrent agents keep their textBuffers separate", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      startAgent("B"),
      ev("text_delta", { agentId: "A", text: "aaa" } as any),
      ev("text_delta", { agentId: "B", text: "bbb" } as any),
      ev("text_delta", { agentId: "A", text: "AAA" } as any),
    ]);
    expect(findAgent(s, "A").textBuffer).toBe("aaaAAA");
    expect(findAgent(s, "B").textBuffer).toBe("bbb");
  });

  test("4. turn_complete flushes textBuffer to text and clears buffer", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("text_delta", { agentId: "A", text: "hello world" } as any),
      ev("turn_complete", {} as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.text).toBe("hello world");
    expect(agent.textBuffer).toBe("");
  });

  test("4b. clean turn_complete sweeps a still-running agent to done (#4 stuck count)", () => {
    // Orphan: agent_start but no agent_end (dropped/raced). A cleanly completed
    // main turn must not leave it done:false forever or the "后台 N 运行中" hint
    // sticks.
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("text_delta", { agentId: "A", text: "partial" } as any),
      turnComplete, // reason: "completed"
    ]);
    const agent = findAgent(s, "A");
    expect(agent.done).toBe(true);
    expect(agent.text).toBe("partial");
    expect(agent.textBuffer).toBe("");
    expect(agent.endedAt).toBeDefined();
    expect(s.activeAgents.A).toBeUndefined();
  });

  test("4c. ABNORMAL turn_complete does NOT sweep (only flushes) — turn may resume", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("text_delta", { agentId: "A", text: "partial" } as any),
      ev("turn_complete", { reason: "model_error" } as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.done).toBe(false); // not swept on a non-clean end
    expect(agent.text).toBe("partial"); // but textBuffer still flushed
    expect(agent.textBuffer).toBe("");
  });

  test("4d. agent_backgrounded marks the agent backgrounded (still running, not done)", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("agent_backgrounded", { agentId: "A", name: "Sub", description: "doing work" } as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.done).toBe(false);
    expect(agent.backgrounded).toBe(true);
  });

  test("4e. clean turn_complete does NOT sweep a BACKGROUNDED agent to done", () => {
    // The handoff→completion gap: a clean main turn_complete must leave a
    // backgrounded agent still running (it reports done later via agent_end /
    // background_agent_completed). Without this it collapses + shows no running.
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("agent_backgrounded", { agentId: "A", name: "Sub", description: "doing work" } as any),
      turnComplete, // reason: "completed"
    ]);
    const agent = findAgent(s, "A");
    expect(agent.done).toBe(false); // backgrounded ≠ orphan; not swept
    expect(agent.backgrounded).toBe(true);
    expect(s.activeAgents.A).toBeDefined();
  });

  test("4f. agent_end on a backgrounded agent resolves it to done (clears backgrounded)", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("agent_backgrounded", { agentId: "A", name: "Sub", description: "doing work" } as any),
      turnComplete,
      ev("agent_end", { agentId: "A", text: "final" } as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.done).toBe(true);
    expect(agent.backgrounded).toBe(false);
    expect(agent.text).toBe("final");
  });

  test("4g. background_agent_completed resolves a backgrounded agent's card to done (not 可能失联)", () => {
    // Regression (s-mqqkkbpg): a backgrounded sub-agent that finishes via
    // background_agent_completed (the success handoff path) must close its card.
    // Before the fix that branch only added a system line, leaving the card
    // {backgrounded:true, done:false} → heartbeats stop → card shows "可能失联"
    // even though it completed.
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("agent_backgrounded", { agentId: "A", name: "Sub", description: "doing work" } as any),
      turnComplete,
      ev("background_agent_completed", {
        agentId: "A",
        name: "Sub",
        description: "doing work",
        status: "completed",
        finalText: "done result",
      } as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.done).toBe(true); // card closed
    expect(agent.backgrounded).toBe(false); // → isBackgrounded false → no "可能失联"
    expect(agent.text).toBe("done result");
    expect(s.activeAgents.A).toBeUndefined();

    const next = dispatch(s, [
      ev("stream_request_start", { turnNumber: 2 } as any),
      ev("text_delta", { text: "main after bg" } as any),
    ]);
    const assistants = next.messages.filter((m) => m.kind === "assistant") as AssistantMessage[];
    expect(assistants[assistants.length - 1]!.text).toBe("main after bg");
  });

  test("5. text_delta for unknown agentId is dropped (state unchanged)", () => {
    const before = dispatch(INITIAL_STATE, [...mainTurn()]);
    const after = applyStreamEvent(
      before,
      ev("text_delta", { agentId: "ghost", text: "x" } as any),
    );
    expect(after).toBe(before); // strict reference equality
  });

  test("6a. stream_request_start with agentId does not open a new main assistant", () => {
    const s = dispatch(INITIAL_STATE, [...mainTurn(), startAgent("A")]);
    const before = s;
    const parentId = before.streamingAssistantId;
    const after = applyStreamEvent(
      before,
      ev("stream_request_start", { agentId: "A", turnNumber: 1 } as any),
    );
    expect(after.streamingAssistantId).toBe(parentId);
    expect(after.messages.length).toBe(before.messages.length);
    const parent = after.messages.find((m) => m.kind === "assistant" && m.id === parentId);
    expect(parent && parent.kind === "assistant" && parent.done).toBe(false);
  });

  test("6b. top-level stream_request_start opens a main slot even if activeAgents is dirty", () => {
    const dirty: MessagesReducerState = {
      ...INITIAL_STATE,
      activeAgents: {
        A: { agentId: "A", name: "Sub", description: "stale", startedAt: 1 },
      },
    };
    const after = applyStreamEvent(dirty, ev("stream_request_start", { turnNumber: 2 } as any));
    expect(after.streamingAssistantId).toBeTruthy();
    expect(after.messages).toHaveLength(1);
    expect(after.messages[0]!.kind).toBe("assistant");
  });

  test("6c. orphan cleanup lets the next top-level text stream into a main assistant", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("text_delta", { agentId: "A", text: "partial" } as any),
      turnComplete,
      ev("stream_request_start", { turnNumber: 2 } as any),
      ev("text_delta", { text: "main" } as any),
    ]);
    expect(s.activeAgents.A).toBeUndefined();
    const assistants = s.messages.filter((m) => m.kind === "assistant") as AssistantMessage[];
    expect(assistants[assistants.length - 1]!.text).toBe("main");
  });

  test("7. 10000 subagent deltas: main assistant reference is stable", () => {
    let s = dispatch(INITIAL_STATE, [...mainTurn(), startAgent("A")]);
    const mainAssistantBefore = findMainAssistant(s);
    for (let i = 0; i < 10000; i++) {
      s = applyStreamEvent(s, ev("text_delta", { agentId: "A", text: "x" } as any));
    }
    const mainAssistantAfter = findMainAssistant(s);
    expect(mainAssistantAfter).toBe(mainAssistantBefore); // same ref
    expect(findAgent(s, "A").textBuffer.length).toBe(10000);
  });

  test("8. subagent thinking_delta is dropped (no thinking message appended)", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("thinking_delta", { agentId: "A", text: "internal monologue" } as any),
    ]);
    expect(s.messages.filter((m) => m.kind === "thinking").length).toBe(0);
    expect(s.streamingThinkingId).toBeNull();
  });

  test("9. agent_end flushes residual textBuffer", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("text_delta", { agentId: "A", text: "tail" } as any),
      ev("agent_end", { agentId: "A", text: undefined } as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.text).toBe("tail");
    expect(agent.textBuffer).toBe("");
    expect(agent.done).toBe(true);
  });

  test("9b. a second agent_end never overwrites the first terminal state", () => {
    // Defends against the old sub-agent-timeout race that emitted agent_end
    // twice (error then text). The first terminal result must win — a failed/
    // timed-out agent must not flip back to a successful "done" with text.
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("agent_end", { agentId: "A", error: "Sub-agent timed out after 300000ms" } as any),
      ev("agent_end", { agentId: "A", text: "partial output" } as any),
    ]);
    const agent = findAgent(s, "A");
    expect(agent.done).toBe(true);
    expect(agent.error).toBe("Sub-agent timed out after 300000ms");
    expect(agent.text).toBeUndefined();
  });

  test("10. main-agent text_delta still appends to main assistant (regression)", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("text_delta", { text: "abc" } as any),
      ev("text_delta", { text: "def" } as any),
    ]);
    expect(findMainAssistant(s).text).toBe("abcdef");
  });

  test("11. task_update without agentId updates the global TaskListMessage", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("task_update", { tasks: [{ id: "t1", subject: "main todo", status: "pending" }] } as any),
    ]);
    const taskList = s.messages.find((m) => m.kind === "task_list");
    expect(taskList).toBeDefined();
    if (taskList && taskList.kind === "task_list") {
      expect(taskList.tasks.length).toBe(1);
      expect(taskList.tasks[0]!.subject).toBe("main todo");
    }
  });

  test("12. task_update with agentId is dropped (state unchanged)", () => {
    const before = dispatch(INITIAL_STATE, [...mainTurn(), startAgent("A")]);
    const after = applyStreamEvent(
      before,
      ev("task_update", {
        tasks: [{ id: "t1", subject: "sub todo", status: "pending" }],
        agentId: "A",
      } as any),
    );
    expect(after).toBe(before); // strict reference equality
    expect(after.messages.filter((m) => m.kind === "task_list").length).toBe(0);
  });
});

describe("applyStreamEvent — turn_complete files_changed + turnEpoch", () => {
  test("sub-agent turn_complete leaves the parent stream and epoch untouched", () => {
    const messages: Message[] = [
      { kind: "assistant", id: "parent", text: "still running", done: false, createdAt: 10 },
    ];
    const before = withMessages(messages, {
      streamingAssistantId: "parent",
      turnEpoch: 7,
    });

    const after = applyStreamEvent(
      before,
      ev("turn_complete", { agentId: "A", reason: "completed" } as any),
      () => 999,
    );

    expect(after).toBe(before);
    expect(after.messages).toBe(messages);
    expect(after.streamingAssistantId).toBe("parent");
    expect(after.turnEpoch).toBe(7);
  });

  test("top-level turn_complete seals every unfinished assistant without replacing doneAt", () => {
    const messages: Message[] = [
      { kind: "assistant", id: "a1", text: "first", done: false, createdAt: 10 },
      {
        kind: "assistant",
        id: "a2",
        text: "second",
        done: false,
        createdAt: 20,
        doneAt: 222,
      },
      { kind: "assistant", id: "a3", text: "done", done: true, doneAt: 333 },
    ];
    const before = withMessages(messages, { streamingAssistantId: "a2" });

    const after = applyStreamEvent(before, turnComplete, () => 999);
    const assistants = after.messages.filter((m): m is AssistantMessage => m.kind === "assistant");

    expect(assistants.map(({ id, done, doneAt }) => ({ id, done, doneAt }))).toEqual([
      { id: "a1", done: true, doneAt: 999 },
      { id: "a2", done: true, doneAt: 222 },
      { id: "a3", done: true, doneAt: 333 },
    ]);
    expect(after.streamingAssistantId).toBeNull();
  });

  test("bumps turnEpoch from 0 to 1", () => {
    const next = applyStreamEvent(withMessages([]), turnComplete);
    expect(next.turnEpoch).toBe(1);
  });

  test("bumps turnEpoch on every call", () => {
    let s = withMessages([]);
    s = applyStreamEvent(s, turnComplete);
    s = applyStreamEvent(s, turnComplete);
    s = applyStreamEvent(s, turnComplete);
    expect(s.turnEpoch).toBe(3);
  });

  test("does NOT bump turnEpoch on an abnormal turn end (so tool cards stay open)", () => {
    // model_error / aborted_streaming etc. often fire mid-task on a transient
    // error; collapsing the cards the user is reading is the "莫名其妙折叠" bug.
    for (const reason of ["model_error", "aborted_streaming", "prompt_too_long"] as const) {
      const ev = { type: "turn_complete", reason } as StreamEvent;
      const next = applyStreamEvent(withMessages([], { turnEpoch: 5 }), ev);
      expect(next.turnEpoch).toBe(5);
    }
  });

  test("appends files_changed message when turn had successful Edits", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "edit a.ts" },
      {
        kind: "tool",
        id: "t1",
        toolName: "Edit",
        args: JSON.stringify({ file_path: "a.ts", old_string: "x", new_string: "y\nz" }),
        status: "succeeded",
        startedAt: 0,
      },
    ];
    const next = applyStreamEvent(withMessages(messages), turnComplete);
    const last = next.messages[next.messages.length - 1];
    expect(last.kind).toBe("files_changed");
    if (last.kind === "files_changed") {
      expect(last.files).toEqual([{ path: "a.ts", added: 2, removed: 1, count: 1 }]);
      expect(last.totalAdded).toBe(2);
      expect(last.totalRemoved).toBe(1);
    }
  });

  test("does not append files_changed when no edits happened", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "just read" },
      {
        kind: "tool",
        id: "t1",
        toolName: "Read",
        args: JSON.stringify({ file_path: "a.ts" }),
        status: "succeeded",
        startedAt: 0,
      },
    ];
    const next = applyStreamEvent(withMessages(messages), turnComplete);
    expect(next.messages.length).toBe(messages.length);
    expect(next.messages.find((m) => m.kind === "files_changed")).toBeUndefined();
  });

  test("replaces stale files_changed within same user-turn (multi turn_complete)", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "edit twice" },
      {
        kind: "tool",
        id: "t1",
        toolName: "Edit",
        args: JSON.stringify({ file_path: "a.ts", old_string: "x", new_string: "y" }),
        status: "succeeded",
        startedAt: 0,
      },
    ];
    let s = withMessages(messages);
    s = applyStreamEvent(s, turnComplete);
    const firstCardIdx = s.messages.findIndex((m) => m.kind === "files_changed");
    expect(firstCardIdx).toBeGreaterThan(-1);

    s = {
      ...s,
      messages: [
        ...s.messages,
        {
          kind: "tool",
          id: "t2",
          toolName: "Write",
          args: JSON.stringify({ file_path: "b.ts", content: "x\ny\nz" }),
          status: "succeeded",
          startedAt: 0,
        },
      ],
    };
    s = applyStreamEvent(s, turnComplete);

    const cards = s.messages.filter((m) => m.kind === "files_changed");
    expect(cards.length).toBe(1);
    if (cards[0].kind === "files_changed") {
      expect(cards[0].files.length).toBe(2);
    }
  });

  test("collapses across an injected user turn — one file, one card (not two)", () => {
    // A goal/steer task spans two engine.run boundaries: run 1 edits a.ts and a
    // clean turn_complete emits a files_changed card; then steer_injected inserts
    // an INJECTED user turn; run 2 edits a.ts again and turn_complete fires.
    // aggregateFileChangeSummary scopes from the last NON-injected user message,
    // so the second card correctly covers BOTH runs' edits — but the stale-card
    // sweep must use the SAME boundary, or run 1's card survives before the
    // injected user message and a.ts shows in two cards.
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "improve a.ts" },
      {
        kind: "tool",
        id: "t1",
        toolName: "Edit",
        args: JSON.stringify({ file_path: "a.ts", old_string: "x", new_string: "y" }),
        status: "succeeded",
        startedAt: 0,
      },
    ];
    let s = withMessages(messages);
    s = applyStreamEvent(s, turnComplete); // run 1 emits the first card

    s = applyStreamEvent(s, { type: "steer_injected", text: "keep going" } as StreamEvent);
    s = {
      ...s,
      messages: [
        ...s.messages,
        {
          kind: "tool",
          id: "t2",
          toolName: "Edit",
          args: JSON.stringify({ file_path: "a.ts", old_string: "y", new_string: "z" }),
          status: "succeeded",
          startedAt: 0,
        },
      ],
    };
    s = applyStreamEvent(s, turnComplete); // run 2

    const cards = s.messages.filter((m) => m.kind === "files_changed");
    expect(cards.length).toBe(1);
    if (cards[0].kind === "files_changed") {
      expect(cards[0].files).toEqual([{ path: "a.ts", added: 1, removed: 1, count: 2 }]);
      expect(cards[0].sessionDiffs).toHaveLength(1);
      expect(cards[0].sessionDiffs?.[0]?.diff).toContain("-x");
      expect(cards[0].sessionDiffs?.[0]?.diff).toContain("+z");
      expect(cards[0].sessionDiffs?.[0]?.diff).not.toContain("+y");
    }
  });
});

describe("applyStreamEvent — message timestamps", () => {
  test("a tool boundary seals the previous assistant before the next request", () => {
    let replayNow = 100;
    let s = applyStreamEvent(
      INITIAL_STATE,
      ev("stream_request_start", { turnNumber: 1, messageId: "a1" } as any),
      () => replayNow,
    );
    s = applyStreamEvent(s, ev("text_delta", { text: "I'll inspect `x`." } as any));
    s = applyStreamEvent(
      s,
      ev("tool_use_start", {
        toolCall: { id: "tool-1", toolName: "Read", args: { file_path: "x" } },
      } as any),
      () => replayNow,
    );

    replayNow = 200;
    s = applyStreamEvent(
      s,
      ev("stream_request_start", { turnNumber: 2, messageId: "a2" } as any),
      () => replayNow,
    );

    const assistants = s.messages.filter((m): m is AssistantMessage => m.kind === "assistant");
    expect(assistants.find((m) => m.id === "a1")).toMatchObject({ done: true, doneAt: 100 });
    expect(assistants.find((m) => m.id === "a2")).toMatchObject({
      done: false,
      createdAt: 200,
    });
    expect(s.streamingAssistantId).toBe("a2");
  });

  test("stream_request_start stamps assistant createdAt", () => {
    const before = Date.now();
    const s = applyStreamEvent(INITIAL_STATE, mainTurn()[0]);
    const a = findMainAssistant(s);
    expect(a.createdAt).toBeGreaterThanOrEqual(before);
    expect(a.doneAt).toBeUndefined();
  });

  test("turn_complete stamps assistant doneAt (so elapsed is computable)", () => {
    let s = applyStreamEvent(INITIAL_STATE, mainTurn()[0]);
    const created = findMainAssistant(s).createdAt!;
    s = applyStreamEvent(s, turnComplete);
    const a = s.messages.find((m) => m.kind === "assistant") as AssistantMessage;
    expect(a.done).toBe(true);
    expect(a.doneAt).toBeGreaterThanOrEqual(created);
  });

  test("assistant_message stamps doneAt and does not overwrite an existing one", () => {
    let s = applyStreamEvent(INITIAL_STATE, mainTurn()[0]);
    s = applyStreamEvent(s, {
      type: "assistant_message",
      message: { role: "assistant", content: "" },
    } as StreamEvent);
    const first = (s.messages[0] as AssistantMessage).doneAt;
    expect(first).toBeGreaterThan(0);
    // A later turn_complete must not clobber the already-recorded doneAt.
    s = applyStreamEvent(s, turnComplete);
    expect((s.messages[0] as AssistantMessage).doneAt).toBe(first);
  });

  test("agent_start and agent_end use the replay clock", () => {
    let replayNow = 111;
    let s = applyStreamEvent(INITIAL_STATE, startAgent("A"), () => replayNow);
    let agent = findAgent(s, "A");
    expect(agent.startedAt).toBe(111);
    expect(s.activeAgents.A?.startedAt).toBe(111);

    replayNow = 222;
    s = applyStreamEvent(
      s,
      ev("agent_end", { agentId: "A", text: "done" } as any),
      () => replayNow,
    );
    agent = findAgent(s, "A");
    expect(agent.endedAt).toBe(222);
  });
});

describe("applyStreamEvent — streaming fallback compensation", () => {
  test("tombstone removes the partial streaming assistant and clears the pointer", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1, messageId: "m1" } as any),
      ev("text_delta", { text: "partial" } as any),
      ev("tombstone", { messageId: "m1" } as any),
    ]);

    expect(s.messages.find((m) => m.kind === "assistant" && m.id === "m1")).toBeUndefined();
    expect(s.streamingAssistantId).toBeNull();
  });

  test("assistant_message appends final text after fallback tombstone deleted the slot", () => {
    let s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1, messageId: "m1" } as any),
      ev("text_delta", { text: "partial" } as any),
      ev("tombstone", { messageId: "m1" } as any),
    ]);
    s = applyStreamEvent(s, {
      type: "assistant_message",
      messageId: "m1",
      message: { role: "assistant", content: "final" },
    } as StreamEvent);

    const assistant = s.messages.find((m) => m.kind === "assistant" && m.id === "m1");
    expect(assistant).toMatchObject({ kind: "assistant", text: "final", done: true });
    expect((assistant as AssistantMessage).doneAt).toBeDefined();
  });

  test("assistant_message overwrites accumulated streaming text with canonical final text", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1, messageId: "m2" } as any),
      ev("text_delta", { text: "fin" } as any),
      {
        type: "assistant_message",
        messageId: "m2",
        message: { role: "assistant", content: "final" },
      } as StreamEvent,
    ]);

    const assistant = s.messages.find((m) => m.kind === "assistant" && m.id === "m2");
    expect(assistant).toMatchObject({ kind: "assistant", text: "final", done: true });
  });

  test("assistant_message with agentId does not write the main assistant slot", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1, messageId: "m3" } as any),
      ev("text_delta", { text: "main partial" } as any),
      {
        type: "assistant_message",
        agentId: "A",
        messageId: "m3",
        message: { role: "assistant", content: "child final" },
      } as StreamEvent,
    ]);

    const assistant = s.messages.find((m) => m.kind === "assistant" && m.id === "m3");
    expect(assistant).toMatchObject({ kind: "assistant", text: "main partial", done: false });
  });
});

describe("applyStreamEvent — empty error is dropped", () => {
  // An error event with no message would render as a bare "Error: " system
  // bubble (a blank-ish block). Drop it instead of materializing noise.
  test("empty error string produces no message", () => {
    const s = applyStreamEvent(INITIAL_STATE, { type: "error", error: "" } as StreamEvent);
    expect(s.messages.filter((m) => m.kind === "system")).toHaveLength(0);
  });

  test("non-empty error still produces a system message", () => {
    const s = applyStreamEvent(INITIAL_STATE, { type: "error", error: "boom" } as StreamEvent);
    const sys = s.messages.find((m) => m.kind === "system");
    expect(sys).toBeDefined();
    if (sys && sys.kind === "system") expect(sys.text).toContain("boom");
  });

  test("error always clears streaming ids (regression guard)", () => {
    let s = applyStreamEvent(INITIAL_STATE, mainTurn()[0]);
    expect(s.streamingAssistantId).not.toBeNull();
    s = applyStreamEvent(s, { type: "error", error: "" } as StreamEvent);
    expect(s.streamingAssistantId).toBeNull();
  });
});

describe("applyStreamEvent — goal_progress markers", () => {
  test("each goal_progress event appends one marker message (count = rounds)", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_progress", { status: "not_met", round: 1, gaps: "缺测试" } as any),
      ev("goal_progress", { status: "not_met", round: 2, gaps: "缺类型" } as any),
      ev("goal_progress", { status: "met", round: 3 } as any),
    ]);
    const markers = s.messages.filter((m) => m.kind === "goal_progress");
    expect(markers).toHaveLength(3);
    // not_met count tells the user how many re-prompt rounds happened.
    expect(
      markers.filter((m) => m.kind === "goal_progress" && m.status === "not_met"),
    ).toHaveLength(2);
    const met = markers.find((m) => m.kind === "goal_progress" && m.status === "met");
    expect(met).toMatchObject({ status: "met", round: 3 });
  });

  test("carries the judge gaps through unchanged", () => {
    const s = applyStreamEvent(
      INITIAL_STATE,
      ev("goal_progress", { status: "not_met", round: 1, gaps: "tests still failing" } as any),
    );
    const m = s.messages[0];
    expect(m.kind).toBe("goal_progress");
    if (m.kind === "goal_progress") expect(m.gaps).toBe("tests still failing");
  });
});

describe("applyStreamEvent — background_agent_completed", () => {
  test("DriveAgent changedFiles stay separate from relative tools with unknown caller cwd", () => {
    const messages: Message[] = [
      { kind: "user", id: "u1", text: "edit the feature" },
      {
        kind: "tool",
        id: "t1",
        toolName: "Edit",
        args: JSON.stringify({
          file_path: "src/a.ts",
          old_string: "before",
          new_string: "after",
        }),
        status: "succeeded",
        startedAt: 0,
      },
    ];
    let s = withMessages(messages);
    s = applyStreamEvent(s, {
      type: "background_agent_completed",
      agentId: "cc-files",
      description: "DriveAgent(claude): edit the feature",
      status: "completed",
      workKind: "cc",
      finalText: "done",
      changedFiles: ["/repo/src/a.ts", "/repo/src/b.ts", "/repo/src/b.ts"],
      cwd: "/repo",
      enqueuedAt: 1,
    } as StreamEvent);
    s = applyStreamEvent(s, turnComplete);

    const cards = s.messages.filter((m) => m.kind === "files_changed");
    expect(cards).toHaveLength(1);
    if (cards[0]?.kind === "files_changed") {
      expect(cards[0].files).toEqual([
        { path: "src/a.ts", added: 1, removed: 1, count: 1 },
        {
          path: "/repo/src/a.ts",
          added: 0,
          removed: 0,
          count: 1,
          origin: { kind: "external-agent", sourceId: "cc-files", taskCwd: "/repo" },
        },
        {
          path: "/repo/src/b.ts",
          added: 0,
          removed: 0,
          count: 1,
          origin: { kind: "external-agent", sourceId: "cc-files", taskCwd: "/repo" },
        },
      ]);
    }
  });

  test("late DriveAgent completion stays with its launching user turn", () => {
    let s = withMessages([
      { kind: "user", id: "u1", text: "launch DriveAgent", clientMessageId: "client-1" },
      {
        kind: "tool",
        id: "drive-1",
        toolName: "DriveAgent",
        args: JSON.stringify({ prompt: "edit old.ts", cwd: "/repo" }),
        result: "started cc-files",
        status: "succeeded",
        startedAt: 0,
      },
    ]);
    s = applyStreamEvent(s, turnComplete);
    s = {
      ...s,
      messages: [
        ...s.messages,
        { kind: "user", id: "u2", text: "unrelated next turn", clientMessageId: "client-2" },
      ],
    };
    s = applyStreamEvent(s, {
      type: "background_agent_completed",
      agentId: "cc-files",
      description: "DriveAgent(claude): edit old.ts",
      status: "completed",
      workKind: "cc",
      finalText: "done",
      changedFiles: ["old.ts"],
      cwd: "/repo",
      originClientMessageId: "client-1",
      enqueuedAt: 1,
    } as StreamEvent);
    s = applyStreamEvent(s, turnComplete);

    const user2Index = s.messages.findIndex(
      (m) => m.kind === "user" && m.clientMessageId === "client-2",
    );
    const cards = s.messages
      .map((message, index) => ({ message, index }))
      .filter(({ message }) => message.kind === "files_changed");
    expect(cards).toHaveLength(1);
    expect(cards[0]!.index).toBeLessThan(user2Index);
    expect(cards[0]!.message).toMatchObject({
      kind: "files_changed",
      files: [{ path: "/repo/old.ts", added: 0, removed: 0, count: 1 }],
    });
  });

  test("multiple late DriveAgent completions accumulate on the launching turn", () => {
    let s = withMessages([
      { kind: "user", id: "u1", text: "launch two DriveAgents", clientMessageId: "client-1" },
      { kind: "user", id: "u2", text: "unrelated next turn", clientMessageId: "client-2" },
    ]);

    for (const completion of [
      { agentId: "cc-one", changedFiles: ["one.ts", "shared.ts"] },
      { agentId: "cc-two", changedFiles: ["two.ts", "shared.ts"] },
    ]) {
      s = applyStreamEvent(s, {
        type: "background_agent_completed",
        agentId: completion.agentId,
        description: `DriveAgent(codex): ${completion.agentId}`,
        status: "completed",
        workKind: "cc",
        finalText: "done",
        changedFiles: completion.changedFiles,
        cwd: "/repo",
        originClientMessageId: "client-1",
        enqueuedAt: 1,
      } as StreamEvent);
    }

    const user2Index = s.messages.findIndex(
      (m) => m.kind === "user" && m.clientMessageId === "client-2",
    );
    const cards = s.messages
      .map((message, index) => ({ message, index }))
      .filter(({ message }) => message.kind === "files_changed");

    expect(cards).toHaveLength(1);
    expect(cards[0]!.index).toBeLessThan(user2Index);
    expect(cards[0]!.message).toMatchObject({
      kind: "files_changed",
      files: [
        { path: "/repo/one.ts", added: 0, removed: 0, count: 1 },
        { path: "/repo/shared.ts", added: 0, removed: 0, count: 2 },
        { path: "/repo/two.ts", added: 0, removed: 0, count: 1 },
      ],
    });
  });

  test("completed → appends a system message with the saved path", () => {
    const ev = {
      type: "background_agent_completed",
      agentId: "video-1",
      name: "video generation",
      description: "Video generated: /p/.code-shell/generated_videos/1.mp4",
      status: "completed",
      finalText: "Video saved to /p/.code-shell/generated_videos/1.mp4",
      enqueuedAt: 1,
    } as unknown as StreamEvent;
    const s = applyStreamEvent(INITIAL_STATE, ev);
    const last = s.messages[s.messages.length - 1];
    expect(last.kind).toBe("system");
    expect((last as { text: string }).text).toContain("video generation");
    expect((last as { text: string }).text).toContain(
      "Video saved to /p/.code-shell/generated_videos/1.mp4",
    );
  });

  test("failed → appends a system message with the error", () => {
    const ev = {
      type: "background_agent_completed",
      agentId: "video-2",
      name: "video generation",
      description: "Video generation failed",
      status: "failed",
      error: "content policy",
      enqueuedAt: 1,
    } as unknown as StreamEvent;
    const s = applyStreamEvent(INITIAL_STATE, ev);
    const last = s.messages[s.messages.length - 1];
    expect(last.kind).toBe("system");
    expect((last as { text: string }).text).toContain("content policy");
  });

  test("cancelled → appends a neutral cancelled system message, not a failure", () => {
    const ev = {
      type: "background_agent_completed",
      agentId: "cc-1",
      name: "DriveAgent",
      description: "DriveAgent(codex): long edit",
      status: "cancelled",
      error: "DriveAgent job cc-1 cancelled by DriveAgentJobs.",
      enqueuedAt: 1,
    } as unknown as StreamEvent;
    const s = applyStreamEvent(INITIAL_STATE, ev);
    const last = s.messages[s.messages.length - 1];
    expect(last.kind).toBe("system");
    expect((last as { text: string }).text).toContain("DriveAgent");
    expect((last as { text: string }).text).toContain("已取消");
    expect((last as { text: string }).text).not.toContain("失败");

    const toastLine = bgCompletionText(ev as any);
    expect(toastLine).toContain("已取消");
    expect(toastLine).not.toContain("失败");
  });

  test("terminated shells show their signal without claiming cancellation", () => {
    const line = bgCompletionText({
      workKind: "shell",
      description: "Background shell exited (signal SIGTERM)",
      command: "python3 learning_server.py --port 8877",
      status: "failed",
      signal: "SIGTERM",
    });
    expect(line).toContain("已终止");
    expect(line).toContain("SIGTERM");
    expect(line).toContain("learning_server.py");
    expect(line).not.toContain("已取消");
  });

  test("nonzero shell exits retain the failure and its exit code", () => {
    const line = bgCompletionText({
      workKind: "shell",
      description: "Background shell exited (exit 1)",
      command: "python3 process.py",
      status: "failed",
      exitCode: 1,
    });
    expect(line).toContain("失败");
    expect(line).toContain("退出码 1");
  });

  test("legacy shell failures still include their available error", () => {
    const line = bgCompletionText({
      workKind: "shell",
      description: "old event",
      command: "python3 process.py",
      status: "failed",
      error: "spawn denied",
    });
    expect(line).toContain("spawn denied");
  });

  test("long finalText is clipped to a one-line preview (#2 flood)", () => {
    // A subagent that returns a multi-paragraph report must not dump the whole
    // thing into the stream line — the full text lives in its own agent card.
    const longText = "段落一。".repeat(200) + "\n\n第二段也很长。" + "x".repeat(500);
    const line = bgCompletionText({
      name: "researcher",
      description: "deep dive",
      status: "completed",
      finalText: longText,
    });
    expect(line.length).toBeLessThan(200); // capped, not the full ~1000 chars
    expect(line).toContain("researcher完成");
    expect(line).toContain("…"); // ellipsis marks the clip
    expect(line).not.toContain("\n"); // newlines collapsed → single line
  });

  test("short finalText is shown in full (no needless ellipsis)", () => {
    const line = bgCompletionText({
      name: "researcher",
      description: "deep dive",
      status: "completed",
      finalText: "done, found 3 issues",
    });
    expect(line).toBe("✓ researcher完成:done, found 3 issues");
  });
});

describe("persistent goal lifecycle (reducer)", () => {
  test("goal_set establishes the active goal at round 0", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_set", { objective: "完成全部任务", replaced: false } as never),
    ]);
    // A new goal identity starts its own goal-time accounting at zero.
    expect(s.activeGoal).toEqual({
      objective: "完成全部任务",
      round: 0,
      paused: false,
      activeMs: 0,
    });
  });

  test("goal_set replaces an existing active goal", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_set", { objective: "目标一", replaced: false } as never),
      ev("goal_set", { objective: "目标二", replaced: true } as never),
    ]);
    expect(s.activeGoal?.objective).toBe("目标二");
  });

  test("goal_progress(not_met) bumps the round, keeps goal active", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_set", { objective: "g", replaced: false } as never),
      ev("goal_progress", { status: "not_met", round: 2, gaps: "还差" } as never),
    ]);
    expect(s.activeGoal).toEqual({ objective: "g", round: 2, paused: false, activeMs: 0 });
  });

  test("goal_progress(met) clears the active goal", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_set", { objective: "g", replaced: false } as never),
      ev("goal_progress", { status: "met", round: 3 } as never),
    ]);
    expect(s.activeGoal).toBeNull();
  });

  test("goal_progress(exhausted) clears the active goal", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_set", { objective: "g", goalId: "goal-exhausted", replaced: false } as never),
      ev("goal_progress", {
        goalId: "goal-exhausted",
        status: "exhausted",
        round: 5,
      } as never),
    ]);
    expect(s.activeGoal).toBeNull();
  });

  test("goal_cleared wipes the active goal", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_set", { objective: "g", replaced: false } as never),
      ev("goal_cleared", {} as never),
    ]);
    expect(s.activeGoal).toBeNull();
  });

  test("late terminal events for goal A do not clear replacement goal B", () => {
    const afterLateMet = dispatch(INITIAL_STATE, [
      ev("goal_set", { objective: "A", goalId: "goal-a", replaced: false } as never),
      ev("goal_set", { objective: "B", goalId: "goal-b", replaced: true } as never),
      ev("goal_progress", { goalId: "goal-a", status: "met", round: 3 } as never),
    ]);
    expect(afterLateMet.activeGoal).toEqual({
      objective: "B",
      goalId: "goal-b",
      round: 0,
      paused: false,
      activeMs: 0,
    });

    const afterLateClear = dispatch(afterLateMet, [
      ev("goal_cleared", { goalId: "goal-a" } as never),
    ]);
    expect(afterLateClear.activeGoal).toEqual({
      objective: "B",
      goalId: "goal-b",
      round: 0,
      paused: false,
      activeMs: 0,
    });
  });

  test("goal_updated edits and pauses in place while preserving progress", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("goal_set", {
        objective: "old",
        goalId: "goal-a",
        revision: 0,
        replaced: false,
      } as never),
      ev("goal_progress", {
        goalId: "goal-a",
        revision: 0,
        status: "not_met",
        round: 2,
      } as never),
      ev("goal_updated", {
        objective: "new",
        goalId: "goal-a",
        revision: 1,
        paused: true,
      } as never),
    ]);
    expect(s.activeGoal).toEqual({
      objective: "new",
      goalId: "goal-a",
      revision: 1,
      round: 2,
      paused: true,
      activeMs: 0,
    });
  });

  test("older or revision-less terminal events cannot clear an edited goal", () => {
    const current = dispatch(INITIAL_STATE, [
      ev("goal_set", {
        objective: "old",
        goalId: "goal-a",
        revision: 0,
        replaced: false,
      } as never),
      ev("goal_updated", {
        objective: "new",
        goalId: "goal-a",
        revision: 1,
        paused: false,
      } as never),
    ]);
    const afterLateMet = dispatch(current, [
      ev("goal_progress", {
        goalId: "goal-a",
        revision: 0,
        status: "met",
        round: 3,
      } as never),
    ]);
    expect(afterLateMet.activeGoal).toEqual(current.activeGoal);

    const afterLegacyClear = dispatch(afterLateMet, [
      ev("goal_cleared", { goalId: "goal-a" } as never),
    ]);
    expect(afterLegacyClear.activeGoal).toEqual(current.activeGoal);

    const afterCurrentClear = dispatch(afterLegacyClear, [
      ev("goal_cleared", { goalId: "goal-a", revision: 1 } as never),
    ]);
    expect(afterCurrentClear.activeGoal).toBeNull();
  });
});

describe("completed-turn token summary", () => {
  test("a completed turn reports the tokens it consumed", () => {
    // The TUI prints "duration · N tokens · N cached · $cost" after every turn
    // (App.tsx), but the desktop printed nothing on a clean completion — only a
    // turn_end marker for stop/timeout/error. A 35-turn research run that
    // consumed 17.8M tokens therefore finished with no indication of its cost
    // anywhere in the conversation; the ContextRing shows the context window,
    // not what a turn spent.
    const s = dispatch(INITIAL_STATE, [
      ev("usage_update", {
        promptTokens: 120_000,
        singleTurnPromptTokens: 120_000,
        cacheReadTokens: 90_000,
        cacheCreationTokens: 10_000,
      } as any),
      ev("turn_complete", { reason: "completed" } as any),
    ]);

    const summary = s.messages.find((m) => m.kind === "turn_usage");
    expect(summary).toBeDefined();
    expect(summary).toMatchObject({
      kind: "turn_usage",
      promptTokens: 120_000,
      cacheReadTokens: 90_000,
      cacheCreationTokens: 10_000,
    });
  });

  test("a turn that consumed nothing adds no summary line", () => {
    const s = dispatch(INITIAL_STATE, [ev("turn_complete", { reason: "completed" } as any)]);
    expect(s.messages.find((m) => m.kind === "turn_usage")).toBeUndefined();
  });
});

test("fallback tombstone clears its associated thinking and keeps later agent indexes valid", () => {
  const s = dispatch(INITIAL_STATE, [
    ev("stream_request_start", { turnNumber: 1, messageId: "failed-model" } as any),
    ev("thinking_delta", { text: "failed reasoning" } as any),
    ev("text_delta", { text: "failed partial" } as any),
    ev("agent_start", { agentId: "child-after-thinking", description: "child" } as any),
    ev("tombstone", { messageId: "failed-model" } as any),
    ev("stream_request_start", { turnNumber: 1, messageId: "failed-model" } as any),
    ev("thinking_delta", { text: "complete replacement reasoning" } as any),
    ev("text_delta", { text: "replacement answer" } as any),
    ev("assistant_message", {
      messageId: "failed-model",
      message: { role: "assistant", content: "replacement answer" },
    } as any),
  ]);
  expect(s.messages.filter((m) => m.kind === "thinking")).toEqual([
    expect.objectContaining({ text: "complete replacement reasoning" }),
  ]);
  expect(s.messages.filter((m) => m.kind === "assistant")).toEqual([
    expect.objectContaining({ text: "replacement answer", done: true }),
  ]);
  expect(s.agentMessageIndex["child-after-thinking"]).toBe(0);
  expect(s.messages[s.agentMessageIndex["child-after-thinking"]!]?.kind).toBe("agent");
});

test("tombstoning an older assistant keeps the current request's thinking", () => {
  const s = dispatch(INITIAL_STATE, [
    ev("stream_request_start", { turnNumber: 1, messageId: "old" } as any),
    ev("text_delta", { text: "old answer" } as any),
    ev("stream_request_start", { turnNumber: 2, messageId: "current" } as any),
    ev("thinking_delta", { text: "current reasoning" } as any),
    ev("tombstone", { messageId: "old" } as any),
  ]);
  expect(s.messages.find((m) => m.kind === "thinking")).toMatchObject({
    text: "current reasoning",
  });
  expect(s.streamingThinkingId).not.toBeNull();
  expect(s.streamingAssistantId).toBe("current");
});

test("tombstone still clears thinking after a tool-first stream removed its empty assistant", () => {
  const s = dispatch(INITIAL_STATE, [
    ev("stream_request_start", { turnNumber: 1, messageId: "tool-first" } as any),
    ev("thinking_delta", { text: "failed tool-first reasoning" } as any),
    ev("tool_use_start", { toolCall: { id: "read-tool", toolName: "Read", args: {} } } as any),
    ev("tombstone", { messageId: "tool-first" } as any),
  ]);
  expect(s.messages.some((message) => message.kind === "thinking")).toBe(false);
  expect(s.messages.filter((message) => message.kind === "tool")).toHaveLength(1);
  expect(s.streamingAssistantId).toBeNull();
  expect(s.streamingThinkingId).toBeNull();
});

test("subagent fallback revokes only its unexecuted nested tool card", () => {
  const s = dispatch(INITIAL_STATE, [
    ev("agent_start", { agentId: "child", description: "child work" } as any),
    ev("tool_use_start", {
      agentId: "child",
      toolCall: { id: "partial-child-tool", toolName: "Read", args: {} },
    } as any),
    ev("tombstone", { agentId: "child", messageId: "partial-child-tool" } as any),
  ]);
  expect(s.messages).toHaveLength(1);
  expect(s.messages[0]).toMatchObject({ kind: "agent", toolCalls: [], toolCount: 0 });
  expect(s.agentMessageIndex.child).toBe(0);
});

describe("subagent request text revocation", () => {
  test("revokes failed partial text while preserving previous completed child output", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("text_delta", { text: "parent stays" } as any),
      startAgent("A"),
      ev("text_delta", { agentId: "A", text: "legacy prefix\n" } as any),
      ev("stream_request_start", { agentId: "A", turnNumber: 1, messageId: "completed" } as any),
      ev("text_delta", { agentId: "A", text: "completed step\n" } as any),
      ev("assistant_message", {
        agentId: "A",
        messageId: "completed",
        message: { role: "assistant", content: "completed step\n" },
      } as any),
      ev("stream_request_start", { agentId: "A", turnNumber: 2, messageId: "failed" } as any),
      ev("text_delta", { agentId: "A", text: "revoked partial" } as any),
      ev("tombstone", { agentId: "A", messageId: "failed" } as any),
    ]);
    expect(findAgent(s, "A").textBuffer).toBe("legacy prefix\ncompleted step\n");
    expect(findAgent(s, "A").done).toBe(false);
    expect(findMainAssistant(s).text).toBe("parent stays");
  });

  test("shows only the replacement before agent_end, then keeps authoritative terminal text", () => {
    let s = dispatch(INITIAL_STATE, [
      startAgent("A"),
      ev("stream_request_start", { agentId: "A", turnNumber: 1, messageId: "same-request" } as any),
      ev("text_delta", { agentId: "A", text: "failed partial" } as any),
      ev("tombstone", { agentId: "A", messageId: "same-request" } as any),
      ev("stream_request_start", { agentId: "A", turnNumber: 1, messageId: "same-request" } as any),
      ev("text_delta", { agentId: "A", text: "replacement" } as any),
      ev("assistant_message", {
        agentId: "A",
        messageId: "same-request",
        message: { role: "assistant", content: "replacement" },
      } as any),
    ]);
    expect(findAgent(s, "A").textBuffer).toBe("replacement");
    s = applyStreamEvent(s, ev("agent_end", { agentId: "A", text: "canonical final" } as any));
    s = applyStreamEvent(s, ev("tombstone", { agentId: "A", messageId: "same-request" } as any));
    expect(findAgent(s, "A")).toMatchObject({
      text: "canonical final",
      textBuffer: "",
      done: true,
    });
  });

  test("revokes only the current request after a background parent's buffer flush", () => {
    const s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      startAgent("A"),
      ev("agent_backgrounded", { agentId: "A" } as any),
      ev("text_delta", { agentId: "A", text: "completed prefix\n" } as any),
      ev("stream_request_start", { agentId: "A", turnNumber: 2, messageId: "failed" } as any),
      ev("text_delta", { agentId: "A", text: "revoked partial" } as any),
      ev("turn_complete", { reason: "completed" } as any),
      ev("tombstone", { agentId: "A", messageId: "failed" } as any),
    ]);
    expect(findAgent(s, "A")).toMatchObject({
      text: "completed prefix\n",
      textBuffer: "",
      done: false,
      backgrounded: true,
    });
  });

  test("keeps siblings and successful tools while revoking text and unexecuted tools separately", () => {
    let s = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("text_delta", { text: "parent" } as any),
      startAgent("A"),
      startAgent("B"),
      ev("text_delta", { agentId: "B", text: "sibling" } as any),
      ev("tool_use_start", {
        agentId: "A",
        toolCall: { id: "completed-tool", toolName: "Read", args: {} },
      } as any),
      ev("tool_result", {
        agentId: "A",
        result: { id: "completed-tool", toolName: "Read", result: "kept" },
      } as any),
      ev("stream_request_start", { agentId: "A", turnNumber: 2, messageId: "failed" } as any),
      ev("text_delta", { agentId: "A", text: "partial" } as any),
      ev("tool_use_start", {
        agentId: "A",
        toolCall: { id: "partial-tool", toolName: "Read", args: {} },
      } as any),
      ev("tombstone", { agentId: "A", messageId: "partial-tool" } as any),
    ]);
    expect(findAgent(s, "A").textBuffer).toBe("partial");
    expect(findAgent(s, "A").toolCalls.map((tool) => tool.id)).toEqual(["completed-tool"]);
    s = applyStreamEvent(s, ev("tombstone", { agentId: "A", messageId: "failed" } as any));
    expect(findAgent(s, "A").textBuffer).toBe("");
    expect(findAgent(s, "A").toolCalls.map((tool) => tool.id)).toEqual(["completed-tool"]);
    expect(findAgent(s, "B").textBuffer).toBe("sibling");
    expect(findMainAssistant(s).text).toBe("parent");
  });

  test("unknown or older request tombstones and no-id legacy starts do not discard text", () => {
    let s = dispatch(INITIAL_STATE, [
      startAgent("A"),
      ev("stream_request_start", { agentId: "A", turnNumber: 2, messageId: "current" } as any),
      ev("text_delta", { agentId: "A", text: "current text" } as any),
      ev("tombstone", { agentId: "A", messageId: "older" } as any),
      ev("tombstone", { agentId: "unknown", messageId: "current" } as any),
    ]);
    expect(findAgent(s, "A").textBuffer).toBe("current text");
    s = dispatch(s, [
      ev("stream_request_start", { agentId: "A", turnNumber: 3 } as any),
      ev("text_delta", { agentId: "A", text: " legacy" } as any),
      ev("tombstone", { agentId: "A", messageId: "current" } as any),
    ]);
    expect(findAgent(s, "A").textBuffer).toBe("current text legacy");
  });

  test("a repeated start for the same request does not move the revocation frontier", () => {
    const s = dispatch(INITIAL_STATE, [
      startAgent("A"),
      ev("stream_request_start", { agentId: "A", turnNumber: 1, messageId: "request" } as any),
      ev("text_delta", { agentId: "A", text: "first partial" } as any),
      ev("stream_request_start", { agentId: "A", turnNumber: 1, messageId: "request" } as any),
      ev("text_delta", { agentId: "A", text: " second partial" } as any),
      ev("tombstone", { agentId: "A", messageId: "request" } as any),
    ]);
    expect(findAgent(s, "A").textBuffer).toBe("");
  });

  test("a correlated child start preserves main pointers, feed and sibling object identity", () => {
    const before = dispatch(INITIAL_STATE, [
      ...mainTurn(),
      ev("text_delta", { text: "parent" } as any),
      ev("thinking_delta", { text: "parent reasoning" } as any),
      startAgent("A"),
      startAgent("B"),
      ev("text_delta", { agentId: "B", text: "sibling" } as any),
    ]);
    const after = applyStreamEvent(
      before,
      ev("stream_request_start", {
        agentId: "A",
        turnNumber: 1,
        messageId: "child-request",
      } as any),
    );
    expect(after.streamingAssistantId).toBe(before.streamingAssistantId);
    expect(after.streamingThinkingId).toBe(before.streamingThinkingId);
    expect(findMainAssistant(after)).toBe(findMainAssistant(before));
    expect(findAgent(after, "B")).toBe(findAgent(before, "B"));
    expect(after.activeAgents).toBe(before.activeAgents);
    expect(after.messages).toHaveLength(before.messages.length);
    expect(findAgent(after, "A").textBuffer).toBe(findAgent(before, "A").textBuffer);
  });
});

describe("applyStreamEvent — interleaved file writers", () => {
  test("retains a later child Write when the agent card precedes the parent tool", () => {
    let state = appendUserMessage(INITIAL_STATE, "update shared file", 1);
    let clock = 10;
    const events: StreamEvent[] = [
      startAgent("writer-child"),
      ev("tool_use_start", {
        toolCall: {
          id: "parent-write",
          toolName: "Write",
          args: { file_path: "shared.ts", content: "parent" },
        },
      } as any),
      ev("tool_result", {
        result: { id: "parent-write", toolName: "Write", result: "ok" },
      } as any),
      ev("tool_use_start", {
        agentId: "writer-child",
        toolCall: {
          id: "child-write",
          toolName: "Write",
          args: { file_path: "shared.ts", content: "child" },
        },
      } as any),
      ev("tool_result", {
        agentId: "writer-child",
        result: { id: "child-write", toolName: "Write", result: "ok" },
      } as any),
      turnComplete,
    ];
    for (const event of events) state = applyStreamEvent(state, event, () => clock++);

    const childIndex = state.messages.findIndex((message) => message.kind === "agent");
    const parentIndex = state.messages.findIndex(
      (message) => message.kind === "tool" && message.id === "parent-write",
    );
    expect(childIndex).toBeLessThan(parentIndex);
    expect(findAgent(state, "writer-child").toolCalls[0]?.status).toBe("succeeded");
    const card = state.messages.find((message) => message.kind === "files_changed");
    expect(card?.kind).toBe("files_changed");
    if (card?.kind !== "files_changed") throw new Error("missing changed-files card");
    expect(card.files).toHaveLength(1);
    expect(card.files[0]?.count).toBe(2);
    const snapshot = card.sessionDiffs?.map((file) => file.diff).join("\n") ?? "";
    expect(snapshot).toContain("+child");
    expect(snapshot).toContain("+parent");
  });

  const writeEvents = (id: string, content: string, agentId?: string): StreamEvent[] => [
    ev("tool_use_start", {
      agentId,
      toolCall: { id, toolName: "Write", args: { file_path: "shared.ts", content } },
    } as any),
    ev("tool_result", { agentId, result: { id, toolName: "Write", result: "ok" } } as any),
  ];

  function summaryFor(events: StreamEvent[], now: () => number | undefined = () => undefined) {
    let state = appendUserMessage(INITIAL_STATE, "update shared file", 1);
    for (const event of [...events, turnComplete]) state = applyStreamEvent(state, event, now);
    const card = state.messages.find((message) => message.kind === "files_changed");
    if (card?.kind !== "files_changed") throw new Error("missing changed-files card");
    return card;
  }

  test("retains both writers with reversed events and equal or missing timestamps", () => {
    for (const childFirst of [false, true]) {
      for (const stamp of [100, undefined]) {
        const parent = writeEvents("parent-write", "parent");
        const child = writeEvents("child-write", "child", "writer-child");
        const card = summaryFor(
          [
            startAgent("writer-child"),
            ...(childFirst ? [...child, ...parent] : [...parent, ...child]),
          ],
          () => stamp,
        );
        expect(card.files).toEqual([{ path: "shared.ts", added: 2, removed: 0, count: 2 }]);
        expect(card.sessionDiffs).toHaveLength(1);
        const files = parseUnifiedDiff(card.sessionDiffs![0]!.diff);
        expect(files).toHaveLength(1);
        expect(files[0]?.hunks).toHaveLength(2);
        expect(files[0]?.hunks.flatMap((hunk) => hunk.lines.map((line) => line.text))).toEqual([
          "child",
          "parent",
        ]);
      }
    }
  });

  test("keeps both agents' successful writes instead of treating card order as execution order", () => {
    const card = summaryFor([
      startAgent("agent-a"),
      startAgent("agent-b"),
      ...writeEvents("b-write", "earlier-b", "agent-b"),
      ...writeEvents("a-write", "later-a", "agent-a"),
    ]);
    expect(card.sessionDiffs).toHaveLength(1);
    const diff = card.sessionDiffs![0]!.diff;
    expect(diff).toContain("+earlier-b");
    expect(diff).toContain("+later-a");
    expect(parseUnifiedDiff(diff)[0]?.hunks).toHaveLength(2);
  });

  test("does not cancel opposite edits from different writers without an established total order", () => {
    const edit = (
      id: string,
      oldText: string,
      newText: string,
      agentId?: string,
    ): StreamEvent[] => [
      ev("tool_use_start", {
        agentId,
        toolCall: {
          id,
          toolName: "Edit",
          args: { file_path: "shared.ts", old_string: oldText, new_string: newText },
        },
      } as any),
      ev("tool_result", { agentId, result: { id, toolName: "Edit", result: "ok" } } as any),
    ];
    const card = summaryFor([
      startAgent("writer-child"),
      ...edit("parent-edit", "a", "b"),
      ...edit("child-edit", "b", "a", "writer-child"),
    ]);
    expect(card.files).toEqual([{ path: "shared.ts", added: 2, removed: 2, count: 2 }]);
    const diff = card.sessionDiffs![0]!.diff;
    for (const line of ["-a", "+b", "-b", "+a"]) expect(diff).toContain(line);
    expect(parseUnifiedDiff(diff)[0]?.hunks).toHaveLength(2);
  });

  test("still composes one agent's sequential writes and ignores an unsuccessful other writer", () => {
    const card = summaryFor([
      startAgent("writer-child"),
      ...writeEvents("child-first", "intermediate", "writer-child"),
      ...writeEvents("parent-failed", "failed-parent").map((event) =>
        event.type === "tool_result"
          ? ({ ...event, result: { ...event.result, error: "write failed" } } as StreamEvent)
          : event,
      ),
      ...writeEvents("child-second", "final", "writer-child"),
    ]);
    expect(card.files).toEqual([{ path: "shared.ts", added: 1, removed: 0, count: 2 }]);
    const diff = card.sessionDiffs![0]!.diff;
    expect(diff).toContain("+final");
    expect(diff).not.toContain("intermediate");
    expect(diff).not.toContain("failed-parent");
    expect(parseUnifiedDiff(diff)[0]?.hunks).toHaveLength(1);
  });
});

describe("goal waiting for the user", () => {
  test("a wait_for_user progress marks the Goal and later progress clears it", () => {
    const set = dispatch(INITIAL_STATE, [
      ev("goal_set", { goalId: "g", revision: 1, objective: "安装面板", replaced: false } as never),
      ev("goal_progress", {
        goalId: "g",
        revision: 1,
        status: "not_met",
        round: 1,
        waitingForUser: "允许新增权限吗？",
      } as never),
    ]);
    expect(set.activeGoal?.waitingForUser).toBe("允许新增权限吗？");
    const moving = dispatch(set, [
      ev("goal_progress", { goalId: "g", revision: 1, status: "not_met", round: 2 } as never),
    ]);
    expect(moving.activeGoal?.waitingForUser).toBeUndefined();
  });

  test("a structured question reaches the Goal, and the stream keeps one record per question", () => {
    const detail = {
      level: "preference",
      questions: [
        {
          id: "release",
          header: "发版",
          question: "发哪个？",
          options: [{ label: "rc", description: "先验证" }, { label: "正式版" }],
          default: "正式版",
        },
      ],
    };
    const question = (round: number, text: string) =>
      ev("goal_progress", {
        goalId: "g",
        revision: 1,
        status: "not_met",
        round,
        gaps: "等待你的回复",
        waitingForUser: text,
        waitingForUserDetail: detail,
      } as never);
    const records = (state: typeof INITIAL_STATE) =>
      state.messages.filter((m) => m.kind === "goal_progress" && m.waitingForUser !== undefined);
    const asked = dispatch(INITIAL_STATE, [
      ev("goal_set", { goalId: "g", revision: 1, objective: "发布", replaced: false } as never),
      question(1, "发 rc 还是正式版？"),
    ]);
    expect(asked.activeGoal?.waitingDetail).toEqual(detail);
    expect(asked.activeGoal).not.toHaveProperty("waitingQuestions");
    expect(records(asked)).toMatchObject([{ waitingForUser: "发 rc 还是正式版？" }]);
    expect(records(asked)[0]).not.toHaveProperty("questionClosed");

    // Asked again while still open (a resumed run): still one record, still open.
    const reasked = dispatch(asked, [question(2, "发 rc 还是正式版？")]);
    expect(records(reasked)).toHaveLength(1);
    expect(records(reasked)[0]).toMatchObject({ round: 2 });
    expect(reasked.activeGoal?.waitingDetail).toEqual(detail);

    // The reply closes the record and clears the banner state.
    const replied = dispatch(reasked, [ev("session_user_message", { text: "rc" })]);
    expect(replied.activeGoal?.waitingForUser).toBeUndefined();
    expect(replied.activeGoal?.waitingDetail).toBeUndefined();
    expect(records(replied)).toMatchObject([{ questionClosed: true }]);

    // Later progress also closes it, and a different question gets its own record.
    const moved = dispatch(asked, [
      ev("goal_progress", { goalId: "g", revision: 1, status: "not_met", round: 2 } as never),
      question(3, "要发公告吗？"),
    ]);
    expect(moved.activeGoal?.waitingForUser).toBe("要发公告吗？");
    expect(records(moved)).toMatchObject([
      { waitingForUser: "发 rc 还是正式版？", questionClosed: true },
      { waitingForUser: "要发公告吗？" },
    ]);
  });

  test("a question the Goal runs beside stays open across markers and moves to the wait when it parks", () => {
    const detail = { level: "consent" };
    const marker = (round: number, extra: object) =>
      ev("goal_progress", {
        goalId: "g",
        revision: 1,
        status: "not_met",
        round,
        ...extra,
      } as never);
    const records = (state: typeof INITIAL_STATE) =>
      state.messages.filter((m) => m.kind === "goal_progress" && m.waitingForUser !== undefined);
    const asked = dispatch(INITIAL_STATE, [
      ev("goal_set", { goalId: "g", revision: 1, objective: "优化", replaced: false } as never),
      marker(1, { openQuestion: "可以推送吗？", openQuestionDetail: detail }),
    ]);
    expect(asked.activeGoal).toMatchObject({ openQuestion: "可以推送吗？", openDetail: detail });
    expect(asked.activeGoal?.waitingForUser).toBeUndefined();
    // The stream records it once, as asked: the Goal is not waiting on it.
    expect(records(asked)).toMatchObject([
      { waitingForUser: "可以推送吗？", questionClosed: true },
    ]);

    // Later markers repeat it: still open, no second record.
    const working = dispatch(asked, [
      marker(2, { gaps: "继续", openQuestion: "可以推送吗？", openQuestionDetail: detail }),
    ]);
    expect(working.activeGoal?.openQuestion).toBe("可以推送吗？");
    expect(records(working)).toHaveLength(1);

    // Parked on it: the question becomes the wait.
    const parked = dispatch(working, [
      marker(3, {
        gaps: "等待你的回复",
        waitingForUser: "可以推送吗？",
        waitingForUserDetail: detail,
      }),
    ]);
    expect(parked.activeGoal).toMatchObject({
      waitingForUser: "可以推送吗？",
      waitingDetail: detail,
    });
    expect(parked.activeGoal?.openQuestion).toBeUndefined();

    // A reply while it still runs beside the question answers it.
    const replied = dispatch(working, [ev("session_user_message", { text: "同意" })]);
    expect(replied.activeGoal?.openQuestion).toBeUndefined();
    expect(replied.activeGoal?.openDetail).toBeUndefined();
  });

  test("the user's reply clears the wait even before any new progress", () => {
    const waiting = dispatch(INITIAL_STATE, [
      ev("goal_set", { goalId: "g", revision: 1, objective: "优化设计", replaced: false } as never),
      ev("goal_progress", {
        goalId: "g",
        revision: 1,
        status: "not_met",
        round: 3,
        waitingForUser: "需要你允许启动测试窗口",
      } as never),
    ]);
    // A background notification injected by the host is not the user's reply.
    const injected = dispatch(waiting, [
      ev("session_user_message", { text: "<system-reminder>…</system-reminder>", injected: true }),
    ]);
    expect(injected.activeGoal?.waitingForUser).toBe("需要你允许启动测试窗口");
    const replied = dispatch(waiting, [ev("session_user_message", { text: "允许" })]);
    expect(replied.activeGoal?.waitingForUser).toBeUndefined();
    expect(replied.activeGoal?.objective).toBe("优化设计");
  });

  test("a delayed echo of an accepted user message does not answer a newer question", () => {
    const waiting = dispatch(INITIAL_STATE, [
      ev("goal_set", { goalId: "g", revision: 1, objective: "优化设计", replaced: false } as never),
      ev("session_user_message", { text: "开始优化", clientMessageId: "earlier" }),
      ev("goal_progress", {
        goalId: "g",
        revision: 1,
        status: "not_met",
        round: 3,
        waitingForUser: "这处效果可以接受吗？",
      } as never),
    ]);
    const echoed = dispatch(waiting, [
      ev("session_user_message", { text: "开始优化", clientMessageId: "earlier" }),
    ]);
    expect(echoed.activeGoal?.waitingForUser).toBe("这处效果可以接受吗？");
    expect(echoed.messages.filter((m) => m.kind === "user")).toHaveLength(1);

    const queued = appendUserMessage(
      waiting,
      "这处可接受",
      100,
      false,
      false,
      undefined,
      true,
      "reply",
    );
    expect(queued.activeGoal?.waitingForUser).toBe("这处效果可以接受吗？");
    const accepted = appendUserMessage(
      queued,
      "这处可接受",
      200,
      false,
      false,
      undefined,
      false,
      "reply",
    );
    expect(accepted.activeGoal?.waitingForUser).toBeUndefined();
    expect(accepted.messages.filter((m) => m.kind === "user")).toHaveLength(2);
  });
});

describe("thinking rows settle when the model moves on", () => {
  const thinking = (s: MessagesReducerState) =>
    s.messages.flatMap((m) => (m.kind === "thinking" ? [{ text: m.text, done: m.done }] : []));
  const tool = (id: string) =>
    ev("tool_use_start", { toolCall: { id, toolName: "Bash", args: {} } } as any);

  test("an earlier request's thinking is sealed by the next request and stays sealed", () => {
    const mid = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1 } as any),
      ev("thinking_delta", { text: "step one" } as any),
      tool("t1"),
      ev("tool_result", { toolCallId: "t1", result: "ok" } as any),
      ev("stream_request_start", { turnNumber: 1 } as any),
      ev("thinking_delta", { text: "step two" } as any),
    ]);
    expect(thinking(mid)).toEqual([
      { text: "step one", done: true },
      { text: "step two", done: false },
    ]);
    const end = dispatch(mid, [ev("turn_complete", { reason: "completed" } as any)]);
    expect(thinking(end)).toEqual([
      { text: "step one", done: true },
      { text: "step two", done: true },
    ]);
  });

  test("answer text and tool calls end the reasoning that preceded them", () => {
    const start = [
      ev("stream_request_start", { turnNumber: 1 } as any),
      ev("thinking_delta", { text: "plan" } as any),
    ];
    expect(
      thinking(dispatch(INITIAL_STATE, [...start, ev("text_delta", { text: "answer" } as any)])),
    ).toEqual([{ text: "plan", done: true }]);
    expect(thinking(dispatch(INITIAL_STATE, [...start, tool("t1")]))).toEqual([
      { text: "plan", done: true },
    ]);
  });

  test("a single-stream runtime that resumes thinking after a tool opens a new row in order", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1 } as any),
      ev("thinking_delta", { text: "first" } as any),
      tool("t1"),
      ev("tool_result", { toolCallId: "t1", result: "ok" } as any),
      ev("thinking_delta", { text: "second" } as any),
    ]);
    expect(thinking(s)).toEqual([
      { text: "first", done: true },
      { text: "second", done: false },
    ]);
    const firstIndex = s.messages.findIndex((m) => m.kind === "thinking" && m.text === "first");
    const toolIndex = s.messages.findIndex((m) => m.kind === "tool" && m.id === "t1");
    const secondIndex = s.messages.findIndex((m) => m.kind === "thinking" && m.text === "second");
    expect(firstIndex).toBeLessThan(toolIndex);
    expect(toolIndex).toBeLessThan(secondIndex);
  });

  test("an error that clears the pointer seals the live thinking row", () => {
    const s = dispatch(INITIAL_STATE, [
      ev("stream_request_start", { turnNumber: 1 } as any),
      ev("thinking_delta", { text: "halfway" } as any),
      ev("error", { error: "provider exploded" } as any),
    ]);
    expect(s.streamingThinkingId).toBeNull();
    expect(thinking(s)).toEqual([{ text: "halfway", done: true }]);
  });
});

describe("goal waits and goal time (reducer)", () => {
  const at = (timestamp: number, event: StreamEvent) => ({ ...event, timestamp }) as StreamEvent;
  const goalSet = ev("goal_set", {
    objective: "g",
    goalId: "g1",
    revision: 1,
    replaced: false,
  } as never);
  const started = ev("session_started", { sessionId: "s" } as never);
  const completed = ev("turn_complete", { reason: "completed" } as never);
  const waitMarker = (s: MessagesReducerState) =>
    s.messages.find((m) => m.kind === "goal_progress") as GoalProgressMessage;

  test("a background wait stays open until the next run, and the goal clock runs through it", () => {
    const tasks = [{ kind: "job", label: "DriveAgent(codex): 修样式" }];
    let s = dispatch(INITIAL_STATE, [
      at(1_000, goalSet),
      at(1_000, started),
      at(
        61_000,
        ev("goal_progress", {
          goalId: "g1",
          revision: 1,
          status: "not_met",
          round: 4,
          waiting: { kind: "background_work", sinceMs: 61_000, tasks },
          progress: { rounds: 4, activeMs: 300_000, atMs: 61_000 },
        } as never),
      ),
      at(61_500, completed),
    ]);
    expect(waitMarker(s)).toMatchObject({ round: 4, waiting: { sinceMs: 61_000, tasks } });
    expect(waitMarker(s).waitEndedAtMs).toBeUndefined();
    // The run ended, but a background wait keeps the goal clock running.
    expect(goalElapsedMs(s.activeGoal!, 661_000)).toBe(900_000);

    s = dispatch(s, [at(661_000, started)]);
    expect(waitMarker(s).waitEndedAtMs).toBe(661_000);
    expect(goalElapsedMs(s.activeGoal!, 671_000)).toBe(910_000);

    s = dispatch(s, [at(671_000, completed)]);
    expect(s.activeGoal).toMatchObject({ activeMs: 910_000 });
    expect(s.activeGoal?.clockSinceMs).toBeUndefined();
    expect(goalElapsedMs(s.activeGoal!, 9_999_999)).toBe(910_000);
  });

  test("waiting for the user and pausing stop the goal clock", () => {
    let s = dispatch(INITIAL_STATE, [
      at(0, goalSet),
      at(0, started),
      at(
        10_000,
        ev("goal_progress", {
          goalId: "g1",
          revision: 1,
          status: "not_met",
          round: 1,
          waitingForUser: "要发布吗？",
          progress: { rounds: 1, activeMs: 10_000, atMs: 10_000 },
        } as never),
      ),
      at(10_100, completed),
    ]);
    expect(goalElapsedMs(s.activeGoal!, 99_000)).toBe(10_000);

    s = dispatch(s, [
      at(19_000, ev("session_user_message", { text: "可以" })),
      at(20_000, started),
      at(
        30_000,
        ev("goal_updated", { objective: "g", goalId: "g1", revision: 2, paused: true } as never),
      ),
    ]);
    expect(s.activeGoal).toMatchObject({ paused: true, round: 1 });
    expect(goalElapsedMs(s.activeGoal!, 99_000)).toBe(20_000);
  });

  test("restoring goal metadata preserves a user wait until an actual reply starts a new run", () => {
    let s = dispatch(INITIAL_STATE, [
      at(0, goalSet),
      at(0, started),
      at(
        10_000,
        ev("goal_progress", {
          goalId: "g1",
          revision: 1,
          status: "not_met",
          round: 1,
          waitingForUser: "这处效果可以接受吗？",
          progress: { rounds: 1, activeMs: 10_000, atMs: 10_000 },
        } as never),
      ),
      at(10_100, completed),
      at(
        60_000,
        ev("goal_updated", { objective: "g", goalId: "g1", revision: 1, paused: false } as never),
      ),
      at(70_000, ev("session_user_message", { text: "后台任务完成", injected: true })),
      at(70_000, started),
      at(71_000, completed),
    ]);
    expect(s.activeGoal?.waitingForUser).toBe("这处效果可以接受吗？");
    expect(goalElapsedMs(s.activeGoal!, 90_000)).toBe(10_000);

    // The local composer adds its bubble before core emits session_started.
    // Core's journaled user event need not also be delivered to the live UI.
    s = appendUserMessage(s, "这处可接受", 100_000);
    expect(s.activeGoal?.waitingForUser).toBeUndefined();
    expect(goalElapsedMs(s.activeGoal!, 100_500)).toBe(10_000);
    s = dispatch(s, [at(101_000, started), at(106_000, completed)]);
    expect(goalElapsedMs(s.activeGoal!, 999_000)).toBe(15_000);
  });

  test("progress after a pause does not restart the goal clock", () => {
    const s = dispatch(INITIAL_STATE, [
      at(0, goalSet),
      at(0, started),
      at(
        10_000,
        ev("goal_updated", { objective: "g", goalId: "g1", revision: 2, paused: true } as never),
      ),
      at(
        10_000,
        ev("goal_progress", {
          goalId: "g1",
          revision: 2,
          status: "not_met",
          round: 1,
          progress: { rounds: 1, activeMs: 10_000, atMs: 10_000 },
        } as never),
      ),
      at(20_000, completed),
    ]);
    expect(s.activeGoal?.paused).toBe(true);
    expect(s.activeGoal?.clockSinceMs).toBeUndefined();
    expect(goalElapsedMs(s.activeGoal!, 99_000)).toBe(10_000);
  });

  test("an older goal with unknown accounting stays unknown through wait and resume", () => {
    const legacy = {
      ...INITIAL_STATE,
      activeGoal: {
        goalId: "g1",
        revision: 1,
        objective: "g",
        round: 1,
        paused: false,
        setAtMs: 1,
        waitingForUser: "确认显示效果",
      },
    };
    let s = dispatch(legacy, [
      at(
        100_000,
        ev("goal_updated", { objective: "g", goalId: "g1", revision: 1, paused: false } as never),
      ),
    ]);
    expect(s.activeGoal?.waitingForUser).toBe("确认显示效果");
    expect(goalElapsedMs(s.activeGoal!, 100_000)).toBeUndefined();
    s = dispatch(s, [
      at(110_000, ev("session_user_message", { text: "确认" })),
      at(111_000, started),
      at(115_000, completed),
    ]);
    expect(goalElapsedMs(s.activeGoal!, 999_000)).toBeUndefined();
    s = dispatch(s, [
      at(
        120_000,
        ev("goal_progress", {
          goalId: "g1",
          revision: 1,
          status: "not_met",
          round: 2,
          waitingForUser: "还有需要调整的吗？",
          progress: { rounds: 2, activeMs: 4_000, atMs: 120_000 },
        } as never),
      ),
    ]);
    expect(goalElapsedMs(s.activeGoal!, 999_000)).toBe(4_000);
  });

  test("clearing the goal ends a still-open wait marker", () => {
    const s = dispatch(INITIAL_STATE, [
      at(0, goalSet),
      at(
        5_000,
        ev("goal_progress", {
          goalId: "g1",
          revision: 1,
          status: "not_met",
          round: 1,
          waiting: { kind: "background_work", sinceMs: 5_000 },
        } as never),
      ),
      at(9_000, ev("goal_cleared", { goalId: "g1", revision: 1 } as never)),
    ]);
    expect(waitMarker(s).waitEndedAtMs).toBe(9_000);
    expect(s.activeGoal).toBeNull();
  });
});

test("a refusal adds one provider status on live delivery and replay", () => {
  const stopped = {
    type: "turn_complete",
    runId: "r",
    reason: "completed",
    outcome: { didWork: false, backgroundPending: false, modelStop: "refused" },
  } as const;
  const s = applyStreamEvent(
    applyStreamEvent(appendUserMessage(INITIAL_STATE, "Question"), stopped),
    stopped,
  );
  expect(s.messages.filter((item) => item.kind === "system")).toEqual([
    expect.objectContaining({ text: "模型拒绝了这次请求。" }),
  ]);
  expect(s.messages[0]).toMatchObject({ turnTiming: { completed: true, completedCleanly: false } });
});

test("decision journal replays do not duplicate live cards or take over the active turn", () => {
  const state = applyStreamEvent(INITIAL_STATE, {
    type: "session_user_message",
    sessionId: "s",
    text: "hello",
    clientMessageId: "m",
  });
  for (const event of [
    { type: "approval_requested", requestId: "a", toolName: "Write", action: "one prompt" },
    {
      type: "approval_resolved",
      requestId: "a",
      decision: "approved",
      decidedBy: { kind: "user", surface: "mobile" },
    },
    { type: "question_closed", requestId: "q", outcome: "withdrawn" },
  ] as const) {
    const replay = { ...event, runId: "old", clientMessageId: "m" };
    expect(applyStreamEvent(applyStreamEvent(state, replay), replay)).toBe(state);
  }
});
