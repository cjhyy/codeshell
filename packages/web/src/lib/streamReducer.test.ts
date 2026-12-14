import { describe, test, expect } from "bun:test";
import { chatReducer } from "../hooks/remoteChatReducer";
import { createStreamBatcher, type StreamBatcherScheduler } from "./streamBatcher";
import {
  reduceScopedStream,
  reduceStream,
  initialChatState,
  appendUserMessage,
  type ChatItem,
} from "./streamReducer";

/** Wrap an inner StreamEvent into the agent/streamEvent JSON-RPC envelope. */
function ev(event: Record<string, unknown>, sessionId?: string) {
  return { method: "agent/streamEvent", params: { event, sessionId } };
}

function feed(events: unknown[]) {
  return events.reduce(reduceStream, initialChatState());
}

const tool = (s: ReturnType<typeof feed>) =>
  s.items.find((i) => i.kind === "tool") as Extract<ChatItem, { kind: "tool" }>;
const asst = (s: ReturnType<typeof feed>) =>
  s.items.find((i) => i.kind === "assistant") as Extract<ChatItem, { kind: "assistant" }>;

test("settlement and canonical result are scoped to a run and agent even with a repeated tool ID", () => {
  const start = { type: "tool_use_start", toolCall: { id: "reused", toolName: "Read", args: {} } };
  const state = feed([
    ev({ ...start, runId: "old" }),
    ev({ ...start, runId: "new" }),
    ev({ ...start, runId: "new", agentId: "child" }),
    ev({
      type: "tool_execution_settled",
      toolCallId: "reused",
      runId: "new",
      batchId: "batch",
      outcome: "denied",
      settledAt: 100,
      elapsedMs: 10,
    }),
  ]);
  const items = state.items.filter((item) => item.kind === "tool");
  expect(items.map((item) => [item.sourceRunId, item.agentId, item.done])).toEqual([
    ["old", undefined, false],
    ["new", undefined, true],
    ["new", "child", false],
  ]);
  expect(items[1]?.executionOutcome).toBe("denied");
  expect(items[1]?.result).toBeUndefined();
  const final = reduceStream(
    state,
    ev({
      type: "tool_result",
      runId: "new",
      result: { id: "reused", error: "denied by user", isError: true },
    }),
  );
  expect(final.items.filter((item) => item.kind === "tool").map((item) => item.result)).toEqual([
    undefined,
    "denied by user",
    undefined,
  ]);
});

test("text_delta 合并到同一条 assistant", () => {
  const s = feed([
    ev({ type: "stream_request_start", turnNumber: 1 }),
    ev({ type: "text_delta", text: "你" }),
    ev({ type: "text_delta", text: "好" }),
  ]);
  expect(asst(s).text).toBe("你好");
  expect(s.run).toBe("running");
});

test("text_delta 在没有 stream_request_start 时自开一条", () => {
  const s = feed([ev({ type: "text_delta", text: "hi" })]);
  expect(asst(s).text).toBe("hi");
});

test("one external request preserves text/tool/text order and exact paragraph bytes", () => {
  const s = feed([
    ev({ type: "stream_request_start", turnNumber: 1, messageId: "provider-message" }),
    ev({ type: "text_delta", text: "First progress." }),
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Bash", args: {} } }),
    ev({ type: "tool_result", result: { id: "t1", result: "one" } }),
    ev({ type: "text_delta", text: "Second progress." }),
    ev({ type: "tool_use_start", toolCall: { id: "t2", toolName: "LinkAction", args: {} } }),
    ev({ type: "tool_result", result: { id: "t2", result: "two" } }),
    ev({ type: "text_delta", text: "Final paragraph.\n" }),
    ev({ type: "text_delta", text: "\nNext paragraph." }),
    ev({ type: "turn_complete", reason: "completed" }),
  ]);
  expect(s.items.map((item) => item.kind)).toEqual([
    "assistant",
    "tool",
    "assistant",
    "tool",
    "assistant",
  ]);
  expect(
    s.items
      .filter((item) => item.kind === "assistant")
      .map((item) => ({ text: item.text, done: item.done })),
  ).toEqual([
    { text: "First progress.", done: true },
    { text: "Second progress.", done: true },
    { text: "Final paragraph.\n\nNext paragraph.", done: true },
  ]);
  expect(new Set(s.items.map((item) => item.id)).size).toBe(s.items.length);
});

