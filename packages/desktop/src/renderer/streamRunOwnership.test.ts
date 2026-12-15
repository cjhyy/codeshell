import { describe, expect, test } from "bun:test";
import type { StreamEvent } from "@cjhyy/code-shell-core";
import {
  INITIAL_STATE,
  applyStreamEvent,
  appendTurnEndMessage,
  appendUserMessage,
  isCurrentStreamRunEvent,
  type MessagesReducerState,
} from "./types";

const identity = (name: string) => ({ runId: `run-${name}`, clientMessageId: `input-${name}` });
function event(state: MessagesReducerState, name: string, payload: StreamEvent) {
  return applyStreamEvent(state, { ...payload, ...identity(name) }, () => 100);
}
function user(state: MessagesReducerState, name: string) {
  return appendUserMessage(state, name, 1, false, false, undefined, false, `input-${name}`);
}
function start(state: MessagesReducerState, name: string) {
  state = event(state, name, { type: "session_started", sessionId: "session", promptTokens: 0 });
  return event(state, name, {
    type: "stream_request_start",
    turnNumber: 1,
    messageId: `assistant-${name}`,
  });
}
function usage(state: MessagesReducerState, name: string, tokens: number, cached = 0) {
  return event(state, name, {
    type: "usage_update",
    promptTokens: tokens,
    singleTurnPromptTokens: tokens,
    singleTurnCacheReadTokens: cached,
  });
}
function usageBetweenUsers(state: MessagesReducerState, name: string) {
  const start = state.messages.findIndex(
    (message) => message.kind === "user" && message.text === name,
  );
  const next = state.messages.findIndex(
    (message, index) => index > start && message.kind === "user",
  );
  return state.messages
    .slice(start, next < 0 ? undefined : next)
    .filter((message) => message.kind === "turn_usage");
}