test("tool-first output cannot fill the earlier placeholder with the final answer", () => {
  const s = feed([
    ev({ type: "stream_request_start", turnNumber: 1 }),
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "commandExecution", args: {} } }),
    ev({ type: "tool_result", result: { id: "t1", result: "done" } }),
    ev({ type: "text_delta", text: "After tool." }),
    ev({ type: "assistant_message" }),
  ]);
  expect(
    s.items
      .filter((item) => item.kind !== "assistant" || item.text || item.reasoning)
      .map((item) => item.kind),
  ).toEqual(["tool", "assistant"]);
  expect(
    s.items.findIndex((item) => item.kind === "assistant" && item.text === "After tool."),
  ).toBeGreaterThan(s.items.findIndex((item) => item.id === "t1"));
});

test("a child tool segments only its own text and duplicate starts do not cut later prose", () => {
  const s = feed([
    ev({ type: "stream_request_start", turnNumber: 1 }),
    ev({ type: "text_delta", text: "Parent " }),
    ev({ type: "stream_request_start", turnNumber: 1, agentId: "child" }),
    ev({ type: "text_delta", text: "Child before", agentId: "child" }),
    ev({
      type: "tool_use_start",
      toolCall: { id: "child-tool", toolName: "Read", args: {} },
      agentId: "child",
    }),
    ev({ type: "text_delta", text: "Child after ", agentId: "child" }),
    ev({
      type: "tool_use_start",
      toolCall: { id: "child-tool", toolName: "Read", args: {} },
      agentId: "child",
    }),
    ev({ type: "text_delta", text: "duplicate", agentId: "child" }),
    ev({ type: "text_delta", text: "unchanged" }),
  ]);
  expect(
    s.items.filter((item) => item.kind === "assistant" && !item.agentId).map((item) => item.text),
  ).toEqual(["Parent unchanged"]);
  expect(
    s.items
      .filter((item) => item.kind === "assistant" && item.agentId === "child")
      .map((item) => item.text),
  ).toEqual(["Child before", "Child after duplicate"]);
  expect(s.items.filter((item) => item.id === "child-tool")).toHaveLength(1);
});

test("sealing a segment retains liveness, orphan pairing and request tombstone ownership", () => {
  const state = feed([
    ev({ type: "stream_request_start", turnNumber: 1, messageId: "owned-request" }),
    ev({ type: "text_delta", text: "Before" }),
    ev({ type: "tool_result", result: { id: "early", result: "already returned" } }),
    ev({ type: "tool_use_start", toolCall: { id: "early", toolName: "Bash", args: {} } }),
    ev({ type: "thinking_delta", text: "After-tool reasoning" }),
    ev({ type: "text_delta", text: "After" }),
  ]);
  expect(state.run).toBe("running");
  expect(
    state.items.filter((item) => item.kind === "assistant").map((item) => item.messageId),
  ).toEqual(["owned-request", "owned-request"]);
  expect(state.items.find((item) => item.id === "early")).toMatchObject({
    kind: "tool",
    done: true,
    result: "already returned",
  });
  expect(state.orphanResults).toBeUndefined();
  const revoked = reduceStream(state, ev({ type: "tombstone", messageId: "owned-request" }));
  expect(revoked.items.map((item) => item.id)).toEqual(["early"]);
  expect(revoked.liveByAgent).toEqual({});
});

test("thinking_delta 累计到 reasoning", () => {
  const s = feed([
    ev({ type: "stream_request_start", turnNumber: 1 }),
    ev({ type: "thinking_delta", text: "想…" }),
    ev({ type: "text_delta", text: "答案" }),
  ]);
  expect(asst(s).reasoning).toBe("想…");
  expect(asst(s).text).toBe("答案");
});

test("tool_use_start + tool_result 配对", () => {
  const s = feed([
    ev({
      type: "tool_use_start",
      toolCall: { id: "t1", toolName: "Read", args: { file_path: "x" } },
    }),
    ev({ type: "tool_result", result: { id: "t1", result: "ok" } }),
  ]);
  expect(tool(s).name).toBe("Read");
  expect(tool(s).done).toBe(true);
  expect(tool(s).result).toBe("ok");
  expect(tool(s).error).toBe(false);
});

test("tool_result 带 isError → error 标记", () => {
  const s = feed([
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Bash", args: {} } }),
    ev({ type: "tool_result", result: { id: "t1", error: "boom", isError: true } }),
  ]);
  expect(tool(s).error).toBe(true);
  expect(tool(s).result).toBe("boom");
});

test("tool_result 在 tool_use_start 之前到达(乱序)→ 不丢,start 落地时回填", () => {
  // WebSocket reordering/buffering can deliver tool_result before tool_use_start.
  const s = feed([
    ev({ type: "tool_result", result: { id: "t1", result: "ok" } }),
    ev({
      type: "tool_use_start",
      toolCall: { id: "t1", toolName: "Read", args: { file_path: "x" } },
    }),
  ]);
  expect(tool(s).name).toBe("Read");
  expect(tool(s).done).toBe(true); // not stuck open
  expect(tool(s).result).toBe("ok"); // orphan result applied, not lost
});

test("assistant_message 即封口 done(不必等 turn_complete)", () => {
  // If turn_complete is delayed/dropped, the bubble must still stop streaming.
  const s = feed([
    ev({ type: "stream_request_start", turnNumber: 1 }),
    ev({ type: "text_delta", text: "done." }),
    ev({ type: "assistant_message", text: "done." }),
  ]);
  expect(asst(s).text).toBe("done.");
  expect(asst(s).done).toBe(true); // sealed without turn_complete
});

test("重复 tool_use_start 幂等", () => {
  const s = feed([
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } }),
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } }),
  ]);
  expect(s.items.filter((i) => i.kind === "tool")).toHaveLength(1);
});

test("tool_summary 挂到最后一个 tool", () => {
  const s = feed([
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } }),
    ev({ type: "tool_summary", summary: "读了 package.json" }),
  ]);
  expect(tool(s).summary).toBe("读了 package.json");
});

test("tool_summary 优先按 toolCallIds 挂到目标 tool", () => {
  const s = feed([
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } }),
    ev({ type: "tool_use_start", toolCall: { id: "t2", toolName: "Bash", args: {} } }),
    ev({ type: "tool_summary", toolCallIds: ["t1"], summary: "读了 package.json" }),
  ]);
  const t1 = s.items.find((i) => i.kind === "tool" && i.id === "t1");
  const t2 = s.items.find((i) => i.kind === "tool" && i.id === "t2");
  expect(t1 && t1.kind === "tool" && t1.summary).toBe("读了 package.json");
  expect(t2 && t2.kind === "tool" && t2.summary).toBeUndefined();
});

test("tool_summary 带 agentId 时只更新同一 agent 的 tool", () => {
  const s = feed([
    ev({ type: "tool_use_start", toolCall: { id: "main", toolName: "Read", args: {} } }),
    ev({
      type: "tool_use_start",
      agentId: "sub-A",
      toolCall: { id: "child", toolName: "Read", args: {} },
    }),
    ev({
      type: "tool_summary",
      agentId: "sub-A",
      toolCallIds: ["child"],
      summary: "子代理读取",
    }),
  ]);
  const main = s.items.find((i) => i.kind === "tool" && i.id === "main");
  const child = s.items.find((i) => i.kind === "tool" && i.id === "child");
  expect(main && main.kind === "tool" && main.summary).toBeUndefined();
  expect(child && child.kind === "tool" && child.summary).toBe("子代理读取");
});

test("tool_summary 有 target id 但 miss 时不 fallback 到最新 tool", () => {
  const s = feed([
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } }),
    ev({ type: "tool_summary", toolCallIds: ["missing"], summary: "不应出现" }),
  ]);
  expect(tool(s).summary).toBeUndefined();
});

test("turn_complete completed → run completed,封口 assistant", () => {
  const s = feed([
    ev({ type: "stream_request_start", turnNumber: 1 }),
    ev({ type: "text_delta", text: "x" }),
    ev({ type: "turn_complete", reason: "completed" }),
  ]);
  expect(s.run).toBe("completed");
  expect(asst(s).done).toBe(true);
  expect(s.liveByAgent[""]).toBeUndefined();
});

test("turn_complete aborted → run idle(不算 error)", () => {
  const s = feed([ev({ type: "turn_complete", reason: "aborted_streaming" })]);
  expect(s.run).toBe("idle");
});

test("turn_complete model_error → run error", () => {
  const s = feed([ev({ type: "turn_complete", reason: "model_error" })]);
  expect(s.run).toBe("error");
});

test("turn_complete replay_incomplete never reports a recovered run as completed", () => {
  const s = feed([ev({ type: "turn_complete", reason: "replay_incomplete" })]);
  expect(s.run).toBe("error");
});

test("turn_complete unverified_write cannot report the task completed", () => {
  expect(feed([ev({ type: "turn_complete", reason: "unverified_write" })]).run).toBe("error");
});

test("turn_complete max_turns/goal_budget_exhausted → 正常完成,非 error", () => {
  // Regression: budget/turn limits are EXPECTED stops, not failures.
  expect(feed([ev({ type: "turn_complete", reason: "max_turns" })]).run).toBe("completed");
  expect(feed([ev({ type: "turn_complete", reason: "goal_budget_exhausted" })]).run).toBe(
    "completed",
  );
  expect(feed([ev({ type: "turn_complete", reason: "stop_hook_prevented" })]).run).toBe(
    "completed",
  );
});