describe("stream run ownership", () => {
  test("late legacy usage cannot restore mixed auxiliary cache totals", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = event(state, "a", {
      type: "usage_update",
      cacheUsageVersion: 1,
      promptTokens: 1000,
      singleTurnPromptTokens: 1000,
      singleTurnCacheReadTokens: 800,
      cumulativePromptTokens: 1000,
      cumulativeCacheReadTokens: 800,
    });
    state = event(state, "a", {
      type: "usage_update",
      promptTokens: 0,
      singleTurnPromptTokens: 1500,
      singleTurnCacheReadTokens: 900,
      cumulativePromptTokens: 1500,
      cumulativeCacheReadTokens: 900,
    });
    expect(state).toMatchObject({
      cacheUsageVersion: 1,
      singleTurnPromptTokens: 1000,
      singleTurnCacheReadTokens: 800,
      cumulativePromptTokens: 1000,
      cumulativeCacheReadTokens: 800,
    });
  });

  test("the footer uses whole-run snapshots across model steps without adding them twice", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = usage(state, "a", 1000, 800);
    state = event(state, "a", {
      type: "usage_update",
      promptTokens: 300,
      singleTurnPromptTokens: 1300,
      singleTurnCacheReadTokens: 900,
      singleTurnCacheCreationTokens: 50,
    });
    state = event(state, "a", {
      type: "stream_request_start",
      turnNumber: 2,
      messageId: "assistant-a-step-2",
    });
    state = event(state, "a", {
      type: "usage_update",
      promptTokens: 2000,
      singleTurnPromptTokens: 3300,
      singleTurnCacheReadTokens: 2500,
      singleTurnCacheCreationTokens: 100,
    });
    // Context estimates and session totals must not overwrite the turn total.
    state = event(state, "a", { type: "usage_update", promptTokens: 2100 });
    state = event(state, "a", {
      type: "usage_update",
      promptTokens: 53_300,
      cumulativePromptTokens: 53_300,
    });
    // Final settlement also includes auxiliary calls, without a context reading.
    const settled: StreamEvent = {
      type: "usage_update",
      promptTokens: 0,
      singleTurnPromptTokens: 3400,
      singleTurnCacheReadTokens: 2550,
      singleTurnCacheCreationTokens: 120,
    };
    state = event(event(state, "a", settled), "a", settled);
    state = event(state, "a", { type: "turn_complete", reason: "completed" });
    expect(state.promptTokens).toBe(2100);
    expect(usageBetweenUsers(state, "a")).toMatchObject([
      { promptTokens: 3400, cacheReadTokens: 2550, cacheCreationTokens: 120 },
    ]);

    state = start(user(state, "b"), "b");
    state = usage(state, "b", 42, 10);
    state = event(state, "b", { type: "turn_complete", reason: "completed" });
    expect(usageBetweenUsers(state, "a")).toMatchObject([{ promptTokens: 3400 }]);
    expect(usageBetweenUsers(state, "b")).toMatchObject([
      { promptTokens: 42, cacheReadTokens: 10, cacheCreationTokens: 0 },
    ]);
  });

  test("Stop after injected guidance still updates the original run's usage", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = usage(state, "a", 100);
    state = applyStreamEvent(state, { type: "steer_injected", id: "steer", text: "guidance" });
    state = appendTurnEndMessage(state, "stopped");
    state = usage(state, "a", 120);
    expect(state.messages.filter((message) => message.kind === "turn_usage")).toMatchObject([
      { promptTokens: 120 },
    ]);
  });
  test("stop then immediate resend keeps old usage before the new user, including late updates", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = event(state, "a", { type: "text_delta", text: "old partial" });
    state = usage(state, "a", 108_800, 99_800);
    state = appendTurnEndMessage(state, "stopped", 33_000);
    expect(usageBetweenUsers(state, "a")).toMatchObject([
      { promptTokens: 108_800, cacheReadTokens: 99_800 },
    ]);
    state = user(state, "b");
    state = event(state, "a", { type: "text_delta", text: " tail" });
    state = event(state, "a", { type: "text_delta", text: " retained" });
    state = event(state, "a", { type: "turn_complete", reason: "aborted_streaming" });
    expect(state.messages.find((message) => message.id === "assistant-a")).toMatchObject({
      text: "old partial tail retained",
      done: true,
    });
    expect(usageBetweenUsers(state, "b")).toEqual([]);
    expect(usageBetweenUsers(state, "a")).toMatchObject([{ promptTokens: 108_800 }]);
    expect(
      isCurrentStreamRunEvent(state, {
        type: "turn_complete",
        reason: "aborted_streaming",
        ...identity("a"),
      }),
    ).toBe(false);
    state = start(state, "b");
    state = usage(state, "b", 42, 10);
    expect(usageBetweenUsers(state, "b")).toEqual([]);
    state = usage(state, "a", 108_900, 99_900);
    expect(state.singleTurnPromptTokens).toBe(42);
    expect(state.streamingAssistantId).toBe("assistant-b");
    expect(usageBetweenUsers(state, "a")).toMatchObject([
      { promptTokens: 108_900, cacheReadTokens: 99_900 },
    ]);
    state = event(state, "b", { type: "turn_complete", reason: "completed" });
    expect(usageBetweenUsers(state, "b")).toMatchObject([
      { promptTokens: 42, cacheReadTokens: 10 },
    ]);
    expect(usageBetweenUsers(state, "a")).toHaveLength(1);
  });

  test("late old completion does not finalize the new assistant, tool, thinking or foreground agent", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = usage(state, "a", 100);
    state = appendTurnEndMessage(state, "stopped");
    state = start(user(state, "b"), "b");
    state = event(state, "b", {
      type: "tool_use_start",
      toolCall: { id: "new-tool", toolName: "Read", args: {} },
    });
    state = event(state, "b", {
      type: "stream_request_start",
      turnNumber: 2,
      messageId: "new-assistant",
    });
    state = event(state, "b", { type: "thinking_delta", text: "new reasoning" });
    state = applyStreamEvent(
      state,
      { type: "agent_start", agentId: "new-agent", description: "new work" },
      () => 200,
    );
    const newThinking = state.streamingThinkingId;
    const newAgent = state.messages[state.agentMessageIndex["new-agent"]!];
    state = event(state, "a", { type: "turn_complete", reason: "completed" });
    expect(state.streamingAssistantId).toBe("new-assistant");
    expect(state.streamingThinkingId).toBe(newThinking);
    expect(state.turnEpoch).toBe(0);
    expect(state.messages.find((message) => message.id === "new-assistant")).toMatchObject({
      done: false,
    });
    expect(state.messages.find((message) => message.id === "new-tool")).toMatchObject({
      status: "running",
    });
    expect(state.messages.find((message) => message.id === newThinking)).toMatchObject({
      done: false,
    });
    expect(state.activeAgents["new-agent"]).toBeDefined();
    expect(state.messages[state.agentMessageIndex["new-agent"]!]).toBe(newAgent);
    state = event(state, "a", { type: "error", error: "late old failure" });
    expect(state.streamingAssistantId).toBe("new-assistant");
    expect(
      state.messages.findIndex(
        (message) => message.kind === "system" && message.text.includes("late old failure"),
      ),
    ).toBeLessThan(
      state.messages.findIndex((message) => message.kind === "user" && message.text === "b"),
    );
  });

  test("a new zero-usage run cannot inherit the previous run's spend", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = usage(state, "a", 500);
    state = event(state, "a", { type: "turn_complete", reason: "completed" });
    state = start(user(state, "b"), "b");
    state = event(state, "b", { type: "turn_complete", reason: "aborted_streaming" });
    expect(usageBetweenUsers(state, "a")).toMatchObject([{ promptTokens: 500 }]);
    expect(usageBetweenUsers(state, "b")).toEqual([]);
    expect(state.singleTurnPromptTokens).toBe(0);
  });

  test("identity-free legacy terminal events stay with the run until its successor starts", () => {
    let state = appendUserMessage(INITIAL_STATE, "a");
    state = applyStreamEvent(state, {
      type: "session_started",
      sessionId: "session",
      promptTokens: 0,
    });
    state = applyStreamEvent(state, {
      type: "usage_update",
      promptTokens: 100,
      singleTurnPromptTokens: 100,
    });
    state = appendTurnEndMessage(state, "stopped");
    state = appendUserMessage(state, "b");
    state = applyStreamEvent(state, { type: "turn_complete", reason: "aborted_streaming" });
    expect(usageBetweenUsers(state, "a")).toMatchObject([{ promptTokens: 100 }]);
    expect(usageBetweenUsers(state, "b")).toEqual([]);
    state = applyStreamEvent(state, {
      type: "stream_request_start",
      turnNumber: 1,
      messageId: "legacy-new",
    });
    state = applyStreamEvent(state, { type: "text_delta", text: "new legacy reply" });
    expect(state.streamingAssistantId).toBe("legacy-new");
    expect(state.messages.at(-1)).toMatchObject({ kind: "assistant", text: "new legacy reply" });
  });

  test("matching client identity cannot make an older run finalize a newer run on the same user", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = applyStreamEvent(state, {
      type: "session_started",
      sessionId: "session",
      promptTokens: 0,
      runId: "continuation",
      clientMessageId: "input-a",
    });
    expect(
      isCurrentStreamRunEvent(state, {
        type: "turn_complete",
        reason: "completed",
        ...identity("a"),
      }),
    ).toBe(false);
    expect(
      isCurrentStreamRunEvent(state, {
        type: "turn_complete",
        reason: "completed",
        runId: "continuation",
        clientMessageId: "input-a",
      }),
    ).toBe(true);
  });
});

describe("a Goal answer given while its run is still going", () => {
  // s-mxoa4r54: the answer to an open consent question arrived mid-run; the
  // run's later markers, including the next question, never reached the Goal.
  function askedMidRun(withinRun: boolean | undefined) {
    let state = applyStreamEvent(
      INITIAL_STATE,
      { type: "goal_set", goalId: "goal", revision: 6, objective: "Sign up", replaced: false },
      () => 1,
    );
    state = start(user(state, "a"), "a");
    state = event(state, "a", {
      type: "goal_progress",
      goalId: "goal",
      revision: 6,
      status: "not_met",
      round: 47,
      openQuestion: "Authorize Box?",
    } as StreamEvent);
    state = applyStreamEvent(
      state,
      {
        type: "session_user_message",
        sessionId: "session",
        text: "同意",
        clientMessageId: "answer-1",
        runId: "run-a",
        ...(withinRun === undefined ? {} : { withinRun }),
      } as StreamEvent,
      () => 100,
    );
    state = event(state, "a", {
      type: "stream_request_start",
      turnNumber: 2,
      messageId: "assistant-a-2",
    });
    state = event(state, "a", { type: "text_delta", text: "Checked Box." } as StreamEvent);
    state = event(state, "a", {
      type: "goal_progress",
      goalId: "goal",
      revision: 6,
      status: "not_met",
      round: 49,
      waitingForUser: "Fill the Box email?",
    } as StreamEvent);
    return event(state, "a", { type: "turn_complete", reason: "completed" } as StreamEvent);
  }

  test("the next question and round reach the Goal", () => {
    const state = askedMidRun(true);
    expect(state.activeGoal).toMatchObject({ round: 49, waitingForUser: "Fill the Box email?" });
    expect(state.activeGoal?.openQuestion).toBeUndefined();
  });

  test("the answer stays inside its run, before the run's later output", () => {
    const state = askedMidRun(true);
    const answer = state.messages.findIndex((m) => m.kind === "user" && m.text === "同意");
    const reply = state.messages.findIndex(
      (m) => m.kind === "assistant" && m.text.includes("Checked Box."),
    );
    expect(answer).toBeGreaterThan(0);
    expect(reply).toBeGreaterThan(answer);
    expect(state.messages[answer]).toMatchObject({ injected: true });
  });

  test("the answer closes the question it answered", () => {
    let state = askedMidRun(true);
    expect(state.activeGoal?.openQuestion).toBeUndefined();
    state = applyStreamEvent(
      INITIAL_STATE,
      { type: "goal_set", goalId: "goal", revision: 6, objective: "Sign up", replaced: false },
      () => 1,
    );
    state = start(user(state, "a"), "a");
    state = event(state, "a", {
      type: "goal_progress",
      goalId: "goal",
      revision: 6,
      status: "not_met",
      round: 47,
      openQuestion: "Authorize Box?",
    } as StreamEvent);
    state = applyStreamEvent(
      state,
      {
        type: "session_user_message",
        sessionId: "session",
        text: "同意",
        clientMessageId: "answer-1",
        withinRun: true,
      } as StreamEvent,
      () => 100,
    );
    expect(state.activeGoal?.openQuestion).toBeUndefined();
  });

  test("an answer recorded before the marker existed still leaves the next question visible", () => {
    const state = askedMidRun(undefined);
    expect(state.activeGoal).toMatchObject({ round: 49, waitingForUser: "Fill the Box email?" });
  });
});