test("subagent turn_complete 不翻转全局 run(父轮仍在跑)", () => {
  const s = feed([
    ev({ type: "stream_request_start" }), // main agent opens
    ev({ type: "turn_complete", reason: "completed", agentId: "sub-A" }), // child finishes
  ]);
  // The main turn is still running; a child's completion must not mark it done.
  expect(s.run).toBe("running");
});

test("goal_progress 更新 goal 行", () => {
  const s = feed([ev({ type: "goal_progress", status: "not_met", round: 2 })]);
  expect(s.goal).toContain("第 2 轮");
  expect(s.goal).toContain("not_met");
});

test("goal_set 显示目标,goal_cleared 清掉,met 也清", () => {
  const set = feed([ev({ type: "goal_set", objective: "完成全部任务", replaced: false })]);
  expect(set.goal).toContain("完成全部任务");
  const cleared = feed([
    ev({ type: "goal_set", objective: "x", replaced: false }),
    ev({ type: "goal_cleared" }),
  ]);
  expect(cleared.goal).toBeUndefined();
  const met = feed([
    ev({ type: "goal_set", objective: "x", replaced: false }),
    ev({ type: "goal_progress", status: "met", round: 3 }),
  ]);
  expect(met.goal).toBeUndefined();
});

test("goal_updated 更新目标与暂停状态", () => {
  const s = feed([
    ev({
      type: "goal_set",
      objective: "old",
      goalId: "goal-a",
      revision: 0,
      replaced: false,
    }),
    ev({
      type: "goal_updated",
      objective: "new",
      goalId: "goal-a",
      revision: 1,
      paused: true,
    }),
  ]);
  expect(s.goal).toContain("new");
  expect(s.goal).toContain("已暂停");
  expect(s.goalPaused).toBe(true);
  expect(s.goalRevision).toBe(1);
});

test("编辑后忽略旧 revision 的 met/clear", () => {
  const s = feed([
    ev({
      type: "goal_set",
      objective: "old",
      goalId: "goal-a",
      revision: 0,
      replaced: false,
    }),
    ev({
      type: "goal_updated",
      objective: "new",
      goalId: "goal-a",
      revision: 1,
      paused: false,
    }),
    ev({
      type: "goal_progress",
      goalId: "goal-a",
      revision: 0,
      status: "met",
      round: 2,
    }),
    ev({ type: "goal_cleared", goalId: "goal-a", revision: 0 }),
  ]);
  expect(s.goal).toContain("new");
  expect(s.goalRevision).toBe(1);
});

test("旧 goal A 的终态事件晚到时不隐藏当前 goal B", () => {
  const s = feed([
    ev({ type: "goal_set", objective: "A", goalId: "goal-a", replaced: false }),
    ev({ type: "goal_set", objective: "B", goalId: "goal-b", replaced: true }),
    ev({ type: "goal_progress", goalId: "goal-a", status: "met", round: 3 }),
    ev({ type: "goal_cleared", goalId: "goal-a" }),
  ]);
  expect(s.goal).toContain("B");
});

test("goal_progress(exhausted) 按 goalId 清掉 mobile goal 指示器", () => {
  const s = feed([
    ev({ type: "goal_set", objective: "A", goalId: "goal-a", replaced: false }),
    ev({ type: "goal_progress", goalId: "goal-a", status: "exhausted", round: 4 }),
  ]);
  expect(s.goal).toBeUndefined();
  expect(s.goalId).toBeUndefined();
});

test("agent_start/agent_end 维护单条 subagent 行(按 agentId)", () => {
  const s = feed([
    ev({ type: "agent_start", agentId: "sub-A", description: "查代码" }),
    ev({ type: "agent_start", agentId: "sub-A", description: "查代码" }),
    ev({ type: "agent_end", agentId: "sub-A" }),
  ]);
  const subs = s.items.filter((i) => i.kind === "subagent");
  expect(subs).toHaveLength(1);
  expect((subs[0] as Extract<ChatItem, { kind: "subagent" }>).status).toBe("completed");
});

test("task_update 按 agentId 隔离,不新增重复行", () => {
  const s = feed([
    ev({
      type: "task_update",
      agentId: "sub-A",
      tasks: [{ status: "pending" }, { status: "completed" }],
    }),
    ev({
      type: "task_update",
      agentId: "sub-A",
      tasks: [{ status: "completed" }, { status: "completed" }],
    }),
  ]);
  const subs = s.items.filter((i) => i.kind === "subagent");
  expect(subs).toHaveLength(1);
  expect((subs[0] as Extract<ChatItem, { kind: "subagent" }>).label).toBe("任务 2/2");
});

test("task_update 无 agentId(主代理 TodoWrite)不渲染为子代理行", () => {
  // Regression: the main agent's own todo list must NOT become a "sub-main" row.
  const s = feed([ev({ type: "task_update", tasks: [{ status: "pending" }] })]);
  expect(s.items.filter((i) => i.kind === "subagent")).toHaveLength(0);
});

test("task_update 空任务列表不算 completed", () => {
  // Regression: Array.every is vacuously true on [].
  const s = feed([ev({ type: "task_update", agentId: "sub-A", tasks: [] })]);
  const sub = s.items.find((i) => i.kind === "subagent") as Extract<ChatItem, { kind: "subagent" }>;
  expect(sub.status).toBe("running");
});

test("tool_use_args_delta 增量合并进 tool 的 args", () => {
  const s = feed([
    ev({
      type: "tool_use_start",
      toolCall: { id: "t1", toolName: "Edit", args: { file_path: "a.ts" } },
    }),
    ev({ type: "tool_use_args_delta", toolCallId: "t1", args: { old_string: "x" } }),
    ev({ type: "tool_use_args_delta", toolCallId: "t1", args: { new_string: "y" } }),
  ]);
  expect(tool(s).args).toEqual({ file_path: "a.ts", old_string: "x", new_string: "y" });
});

test("并发子代理 text_delta 不串进主气泡(按 agentId 路由)", () => {
  // Regression: a subagent streaming concurrently must get its own bubble.
  const s = feed([
    ev({ type: "stream_request_start" }), // main
    ev({ type: "text_delta", text: "主" }),
    ev({ type: "stream_request_start", agentId: "sub-A" }), // child opens
    ev({ type: "text_delta", text: "子", agentId: "sub-A" }),
    ev({ type: "text_delta", text: "线" }), // main continues
  ]);
  const assts = s.items.filter((i) => i.kind === "assistant") as Extract<
    ChatItem,
    { kind: "assistant" }
  >[];
  expect(assts).toHaveLength(2);
  const main = assts.find((a) => !a.agentId)!;
  const child = assts.find((a) => a.agentId === "sub-A")!;
  expect(main.text).toBe("主线");
  expect(child.text).toBe("子");
});

test("error 事件追加系统错误并置 run error", () => {
  const s = feed([ev({ type: "error", error: "炸了" })]);
  expect(s.run).toBe("error");
  const e = s.items.find((i) => i.kind === "system_error") as Extract<
    ChatItem,
    { kind: "system_error" }
  >;
  expect(e.text).toBe("炸了");
});

test("sessionId 从 envelope 带入", () => {
  const s = feed([ev({ type: "text_delta", text: "x" }, "sess-9")]);
  expect(s.sessionId).toBe("sess-9");
});

test("session_title 更新标题", () => {
  const s = feed([ev({ type: "session_title", sessionId: "s", title: "重构手机 UI" })]);
  expect(s.title).toBe("重构手机 UI");
});

test("session_user_message 显示目标 Session 的普通用户消息", () => {
  const s = feed([ev({ type: "session_user_message", text: "根据 PRD 设计 UI" }, "ui")]);
  expect(s.items).toHaveLength(1);
  expect(s.items[0]).toMatchObject({ kind: "user", text: "根据 PRD 设计 UI" });
});

test("bare event(history 回放)也被消费", () => {
  const s = feed([{ type: "text_delta", text: "回放" }]);
  expect(asst(s).text).toBe("回放");
});

test("appendUserMessage 追加用户气泡", () => {
  const s = appendUserMessage(initialChatState(), "hello");
  expect(s.items).toHaveLength(1);
  expect(s.items[0]).toMatchObject({ kind: "user", text: "hello" });
});

test("user_message(history 回放)重建用户气泡", () => {
  const s = feed([{ type: "user_message", text: "之前问的" }]);
  expect(s.items[0]).toMatchObject({ kind: "user", text: "之前问的" });
});

test("完整 history 回放重建一轮对话", () => {
  // 模拟 transcript 投影出的事件序列(user → stream_request_start → text →
  // tool start/result → turn_complete)。
  const s = feed([
    { type: "user_message", text: "看看仓库" },
    { type: "stream_request_start", turnNumber: 1 },
    { type: "text_delta", text: "好的" },
    {
      type: "tool_use_start",
      toolCall: { id: "t1", toolName: "Read", args: { file_path: "package.json" } },
    },
    { type: "tool_result", result: { id: "t1", result: "{...}" } },
    { type: "turn_complete", reason: "completed" },
  ]);
  expect(s.items.map((i) => i.kind)).toEqual(["user", "assistant", "tool"]);
  expect(s.run).toBe("completed");
  expect((s.items[1] as Extract<ChatItem, { kind: "assistant" }>).text).toBe("好的");
  expect((s.items[2] as Extract<ChatItem, { kind: "tool" }>).done).toBe(true);
});