describe("answers within a running Goal", () => {
  const answer: StreamEvent = {
    type: "session_user_message",
    sessionId: "session",
    runId: "run-a",
    clientMessageId: "choice",
    text: "answer",
  };

  test.each([true, false])("the same stream continues below the answer (client id %s)", (named) => {
    const run = named ? identity("a") : { runId: "run-a" };
    let state = user(INITIAL_STATE, "a");
    const push = (payload: StreamEvent) => {
      state = applyStreamEvent(state, { ...payload, ...run });
    };
    push({ type: "session_started", sessionId: "session", promptTokens: 0 });
    push({ type: "stream_request_start", turnNumber: 1 });
    push({ type: "text_delta", text: "before" });
    push({ type: "thinking_delta", text: "old" });
    push({ type: "usage_update", promptTokens: 42, singleTurnPromptTokens: 42 });
    state = applyStreamEvent(state, answer);
    push({ type: "thinking_delta", text: "next" });
    push({ type: "text_delta", text: "after" });
    state = applyStreamEvent(state, answer);
    push({ type: "text_delta", text: "!" });
    push({ type: "tool_use_start", toolCall: { id: "t", toolName: "Read", args: {} } });
    push({ type: "tool_result", result: { id: "t", result: "read" } });
    push({ type: "text_delta", text: "result" });
    const end = { type: "turn_complete", reason: "completed", ...run } as const;
    expect(state.messages).toMatchObject([
      { kind: "user", text: "a" },
      { kind: "assistant", text: "before", done: true },
      { kind: "thinking", text: "old", done: true },
      { kind: "user", text: "answer" },
      { kind: "thinking", text: "next", done: true },
      { kind: "assistant", text: "after!", done: true },
      { kind: "tool", id: "t", result: "read" },
      { kind: "assistant", text: "result" },
    ]);
    expect(isCurrentStreamRunEvent(state, end)).toBe(true);
    push(end);
    expect(state.turnEpoch).toBe(1);
    expect(usageBetweenUsers(state, "answer")).toMatchObject([{ promptTokens: 42 }]);
  });

  test.each([false, true])(
    "the first text after an answer can arrive after Stop (resend %s)",
    (resend) => {
      let state = start(user(INITIAL_STATE, "a"), "a");
      state = event(state, "a", { type: "text_delta", text: "question" });
      state = applyStreamEvent(state, answer);
      state = appendTurnEndMessage(state, "stopped");
      if (resend) state = start(user(state, "b"), "b");
      state = event(state, "a", { type: "text_delta", text: "late" });
      state = event(state, "a", { type: "text_delta", text: " reply" });
      expect(state.messages.slice(0, 5)).toMatchObject([
        { kind: "user", text: "a" },
        { kind: "assistant", text: "question", done: true },
        { kind: "user", text: "answer" },
        { kind: "assistant", text: "late reply", done: true },
        { kind: "turn_end", reason: "stopped" },
      ]);
      expect(state.streamingAssistantId).toBe(resend ? "assistant-b" : null);
    },
  );

  test.each([false, true])("a tool splits late Goal text before Stop (late tool %s)", (late) => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = event(state, "a", { type: "text_delta", text: "question" });
    state = applyStreamEvent(state, answer);
    state = event(state, "a", { type: "text_delta", text: "checking" });
    const tool = {
      type: "tool_use_start",
      toolCall: { id: "old-tool", toolName: "Read", args: {} },
    } as const;
    if (!late) state = event(state, "a", tool);
    state = start(user(appendTurnEndMessage(state, "stopped"), "b"), "b");
    if (late) {
      state = event(state, "a", tool);
      expect(state.messages.find((m) => m.id === "old-tool")).toMatchObject({
        status: "cancelled",
      });
    }
    state = event(state, "a", { type: "tool_result", result: { id: "old-tool", result: "read" } });
    if (late) {
      state = event(state, "a", { type: "thinking_delta", text: "check" });
      state = event(state, "a", { type: "thinking_delta", text: "ed" });
    }
    state = event(state, "a", { type: "text_delta", text: "late" });
    state = event(state, "a", { type: "text_delta", text: " reply" });
    expect(state.messages.slice(1)).toMatchObject([
      { kind: "assistant", text: "question", done: true },
      { kind: "user", text: "answer" },
      { kind: "assistant", text: "checking", done: true },
      { kind: "tool", id: "old-tool", result: "read", status: "succeeded" },
      ...(late ? [{ kind: "thinking", text: "checked", done: true }] : []),
      { kind: "assistant", text: "late reply", done: true },
      { kind: "turn_end", reason: "stopped" },
      { kind: "user", text: "b" },
      { kind: "assistant", id: "assistant-b", done: false },
    ]);
    expect(state.streamingAssistantId).toBe("assistant-b");
  });

  test.each([false, true])(
    "a delayed native request and its canonical answer stay sealed before Stop (resend %s)",
    (resend) => {
      let state = start(user(INITIAL_STATE, "a"), "a");
      state = event(state, "a", { type: "text_delta", text: "question" });
      state = applyStreamEvent(state, answer);
      state = appendTurnEndMessage(state, "stopped");
      if (resend) state = start(user(state, "b"), "b");
      state = event(state, "a", {
        type: "stream_request_start",
        turnNumber: 2,
        messageId: "reply-a",
      });
      expect(state.streamingAssistantId).toBe(resend ? "assistant-b" : null);
      state = event(state, "a", { type: "thinking_delta", text: "checking" });
      state = event(state, "a", { type: "text_delta", text: "partial" });
      state = event(state, "a", {
        type: "assistant_message",
        messageId: "reply-a",
        message: { role: "assistant", content: "canonical" },
      });
      expect(state.messages.slice(1)).toMatchObject([
        { kind: "assistant", text: "question", done: true },
        { kind: "user", text: "answer" },
        { kind: "thinking", text: "checking", done: true },
        { kind: "assistant", id: "reply-a", text: "canonical", done: true },
        { kind: "turn_end", reason: "stopped" },
        ...(resend
          ? [
              { kind: "user", text: "b" },
              { id: "assistant-b", done: false },
            ]
          : []),
      ]);
      expect(state.streamingAssistantId).toBe(resend ? "assistant-b" : null);
    },
  );

  test.each([false, true])(
    "a replayed step after the stopped run's terminal stays sealed (resend %s)",
    (resend) => {
      let state = start(user(INITIAL_STATE, "a"), "a");
      state = applyStreamEvent(state, answer);
      state = appendTurnEndMessage(state, "stopped");
      state = event(state, "a", { type: "turn_complete", reason: "aborted_streaming" });
      if (resend) state = start(user(state, "b"), "b");
      state = event(state, "a", {
        type: "stream_request_start",
        turnNumber: 2,
        messageId: "late",
      });
      state = event(state, "a", { type: "text_delta", text: "draft" });
      const final = {
        type: "assistant_message",
        messageId: "late",
        message: { role: "assistant", content: "canonical" },
      } as const;
      state = event(event(state, "a", final), "a", final);
      expect(state.streamingAssistantId).toBe(resend ? "assistant-b" : null);
      expect(state.messages.slice(-2 - (resend ? 2 : 0))).toMatchObject([
        { kind: "assistant", id: "late", text: "canonical", done: true },
        { kind: "turn_end", reason: "stopped" },
        ...(resend
          ? [
              { kind: "user", text: "b" },
              { id: "assistant-b", done: false },
            ]
          : []),
      ]);
      expect(state.messages.filter((m) => m.id === "late")).toHaveLength(1);
    },
  );

  test("the terminal between a sealed request and its delta retains the canonical slot", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = event(state, "a", { type: "text_delta", text: "draft" });
    state = appendTurnEndMessage(state, "stopped");
    state = event(state, "a", { type: "turn_complete", reason: "aborted_streaming" });
    state = event(state, "a", { type: "text_delta", text: " tail" });
    state = event(state, "a", {
      type: "assistant_message",
      messageId: "assistant-a",
      message: { role: "assistant", content: "final" },
    });
    expect(state.messages.slice(1)).toMatchObject([
      { kind: "assistant", text: "final", done: true },
      { kind: "turn_end", reason: "stopped" },
    ]);
    expect(state.streamingAssistantId).toBeNull();
  });

  test("a late final-only answer after a fallback tombstone stays above Stop", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = applyStreamEvent(state, answer);
    state = event(state, "a", { type: "stream_request_start", turnNumber: 2, messageId: "r" });
    state = event(state, "a", { type: "tombstone", messageId: "r" });
    state = appendTurnEndMessage(state, "stopped");
    state = event(state, "a", {
      type: "assistant_message",
      messageId: "r",
      message: { role: "assistant", content: "final" },
    });
    expect(state.messages.slice(-2)).toMatchObject([
      { kind: "assistant", id: "r", text: "final", done: true },
      { kind: "turn_end", reason: "stopped" },
    ]);
  });

  test("old echoes, hidden input and late output cannot take the next turn", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = applyStreamEvent(state, answer);
    state = event(state, "a", { type: "text_delta", text: "first" });
    state = applyStreamEvent(state, { ...answer, clientMessageId: "hidden", authority: "policy" });
    state = applyStreamEvent(state, { ...answer, clientMessageId: "input-a", text: "a" });
    state = appendTurnEndMessage(state, "stopped");
    state = start(user(state, "b"), "b");
    state = applyStreamEvent(state, answer);
    state = event(state, "a", { type: "text_delta", text: " tail" });
    state = event(state, "a", { type: "turn_complete", reason: "aborted_streaming" });
    expect(state.messages.filter((m) => m.kind === "assistant")).toMatchObject([
      { text: "first tail", done: true },
      { id: "assistant-b", done: false },
    ]);
    expect(state.streamingAssistantId).toBe("assistant-b");
    expect(state.turnEpoch).toBe(0);
  });
});