test("ids 确定性(不依赖 Date.now/random)", () => {
  const a = feed([ev({ type: "error", error: "e" }), ev({ type: "error", error: "e" })]);
  const b = feed([ev({ type: "error", error: "e" }), ev({ type: "error", error: "e" })]);
  expect(a.items.map((i) => i.id)).toEqual(b.items.map((i) => i.id));
});

test("server echo enriches optimistic attachment paths without duplicating or rewriting the user message", () => {
  const optimistic = appendUserMessage(
    initialChatState(),
    "my draft",
    [{ name: "notes.txt", size: 42 }],
    "client-attachment",
  );
  const enriched = reduceStream(
    optimistic,
    ev({
      type: "session_user_message",
      clientMessageId: "client-attachment",
      text: "model attachment plumbing",
      attachments: [
        {
          name: "notes.txt",
          size: 42,
          mime: "text/plain",
          path: ".code-shell/attachments/staged-notes.txt",
          unrelated: "discard this field",
        },
      ],
    }),
  );
  expect(enriched.items).toEqual([
    {
      ...optimistic.items[0],
      attachments: [
        {
          name: "notes.txt",
          size: 42,
          mime: "text/plain",
          path: ".code-shell/attachments/staged-notes.txt",
        },
      ],
    },
  ]);
  const repeated = reduceStream(
    enriched,
    ev({
      type: "session_user_message",
      clientMessageId: "client-attachment",
      text: "duplicate",
      attachments: [{ name: "invalid", size: -1 }],
    }),
  );
  expect(repeated).toBe(enriched);
});

test("fallback tombstone removes only its assistant and reasoning before the replacement stream", () => {
  const s = feed([
    ev({ type: "stream_request_start", messageId: "parent" }),
    ev({ type: "thinking_delta", text: "failed thought" }),
    ev({ type: "text_delta", text: "failed partial" }),
    ev({ type: "stream_request_start", agentId: "child", messageId: "child" }),
    ev({ type: "text_delta", agentId: "child", text: "child intact" }),
    ev({ type: "tombstone", messageId: "parent" }),
    ev({ type: "stream_request_start", messageId: "parent" }),
    ev({ type: "thinking_delta", text: "replacement thought" }),
    ev({ type: "text_delta", text: "replacement answer" }),
    ev({
      type: "assistant_message",
      messageId: "parent",
      message: { role: "assistant", content: "replacement answer" },
    }),
  ]);
  expect(s.items).toHaveLength(2);
  expect(s.items[0]).toMatchObject({ kind: "assistant", text: "child intact", done: false });
  expect(s.items[1]).toMatchObject({
    kind: "assistant",
    text: "replacement answer",
    reasoning: "replacement thought",
    done: true,
  });
  expect(s.liveByAgent).toEqual({ child: s.items[0]?.id });
});

test("tombstone drops an unexecuted tool placeholder and permits its replacement to reuse the ID", () => {
  const s = feed([
    ev({
      type: "tool_use_start",
      toolCall: { id: "same-tool", toolName: "Read", args: { partial: true } },
    }),
    ev({ type: "tombstone", messageId: "same-tool" }),
    ev({
      type: "tool_use_start",
      toolCall: { id: "same-tool", toolName: "Read", args: { path: "complete.txt" } },
    }),
    ev({ type: "tool_result", result: { id: "same-tool", result: "read complete" } }),
  ]);
  expect(s.items).toHaveLength(1);
  expect(tool(s)).toMatchObject({
    args: { path: "complete.txt" },
    result: "read complete",
    done: true,
  });
});

test("scoped parent feed keeps child output in the child row, like Desktop's agent card", () => {
  const events = [
    ev({ type: "stream_request_start", messageId: "parent" }),
    ev({ type: "text_delta", text: "parent text" }),
    ev({ type: "agent_start", agentId: "child", name: "Explorer" }),
    ev({ type: "stream_request_start", agentId: "child", messageId: "child" }),
    ev({ type: "text_delta", agentId: "child", text: "child prose" }),
    ev({
      type: "tool_use_start",
      agentId: "child",
      toolCall: { id: "t1", toolName: "Read", args: {} },
    }),
    ev({ type: "tool_result", agentId: "child", toolUseId: "t1", result: "ok" }),
    ev({ type: "turn_complete", agentId: "child", reason: "completed" }),
    ev({ type: "agent_end", agentId: "child", text: "child result" }),
  ];
  const scoped = events.reduce(reduceScopedStream, initialChatState());
  expect(scoped.items.map((item) => item.kind)).toEqual(["assistant", "subagent"]);
  expect(scoped.items[0]).toMatchObject({ text: "parent text" });
  expect(scoped.items[1]).toMatchObject({
    kind: "subagent",
    agentId: "child",
    label: "Explorer",
    status: "completed",
    toolCount: 1,
    text: "child result",
  });
  // Output of a child the parent never started is not attached anywhere.
  const stray = reduceScopedStream(scoped, ev({ type: "text_delta", agentId: "x", text: "?" }));
  expect(stray).toBe(scoped);
  // Unscoped consumers (Hub, CLI rooms) keep the tagged interleaving.
  const unscoped = events.reduce(reduceStream, initialChatState());
  expect(unscoped.items.some((item) => item.kind === "tool" && item.agentId === "child")).toBe(
    true,
  );
  // The child's own transcript (no agentId on its events) shows its items.
  const child = [
    ev({ type: "stream_request_start", messageId: "c" }),
    ev({ type: "text_delta", text: "child prose" }),
    ev({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } }),
  ].reduce(reduceScopedStream, initialChatState());
  expect(child.items.map((item) => item.kind)).toEqual(["assistant", "tool"]);
});

// ── Render batching (streamBatcher) ──────────────────────────────────

function batchEvent(event: Record<string, unknown>, sessionId = "s1") {
  return { method: "agent/streamEvent", params: { event, sessionId } };
}

/** Manually driven frame/timeout queue. */
function manualBatchScheduler() {
  const frames = new Set<() => void>();
  const timeouts = new Set<() => void>();
  const scheduler: StreamBatcherScheduler = {
    frame: (callback) => {
      frames.add(callback);
      return () => frames.delete(callback);
    },
    timeout: (callback) => {
      timeouts.add(callback);
      return () => timeouts.delete(callback);
    },
  };
  const run = (set: Set<() => void>) => {
    for (const callback of [...set]) {
      set.delete(callback);
      callback();
    }
  };
  return {
    scheduler,
    frames,
    timeouts,
    runFrame: () => run(frames),
    runTimeout: () => run(timeouts),
  };
}

describe("createStreamBatcher", () => {
  test("buffers deltas and applies them in arrival order in one flush per frame", () => {
    const clock = manualBatchScheduler();
    const flushes: unknown[][] = [];
    const batcher = createStreamBatcher((events) => flushes.push(events), {
      scheduler: clock.scheduler,
    });
    const events = [
      batchEvent({ type: "text_delta", text: "a" }),
      batchEvent({ type: "thinking_delta", text: "b" }),
      batchEvent({ type: "tool_use_args_delta", toolCallId: "t", args: {} }),
      batchEvent({ type: "text_delta", text: "c" }),
    ];
    for (const e of events) batcher.push(e);
    expect(flushes).toEqual([]);
    expect(batcher.pending).toBe(4);
    // One frame + one fallback timer, not one per event.
    expect(clock.frames.size).toBe(1);
    expect(clock.timeouts.size).toBe(1);

    clock.runFrame();
    expect(flushes).toEqual([events]);
    // The fallback timer was cancelled by the frame flush.
    expect(clock.timeouts.size).toBe(0);
    expect(batcher.pending).toBe(0);
  });

  test("falls back to the timeout when frames stall (hidden tab)", () => {
    const clock = manualBatchScheduler();
    const flushes: unknown[][] = [];
    const batcher = createStreamBatcher((events) => flushes.push(events), {
      scheduler: clock.scheduler,
    });
    batcher.push(batchEvent({ type: "text_delta", text: "x" }));
    clock.runTimeout();
    expect(flushes).toHaveLength(1);
    expect(clock.frames.size).toBe(0);
  });

  test("non-delta events flush immediately together with everything before them", () => {
    const clock = manualBatchScheduler();
    const flushes: unknown[][] = [];
    const batcher = createStreamBatcher((events) => flushes.push(events), {
      scheduler: clock.scheduler,
    });
    const delta = batchEvent({ type: "text_delta", text: "done" });
    const complete = batchEvent({ type: "turn_complete", reason: "completed" });
    batcher.push(delta);
    batcher.push(complete);
    expect(flushes).toEqual([[delta, complete]]);
    expect(clock.frames.size + clock.timeouts.size).toBe(0);

    const error = batchEvent({ type: "error", error: "boom" });
    batcher.push(error);
    expect(flushes[1]).toEqual([error]);

    // Run-state boundaries are not held behind a frame either.
    const start = batchEvent({ type: "stream_request_start" });
    const echo = batchEvent({ type: "session_user_message", text: "hi", clientMessageId: "c1" });
    batcher.push(echo);
    batcher.push(start);
    expect(flushes.slice(2)).toEqual([[echo], [start]]);
  });

  test("explicit flush applies pending events before a dependent action; discard drops them", () => {
    const clock = manualBatchScheduler();
    const flushes: unknown[][] = [];
    const batcher = createStreamBatcher((events) => flushes.push(events), {
      scheduler: clock.scheduler,
    });
    batcher.flush();
    expect(flushes).toEqual([]);
    batcher.push(batchEvent({ type: "text_delta", text: "a" }));
    batcher.flush();
    expect(flushes).toHaveLength(1);
    batcher.push(batchEvent({ type: "text_delta", text: "b" }));
    batcher.discard();
    clock.runFrame();
    clock.runTimeout();
    expect(flushes).toHaveLength(1);
  });

  test("a batched append reduces to the same state as per-event raw dispatches", () => {
    const events = [
      batchEvent({ type: "session_user_message", text: "hi" }),
      batchEvent({ type: "stream_request_start" }),
      batchEvent({ type: "thinking_delta", text: "hmm" }),
      batchEvent({ type: "text_delta", text: "Hel" }),
      batchEvent({ type: "text_delta", text: "lo" }),
      batchEvent({ type: "tool_use_start", toolCall: { id: "t1", toolName: "Read", args: {} } }),
      batchEvent({ type: "tool_result", toolCallId: "t1", result: "ok" }),
      batchEvent({ type: "stream_request_start" }),
      batchEvent({ type: "text_delta", text: "after" }),
      batchEvent({ type: "turn_complete", reason: "completed" }),
    ];
    const perEvent = events.reduce(
      (state, raw) => chatReducer(state, { kind: "raw", raw }),
      initialChatState(),
    );
    const clock = manualBatchScheduler();
    let batched = initialChatState();
    const batcher = createStreamBatcher(
      (batch) => {
        batched = chatReducer(batched, { kind: "append", events: batch });
      },
      { scheduler: clock.scheduler },
    );
    for (const e of events) batcher.push(e);
    expect(batched).toEqual(perEvent);
    expect(perEvent).toEqual(events.reduce(reduceScopedStream, initialChatState()));
    const assistants = perEvent.items.filter((item) => item.kind === "assistant");
    expect(assistants.map((item) => item.text)).toEqual(["Hello", "after"]);
  });
});