// Delivery cuts, not permutations of the producer. Native requests have
// canonical ids. External Goals keep one stream across visible replies.
describe("delivery across the run boundary", () => {
  const native: StreamEvent[] = [
    { type: "stream_request_start", turnNumber: 2, messageId: "second" },
    { type: "thinking_delta", text: "reason" },
    { type: "text_delta", text: "draft" },
    { type: "text_delta", text: " tail" },
    {
      type: "assistant_message",
      messageId: "second",
      message: { role: "assistant", content: "canonical" },
    },
  ];
  const external: StreamEvent[] = [
    { type: "thinking_delta", text: "reason" },
    { type: "text_delta", text: "checking" },
    { type: "tool_use_start", toolCall: { id: "read", toolName: "Read", args: {} } },
    { type: "tool_result", result: { id: "read", toolName: "Read", result: "value" } },
    { type: "text_delta", text: "after" },
    { type: "text_delta", text: " tool" },
  ];
  const terminal: StreamEvent = { type: "turn_complete", reason: "aborted_streaming" };
  const cases = [
    { producer: "native", steps: native, answers: 0 },
    { producer: "external", steps: external, answers: 1 },
    { producer: "external", steps: external, answers: 2 },
  ].flatMap((trace) =>
    Array.from({ length: trace.steps.length + 1 }, (_, cut) =>
      // Stop can be confirmed before the last output is delivered, or
      // overtaken by the terminal. Rejection keeps the original turn live.
      (["accepted", "terminal-first", "rejected"] as const).flatMap((stop) =>
        (stop === "rejected" ? [false] : [false, true]).map((resend) => ({
          ...trace,
          cut,
          stop,
          resend,
        })),
      ),
    ).flat(),
  );

  for (const { producer, steps, answers, cut, stop, resend } of cases) {
    test(`${producer} answers=${answers} cut=${cut} ${stop} resend=${resend}`, () => {
      let state = start(user(INITIAL_STATE, "a"), "a");
      const push = (payload: StreamEvent) => {
        state = event(state, "a", payload);
      };
      push({ type: "text_delta", text: "first" });
      state = usage(state, "a", 25);
      for (let i = 1; i <= answers; i++) {
        if (i > 1) push({ type: "text_delta", text: "another question" });
        const reply: StreamEvent = {
          type: "session_user_message",
          sessionId: "session",
          runId: "run-a",
          clientMessageId: `answer-${i}`,
          text: `answer ${i}`,
        };
        state = applyStreamEvent(applyStreamEvent(state, reply), reply);
        state = applyStreamEvent(state, {
          ...reply,
          clientMessageId: `hidden-${i}`,
          injected: true,
          text: "private",
        });
      }
      for (const step of steps.slice(0, cut)) push(step);
      if (stop === "accepted") state = appendTurnEndMessage(state, "stopped");
      if (stop === "terminal-first") push(terminal);
      if (resend) {
        state = start(user(state, "b"), "b");
        state = usage(state, "b", 7);
      }
      for (const step of steps.slice(cut)) push(step);
      if (producer === "native") push(native.at(-1)!);
      if (stop === "rejected") expect(state.streamingAssistantId).not.toBeNull();
      if (stop !== "terminal-first")
        push(stop === "accepted" ? terminal : { type: "turn_complete", reason: "completed" });
      state = usage(usage(state, "a", 30), "a", 30);
      expect(state.streamingAssistantId).toBe(resend ? "assistant-b" : null);
      expect(state.streamingThinkingId).toBeNull();
      expect(state.singleTurnPromptTokens).toBe(resend ? 7 : 30);
      const old = state.messages.slice(0, resend ? -2 : undefined);
      expect(old.filter((m) => m.kind === "turn_usage")).toMatchObject([{ promptTokens: 30 }]);
      expect(old.filter((m) => m.kind === "turn_end")).toHaveLength(stop === "accepted" ? 1 : 0);
      expect(old.at(-1)?.kind).toBe("turn_usage");
      if (stop === "accepted") expect(old.at(-2)?.kind).toBe("turn_end");
      expect(old.filter((m) => m.kind === "thinking")).toMatchObject([
        { text: "reason", done: true },
      ]);
      expect(old.filter((m) => m.kind === "assistant")).toMatchObject([
        { text: "first", done: true },
        ...(answers === 2 ? [{ text: "another question", done: true }] : []),
        ...(producer === "native"
          ? [{ id: "second", text: "canonical", done: true }]
          : [
              { text: "checking", done: true },
              { text: "after tool", done: true },
            ]),
      ]);
      expect(old.filter((m) => m.kind === "tool")).toMatchObject(
        answers ? [{ id: "read", status: "succeeded", result: "value" }] : [],
      );
      expect(old.filter((m) => m.kind === "user" && !m.injected)).toHaveLength(answers + 1);
      expect(old.some((m) => m.kind === "user" && m.text === "private")).toBe(false);
      expect(isCurrentStreamRunEvent(state, { ...terminal, ...identity("a") })).toBe(!resend);
    });
  }

  test("a tool opened before an in-run reply can settle after Stop and resend", () => {
    let state = start(user(INITIAL_STATE, "a"), "a");
    state = event(state, "a", external[2]!);
    state = applyStreamEvent(state, {
      type: "session_user_message",
      runId: "run-a",
      clientMessageId: "choice",
      text: "answer",
    });
    state = start(user(appendTurnEndMessage(state, "stopped"), "b"), "b");
    expect(state.messages.find((m) => m.id === "read")).toMatchObject({ status: "cancelled" });
    state = event(state, "a", external[3]!);
    state = event(state, "a", terminal);
    expect(state.messages.filter((m) => m.kind === "tool")).toMatchObject([
      { id: "read", result: "value", status: "succeeded" },
    ]);
    expect(state.streamingAssistantId).toBe("assistant-b");
  });
});

// A marked answer (withinRun) is injected for turn boundaries, an unmarked
// one moves the run's display anchor. Both forms share one live stream and
// one Stop path, so their rules must hold together.
describe("a marked Goal answer on one continuing stream", () => {
  const marked = (id: string, text: string, extra: object = {}): StreamEvent =>
    ({
      type: "session_user_message",
      sessionId: "session",
      runId: "run-a",
      clientMessageId: id,
      text,
      withinRun: true,
      ...extra,
    }) as StreamEvent;
  function asked() {
    let state = applyStreamEvent(
      INITIAL_STATE,
      { type: "goal_set", goalId: "goal", revision: 1, objective: "Sign up", replaced: false },
      () => 1,
    );
    state = start(user(state, "a"), "a");
    state = event(state, "a", { type: "text_delta", text: "question" });
    state = usage(state, "a", 42);
    return event(state, "a", {
      type: "goal_progress",
      goalId: "goal",
      revision: 1,
      status: "not_met",
      round: 3,
      openQuestion: "Authorize?",
    } as StreamEvent);
  }
  const anchorOf = (state: MessagesReducerState) =>
    state.streamRuns?.[state.activeStreamRunKey ?? ""];
  // The Goal's own marker rows are not what these cases order.
  const feed = (state: MessagesReducerState) =>
    state.messages.filter((m) => m.kind !== "goal_progress");

  test("later output of the same stream lands below the answer and the run keeps its anchor", () => {
    let state = asked();
    const owner = anchorOf(state)!;
    state = applyStreamEvent(state, marked("yes", "同意"));
    // No new request start: an external runtime keeps one stream.
    state = event(state, "a", { type: "thinking_delta", text: "next" });
    state = event(state, "a", { type: "text_delta", text: "after" });
    state = event(state, "a", {
      type: "tool_use_start",
      toolCall: { id: "t", toolName: "Read", args: {} },
    });
    state = event(state, "a", { type: "tool_result", result: { id: "t", result: "read" } });
    state = event(state, "a", { type: "text_delta", text: "done" });
    expect(feed(state)).toMatchObject([
      { kind: "user", text: "a" },
      { kind: "assistant", text: "question", done: true },
      { kind: "user", text: "同意", injected: true, answersGoal: true },
      { kind: "thinking", text: "next", done: true },
      { kind: "assistant", text: "after", done: true },
      { kind: "tool", id: "t", result: "read" },
      { kind: "assistant", text: "done" },
    ]);
    expect(anchorOf(state)).toMatchObject({
      runId: "run-a",
      clientMessageId: "input-a",
      userMessageId: owner.userMessageId,
      firstUserMessageId: owner.firstUserMessageId,
    });
    expect(state.singleTurnPromptTokens).toBe(42);
    expect(state.activeGoal?.openQuestion).toBeUndefined();
    state = event(state, "a", {
      type: "goal_progress",
      goalId: "goal",
      revision: 1,
      status: "not_met",
      round: 4,
      waitingForUser: "Email?",
    } as StreamEvent);
    const end = { type: "turn_complete", reason: "completed", ...identity("a") } as const;
    expect(isCurrentStreamRunEvent(state, end)).toBe(true);
    state = applyStreamEvent(state, end);
    expect(state.turnEpoch).toBe(1);
    expect(state.activeGoal).toMatchObject({ round: 4, waitingForUser: "Email?" });
    // One turn: the usage row follows the original message, not the answer.
    expect(usageBetweenUsers(state, "a")).toEqual([]);
    expect(state.messages.filter((m) => m.kind === "turn_usage")).toMatchObject([
      { promptTokens: 42 },
    ]);
  });

  test("a repeated or hidden delivery neither duplicates the answer nor closes another segment", () => {
    let state = applyStreamEvent(asked(), marked("yes", "同意"));
    state = event(state, "a", { type: "text_delta", text: "af" });
    state = applyStreamEvent(state, marked("yes", "同意"));
    state = applyStreamEvent(state, marked("hidden", "private", { injected: true }));
    state = applyStreamEvent(state, marked("policy", "private", { authority: "policy" }));
    state = event(state, "a", { type: "text_delta", text: "ter" });
    expect(state.messages.filter((m) => m.kind === "user" && m.text === "同意")).toHaveLength(1);
    expect(state.messages.some((m) => m.kind === "user" && m.text === "private")).toBe(false);
    expect(state.messages.filter((m) => m.kind === "assistant")).toMatchObject([
      { text: "question", done: true },
      { text: "after" },
    ]);
  });

  test.each([false, true])(
    "late text, reasoning and a tool after Stop stay below the answer (resend %s)",
    (resend) => {
      let state = applyStreamEvent(asked(), marked("yes", "同意"));
      state = appendTurnEndMessage(state, "stopped");
      expect(anchorOf(state)?.stopped).toBe(true);
      if (resend) state = start(user(state, "b"), "b");
      state = event(state, "a", { type: "thinking_delta", text: "check" });
      state = event(state, "a", { type: "text_delta", text: "late" });
      state = event(state, "a", { type: "text_delta", text: " reply" });
      state = event(state, "a", {
        type: "tool_use_start",
        toolCall: { id: "old-tool", toolName: "Read", args: {} },
      });
      state = event(state, "a", {
        type: "tool_result",
        result: { id: "old-tool", result: "read" },
      });
      state = event(state, "a", { type: "turn_complete", reason: "aborted_streaming" });
      expect(feed(state).slice(0, 7)).toMatchObject([
        { kind: "user", text: "a" },
        { kind: "assistant", text: "question", done: true },
        { kind: "user", text: "同意", injected: true },
        { kind: "thinking", text: "check", done: true },
        { kind: "assistant", text: "late reply", done: true },
        { kind: "tool", id: "old-tool", result: "read", status: "succeeded" },
        { kind: "turn_end", reason: "stopped" },
      ]);
      expect(state.streamingAssistantId).toBe(resend ? "assistant-b" : null);
      if (resend) {
        expect(state.messages.slice(-2)).toMatchObject([
          { kind: "user", text: "b" },
          { kind: "assistant", id: "assistant-b", done: false },
        ]);
      }
    },
  );

  test("a marked answer after an unmarked one keeps the moved anchor and the first owner", () => {
    let state = asked();
    const first = anchorOf(state)!.userMessageId;
    state = applyStreamEvent(state, {
      type: "session_user_message",
      sessionId: "session",
      runId: "run-a",
      clientMessageId: "plain",
      text: "plain answer",
    });
    const moved = anchorOf(state)!;
    expect(moved.userMessageId).not.toBe(first);
    state = event(state, "a", { type: "text_delta", text: "second question" });
    state = event(state, "a", {
      type: "goal_progress",
      goalId: "goal",
      revision: 1,
      status: "not_met",
      round: 5,
      openQuestion: "Again?",
    } as StreamEvent);
    state = applyStreamEvent(state, marked("yes", "同意"));
    state = event(state, "a", { type: "text_delta", text: "tail" });
    expect(anchorOf(state)).toMatchObject({
      userMessageId: moved.userMessageId,
      firstUserMessageId: first,
    });
    expect(state.activeGoal?.openQuestion).toBeUndefined();
    expect(feed(state)).toMatchObject([
      { kind: "user", text: "a" },
      { kind: "assistant", text: "question", done: true },
      { kind: "user", text: "plain answer" },
      { kind: "assistant", text: "second question", done: true },
      { kind: "user", text: "同意", injected: true },
      { kind: "assistant", text: "tail" },
    ]);
    expect(state.singleTurnPromptTokens).toBe(42);
    state = event(state, "a", { type: "turn_complete", reason: "completed" });
    // The marked answer is not a turn boundary: usage closes the moved turn.
    expect(usageBetweenUsers(state, "a")).toEqual([]);
    expect(usageBetweenUsers(state, "plain answer")).toEqual([]);
    expect(feed(state).at(-1)).toMatchObject({ kind: "turn_usage", promptTokens: 42 });
    expect(state.messages.filter((m) => m.kind === "turn_usage")).toHaveLength(1);
  });

  test("a marked answer for a run that already stopped does not reopen it", () => {
    let state = appendTurnEndMessage(asked(), "stopped");
    state = start(user(state, "b"), "b");
    state = event(state, "b", { type: "text_delta", text: "new" });
    state = applyStreamEvent(state, marked("yes", "同意"));
    state = event(state, "b", { type: "text_delta", text: " reply" });
    expect(state.messages.filter((m) => m.kind === "assistant").at(-1)).toMatchObject({
      text: "new reply",
      done: false,
    });
    expect(state.streamingAssistantId).toBe("assistant-b");
  });
});