test("a filtered parent shows its reason once on replay and leaves the composer idle", () => {
  const stopped = ev({
    type: "turn_complete",
    runId: "r",
    reason: "completed",
    outcome: { modelStop: "filtered" },
  });
  const state = feed([ev({ type: "text_delta", text: "partial text" }), stopped, stopped]);
  expect(state.run).toBe("idle");
  expect(state.items).toContainEqual(
    expect.objectContaining({ kind: "assistant", text: "partial text", done: true }),
  );
  expect(state.items.filter((item) => item.kind === "system")).toEqual([
    expect.objectContaining({ text: "模型提供方过滤了这次回复。" }),
  ]);
});

test("runtime statuses display pauses and attached terminals never hold the run open", () => {
  const waiting = feed([ev({ type: "runtime_thread_status", status: "waiting_approval" })]);
  expect(waiting.run).toBe("waiting");
  expect(waiting.items.at(-1)).toMatchObject({ text: "外部运行时正在等你审批。" });
  const s = feed([
    ev({ type: "runtime_thread_status", status: "system_error" }),
    ev({
      type: "runtime_background_terminals",
      terminals: [{ processId: "run-1", pid: 12 }],
      hasMore: true,
    }),
    ev({ type: "turn_complete", reason: "completed" }),
  ]);
  expect(s.run).toBe("completed");
  expect(s.items.filter((item) => item.kind === "system").map((item) => item.text)).toEqual([
    "外部运行时报告了线程错误。",
    "后台终端：run-1（PID 12） 等",
  ]);
});

test("background work keeps the run live and an action hint uses the supplied label", () => {
  const background = feed([
    ev({ type: "stream_request_start", turnNumber: 1 }),
    ev({
      type: "runtime_background_tasks",
      waiting: true,
      hasMore: false,
      tasks: [{ id: "a", kind: "subagent" }],
    }),
  ]);
  expect(background.run).toBe("running");
  expect(background.items.at(-1)).toMatchObject({
    text: "外部运行时正在等待后台任务（1 个子代理）。",
  });
  const waiting = feed([
    ev({
      type: "runtime_thread_status",
      runtimeLabel: "Orchard Workshop",
      status: "waiting_input",
    }),
  ]);
  expect(waiting.run).toBe("waiting");
  expect(waiting.items.at(-1)).toMatchObject({ text: "Orchard Workshop 正在等你输入。" });
});
