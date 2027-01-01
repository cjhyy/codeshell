import { sessionItemLimits } from "./limits.js";
import { expect, test } from "bun:test";
import { sessionTurn, sessionItem } from "../../protocol/session-v3-items.js";
import type { FoldEvent } from "./events.js";
import {
  applyFoldOps,
  appendLargeText,
  boundedArguments,
  boundedText,
  foldEvents,
  summarizeTurn,
  summaryReplies,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listChildren,
  listTurns,
  parseFoldState,
  serializeFoldState,
  type FoldOp,
  type FoldSnapshot,
} from "./index.js";

// Synthetic placeholder data only: no real paths, prompts or usage figures.
const R1 = "run-1";
const R2 = "run-2";

function project(events: FoldEvent[], cuts: number[] = []) {
  let state = createFoldState("session-1");
  const snapshot = createFoldSnapshot();
  const ops: FoldOp[] = [];
  events.forEach((event, index) => {
    if (cuts.includes(index)) state = parseFoldState(serializeFoldState(state));
    const step = foldEvent(state, { event, ordinal: index + 1 });
    ops.push(...step);
    applyFoldOps(snapshot, step);
  });
  return { snapshot, state, ops };
}
const outline = (snapshot: FoldSnapshot) =>
  listTurns(snapshot).map((turn) => [
    turn.turnId,
    turn.status,
    turn.items.map((item) => `${item.type}:${item.itemId}:${item.status}`),
  ]);
const item = (snapshot: FoldSnapshot, turnId: string, itemId: string) => {
  const found = snapshot.items[turnId]?.[itemId];
  if (!found) throw new Error(`missing item ${turnId}/${itemId}`);
  return found as Record<string, any>;
};
const start = (runId = R1): FoldEvent => ({
  type: "session_started",
  sessionId: "session-1",
  promptTokens: 0,
  runId,
  timestamp: 1000,
});
const user = (text: string, runId = R1, extra: Record<string, unknown> = {}): FoldEvent =>
  ({ type: "session_user_message", text, runId, ...extra }) as FoldEvent;
const text = (value: string, runId = R1, agentId?: string): FoldEvent => ({
  type: "text_delta",
  text: value,
  runId,
  ...(agentId ? { agentId } : {}),
});
const think = (value: string, runId = R1): FoldEvent => ({
  type: "thinking_delta",
  text: value,
  runId,
});
const request = (messageId: string, runId = R1, agentId?: string): FoldEvent => ({
  type: "stream_request_start",
  turnNumber: 1,
  messageId,
  runId,
  ...(agentId ? { agentId } : {}),
});
const call = (
  id: string,
  toolName: string,
  extra: Record<string, unknown> = {},
  runId = R1,
  agentId?: string,
): FoldEvent =>
  ({
    type: "tool_use_start",
    toolCall: { id, toolName, args: { placeholder: id }, ...extra },
    runId,
    ...(agentId ? { agentId } : {}),
  }) as FoldEvent;
const result = (
  id: string,
  toolName: string,
  extra: Record<string, unknown> = {},
  runId = R1,
  agentId?: string,
): FoldEvent =>
  ({
    type: "tool_result",
    result: { id, toolName, result: `result of ${id}`, ...extra },
    runId,
    ...(agentId ? { agentId } : {}),
  }) as FoldEvent;
const done = (runId = R1, extra: Record<string, unknown> = {}): FoldEvent =>
  ({ type: "turn_complete", reason: "completed", runId, timestamp: 2000, ...extra }) as FoldEvent;

test("text is cut into segments by tool calls and the last one becomes the final reply", () => {
  const { snapshot } = project([
    start(),
    user("placeholder request", R1, { clientMessageId: "client-1" }),
    request("m1"),
    think("considering"),
    text("Looking"),
    text(" now."),
    call("call-1", "Bash", {
      presentation: "commandExecution",
      args: { command: "echo placeholder" },
    }),
    result("call-1", "Bash"),
    request("m2"),
    text("All done."),
    done(R1, { text: "All done.", durationMs: 12 }),
  ]);
  expect(outline(snapshot)).toEqual([
    [
      R1,
      "completed",
      [
        "userMessage:client-1:completed",
        "reasoning:run-1:reasoning:0:completed",
        "agentMessage:run-1:agentMessage:0:completed",
        "commandExecution:call-1:completed",
        "agentMessage:run-1:agentMessage:1:completed",
      ],
    ],
  ]);
  expect(item(snapshot, R1, "run-1:agentMessage:0").text).toEqual({ text: "Looking now." });
  expect(item(snapshot, R1, "run-1:agentMessage:0").final).toBeUndefined();
  expect(item(snapshot, R1, "run-1:agentMessage:1")).toMatchObject({
    text: { text: "All done." },
    final: true,
  });
  expect(item(snapshot, R1, "call-1")).toMatchObject({
    command: { text: "echo placeholder" },
    result: { text: "result of call-1" },
    ordinal: 7,
    updatedOrdinal: 8,
  });
  const [turn] = listTurns(snapshot);
  expect(turn).toMatchObject({
    firstUserItemId: "client-1",
    finalAgentItemId: "run-1:agentMessage:1",
    ordinal: 1,
    endOrdinal: 11,
    startedAt: 1000,
    completedAt: 2000,
    durationMs: 12,
    stats: {
      operations: 1,
      subAgents: 0,
      byType: { userMessage: 1, reasoning: 1, agentMessage: 2, commandExecution: 1 },
      backgroundRunning: 0,
    },
  });
});

test("live deltas and their merged journal record fold to the same text", () => {
  const live = project([start(), request("m1"), text("He"), text("llo"), text(" world"), done()]);
  const merged = project([start(), request("m1"), text("Hello world"), done()]);
  for (const { snapshot } of [live, merged]) {
    expect(item(snapshot, R1, "run-1:agentMessage:0")).toMatchObject({
      text: { text: "Hello world" },
      status: "completed",
    });
    expect(listTurns(snapshot)[0]!.items).toHaveLength(1);
  }
  // Each live delta says where it starts, so a client can drop what it already has.
  expect(live.ops.flatMap((op) => (op.op === "appendItem" ? [[op.offset, op.delta]] : []))).toEqual(
    [
      [0, "He"],
      [2, "llo"],
      [5, " world"],
    ],
  );
});

test("an explicitly shortened terminal copy preserves the streamed body across a checkpoint", () => {
  const { snapshot } = project(
    [
      start(),
      request("answer"),
      text("first "),
      text("second"),
      done(R1, { text: "first…", textTruncated: true }),
    ],
    [4],
  );
  const [turn] = listTurns(snapshot);
  expect(turn).toMatchObject({ status: "completed", finalAgentItemId: turn!.items[0]!.itemId });
  expect(turn!.items).toMatchObject([
    { text: { text: "first second" }, final: true, status: "completed" },
  ]);
});

test("unmarked terminal text still corrects even a longer streamed answer", () => {
  const { snapshot } = project([
    start(),
    request("answer"),
    text("first second"),
    done(R1, { text: "first…" }),
  ]);
  expect(listTurns(snapshot)[0]!.items).toMatchObject([{ text: { text: "first…" }, final: true }]);
});

test("a shortened terminal copy without deltas supplies the only available final text", () => {
  const { snapshot } = project([start(), done(R1, { text: "only…", textTruncated: true })]);
  const [turn] = listTurns(snapshot);
  expect(turn!.items).toHaveLength(1);
  expect(turn!.finalAgentItemId).toBe(turn!.items[0]!.itemId);
  expect(turn!.items[0]).toMatchObject({
    type: "agentMessage",
    text: { text: "only…" },
    final: true,
  });
});

test("the final assistant message replaces streamed text, or stands alone", () => {
  const assistant = (messageId: string, body: string): FoldEvent => ({
    type: "assistant_message",
    messageId,
    message: { role: "assistant", content: [{ type: "text", text: body }] },
    runId: R1,
  });
  const { snapshot } = project([
    start(),
    request("m1"),
    text("Draft answ"),
    assistant("m1", "Final answer."),
    request("m2"),
    assistant("m2", "Never streamed."),
    done(R1, { text: "Never streamed." }),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "agentMessage:run-1:agentMessage:0:completed",
    "agentMessage:run-1:agentMessage:1:completed",
  ]);
  expect(item(snapshot, R1, "run-1:agentMessage:0").text.text).toBe("Final answer.");
  expect(item(snapshot, R1, "run-1:agentMessage:1")).toMatchObject({
    text: { text: "Never streamed." },
    final: true,
  });
});

test("a tombstone removes the failed request's text, reasoning and tool placeholders", () => {
  const { snapshot, ops } = project([
    start(),
    user("placeholder", R1, { clientMessageId: "client-1" }),
    request("m1"),
    think("half a thought"),
    text("Half an ans"),
    call("call-x", "Read", { presentation: "fileRead" }),
    { type: "tombstone", messageId: "m1", runId: R1 },
    { type: "tombstone", messageId: "call-x", runId: R1 },
    request("m2"),
    text("Complete answer."),
    call("call-x", "Read", { presentation: "fileRead" }),
    result("call-x", "Read"),
    done(R1, { text: "Complete answer." }),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "userMessage:client-1:completed",
    "agentMessage:run-1:agentMessage:1:completed",
    "fileRead:call-x:completed",
  ]);
  expect(ops.filter((op) => op.op === "removeItems")).toEqual([
    {
      op: "removeItems",
      turnId: R1,
      itemIds: ["run-1:reasoning:0", "run-1:agentMessage:0"],
      ordinal: 7,
    },
    { op: "removeItems", turnId: R1, itemIds: ["call-x"], ordinal: 8 },
  ]);
  expect(snapshot.removed).toEqual([
    { turnId: R1, itemId: "run-1:reasoning:0", removedOrdinal: 7 },
    { turnId: R1, itemId: "run-1:agentMessage:0", removedOrdinal: 7 },
  ]);
  // The revoked placeholder id was reused by the retry, so it is no longer removed.
  expect(listTurns(snapshot)[0]!.stats).toMatchObject({
    operations: 1,
    byType: { userMessage: 1, agentMessage: 1, fileRead: 1 },
  });
  expect(JSON.stringify(snapshot.items)).not.toContain("Half an ans");
});

test("parallel tools keep their start order when results arrive out of order", () => {
  const { snapshot } = project([
    start(),
    request("m1"),
    call("call-a", "Grep", { presentation: "search" }),
    call("call-b", "Read", { presentation: "fileRead" }),
    call("call-c", "mcp__placeholder__lookup", { serverName: "placeholder" }),
    result("call-c", "mcp__placeholder__lookup"),
    result("call-b", "Read", { isError: true, error: "placeholder failure", result: undefined }),
    result("call-a", "Grep"),
    done(),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "search:call-a:completed",
    "fileRead:call-b:failed",
    "mcpToolCall:call-c:completed",
  ]);
  expect(item(snapshot, R1, "call-b")).toMatchObject({
    isError: true,
    error: { text: "placeholder failure" },
  });
  expect(item(snapshot, R1, "call-b").result).toBeUndefined();
  expect(item(snapshot, R1, "call-c")).toMatchObject({ server: "placeholder", updatedOrdinal: 6 });
  expect(item(snapshot, R1, "call-a").updatedOrdinal).toBe(8);
});

test("an undeclared tool is a generic call whatever its name or output says", () => {
  const { snapshot } = project([
    start(),
    call("call-1", "Bash", { args: { command: "rm placeholder" } }),
    result("call-1", "Bash", { result: "Started background job job_123" }),
    call("call-2", "Edit"),
    done(),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual(["toolCall:call-1:completed", "toolCall:call-2:failed"]);
  expect(item(snapshot, R1, "call-1").command).toBeUndefined();
  expect(item(snapshot, R1, "call-1").background).toBeUndefined();
  // The turn ended with no result for call-2.
  expect(item(snapshot, R1, "call-2").unfinished).toBe(true);
});

test("steers and Goal answers stay in the turn; only a plain message is its first", () => {
  const { snapshot } = project([
    start(),
    user("", R1, { injected: true, authority: "system" }),
    user("first request", R1, { clientMessageId: "client-1" }),
    text("working"),
    { type: "steer_injected", text: "also do this", id: "queue-7", runId: R1 },
    text("adjusting"),
    {
      type: "goal_progress",
      status: "not_met",
      round: 1,
      waitingForUser: "which option?",
      runId: R1,
    },
    user("option A", R1, { clientMessageId: "client-2", withinRun: true }),
    done(),
  ]);
  expect(outline(snapshot)).toEqual([
    [
      R1,
      "completed",
      [
        "userMessage:client-1:completed",
        "agentMessage:run-1:agentMessage:0:completed",
        "userMessage:queue-7:completed",
        "agentMessage:run-1:agentMessage:1:completed",
        "goal:run-1:goal:0:completed",
        "userMessage:client-2:completed",
      ],
    ],
  ]);
  expect(item(snapshot, R1, "queue-7").steer).toBe(true);
  expect(item(snapshot, R1, "client-2").withinRun).toBe(true);
  expect(item(snapshot, R1, "run-1:goal:0")).toMatchObject({
    event: "progress",
    progress: "not_met",
    round: 1,
    waitingForUser: { text: "which option?" },
  });
  expect(listTurns(snapshot)[0]!.firstUserItemId).toBe("client-1");
});

test("a message without a client id is identified by its run", () => {
  const { snapshot } = project([user("first"), done(), user("second", R2), done(R2)]);
  expect(outline(snapshot)).toEqual([
    [R1, "completed", ["userMessage:run-1:completed"]],
    [R2, "completed", ["userMessage:run-2:completed"]],
  ]);
});

test("events without a run attach to the latest turn, or to a synthetic one", () => {
  const orphan: FoldEvent = { type: "error", error: "late placeholder error" };
  const early = project([orphan]);
  expect(outline(early.snapshot)).toEqual([
    ["pre:session-1", "inProgress", ["notice:pre:session-1:notice:0:completed"]],
  ]);
  const late = project([start(), text("answer"), done(), start(R2), done(R2), orphan]);
  expect(outline(late.snapshot)).toEqual([
    [R1, "completed", ["agentMessage:run-1:agentMessage:0:completed"]],
    [R2, "completed", ["notice:run-2:notice:0:completed"]],
  ]);
  expect(listTurns(late.snapshot)[1]).toMatchObject({ status: "completed", updatedOrdinal: 6 });
});

test("output that arrives after its turn ended joins that turn, not the current one", () => {
  const { snapshot } = project([
    start(),
    user("one", R1, { clientMessageId: "client-1" }),
    text("first"),
    done(R1, { reason: "aborted_streaming" }),
    start(R2),
    user("two", R2, { clientMessageId: "client-2" }),
    text(" tail", R1),
    { type: "error", error: "late failure", runId: R1 },
    text("second", R2),
    done(R2),
  ]);
  expect(outline(snapshot)).toEqual([
    [
      R1,
      "interrupted",
      [
        "userMessage:client-1:completed",
        "agentMessage:run-1:agentMessage:0:completed",
        "agentMessage:run-1:agentMessage:1:completed",
        "notice:run-1:notice:0:completed",
      ],
    ],
    [
      R2,
      "completed",
      ["userMessage:client-2:completed", "agentMessage:run-2:agentMessage:0:completed"],
    ],
  ]);
  expect(listTurns(snapshot)[0]!.endOrdinal).toBe(4);
});

test("turn status, error and usage come from the terminal event", () => {
  const { snapshot } = project([
    start(),
    { type: "error", error: "model placeholder failure", runId: R1 },
    done(R1, { reason: "model_error" }),
    start(R2),
    done(R2, {
      reason: "completed",
      completionKind: "background_wait",
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    }),
    {
      type: "session_started",
      sessionId: "session-1",
      promptTokens: 0,
      runId: "run-3",
      trigger: "background_wake",
      backgroundWorkIds: ["work-9"],
    },
    done("run-3", { reason: "aborted_tools" }),
  ]);
  const [failed, waited, woken] = listTurns(snapshot);
  expect(failed).toMatchObject({
    status: "failed",
    reason: "model_error",
    error: { text: "model placeholder failure" },
  });
  expect(waited).toMatchObject({
    status: "completed",
    completionKind: "background_wait",
    usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
  });
  expect(waited!.finalAgentItemId).toBeUndefined();
  expect(woken).toMatchObject({
    status: "interrupted",
    trigger: "backgroundWake",
    wakeWorkIds: ["work-9"],
  });
});

test("enforces the protocol limit on todo titles while folding history", () => {
  const long = "x".repeat(8200);
  const { snapshot } = project([
    start(),
    {
      type: "task_update",
      tasks: [{ id: "1", subject: long, activeForm: long, status: "pending" }],
      runId: R1,
    },
  ]);
  const tasks = item(snapshot, R1, "run-1:todoList").tasks;
  expect(tasks[0].subject).toHaveLength(8192);
  expect(tasks[0].activeForm).toHaveLength(8192);
});

test("goal, compaction, todo and diff events fold to their own items", () => {
  const { snapshot } = project([
    start(),
    {
      type: "goal_set",
      objective: "placeholder objective",
      replaced: false,
      goalId: "g1",
      runId: R1,
    },
    call("todo-1", "TodoWrite", { presentation: "todoList" }),
    { type: "task_update", tasks: [{ id: "1", subject: "a", status: "pending" }], runId: R1 },
    result("todo-1", "TodoWrite"),
    { type: "task_update", tasks: [{ id: "1", subject: "a", status: "completed" }], runId: R1 },
    { type: "context_compact", strategy: "summary", before: 10, after: 4, runId: R1 },
    call("edit-1", "Edit", { presentation: "fileChange" }),
    result("edit-1", "Edit"),
    {
      type: "turn_diff",
      turnId: R1,
      cwd: "/placeholder/workspace",
      files: [
        {
          path: "/placeholder/workspace/a.ts",
          status: "modified",
          diff: "@@ a",
          added: 3,
          removed: 1,
        },
        {
          path: "/placeholder/workspace/b.ts",
          status: "added",
          diff: "@@ b",
          added: 5,
          removed: 0,
        },
      ],
      trackedPaths: [],
      toolCallIds: ["edit-1"],
      complete: true,
      omissions: [],
      runId: R1,
    },
    { type: "goal_cleared", goalId: "g1", runId: R1 },
    done(),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "goal:run-1:goal:0:completed",
    "todoList:run-1:todoList:completed",
    "contextCompaction:run-1:contextCompaction:0:completed",
    "fileChange:edit-1:completed",
    "fileChange:run-1:fileChange:turn:completed",
    "goal:run-1:goal:1:completed",
  ]);
  expect(item(snapshot, R1, "run-1:todoList").tasks).toEqual([
    { id: "1", subject: "a", status: "completed" },
  ]);
  expect(item(snapshot, R1, "edit-1").scope).toBe("tool");
  expect(item(snapshot, R1, "run-1:fileChange:turn")).toMatchObject({
    scope: "turn",
    complete: true,
    files: [
      {
        path: "/placeholder/workspace/a.ts",
        status: "modified",
        diff: { text: "@@ a" },
        added: 3,
        removed: 1,
      },
      {
        path: "/placeholder/workspace/b.ts",
        status: "added",
        diff: { text: "@@ b" },
        added: 5,
        removed: 0,
      },
    ],
  });
  const stats = listTurns(snapshot)[0]!.stats;
  expect(stats.changedFiles).toEqual({
    count: 2,
    added: 8,
    removed: 1,
    names: ["/placeholder/workspace/a.ts", "/placeholder/workspace/b.ts"],
  });
  // The todo tool call itself is not an operation row; the list is.
  expect(stats.operations).toBe(1);
  expect(stats.byType.todoList).toBe(1);
});

test("a field over the index limit is cut and says how long it was", () => {
  const long = "x".repeat(70_000);
  const { snapshot } = project([
    start(),
    text(long.slice(0, 40_000)),
    text(long.slice(40_000)),
    call("call-1", "Bash", { presentation: "commandExecution" }),
    result("call-1", "Bash", { result: long }),
    done(),
  ]);
  for (const field of [
    item(snapshot, R1, "run-1:agentMessage:0").text,
    item(snapshot, R1, "call-1").result,
  ]) {
    expect(field.text).toHaveLength(65_536);
    expect(field).toMatchObject({ truncated: true, totalLength: 70_000 });
  }
});

test("a sub-agent's work stays under it in the turn that started it", () => {
  const { snapshot } = project([
    start(),
    user("delegate", R1, { clientMessageId: "client-1" }),
    call("spawn-1", "Agent", { presentation: "subAgent" }),
    {
      type: "agent_start",
      agentId: "agent-a",
      description: "placeholder task",
      name: "helper",
      toolCallId: "spawn-1",
      runId: R1,
    },
    call("call-1", "Read", { presentation: "fileRead" }, R1, "agent-a"),
    { type: "agent_backgrounded", agentId: "agent-a", description: "placeholder task", runId: R1 },
    result("spawn-1", "Agent"),
    done(),
    start(R2),
    user("next", R2, { clientMessageId: "client-2" }),
    // Events of the still-running agent now carry the parent's current run.
    result("call-1", "Read", {}, R2, "agent-a"),
    {
      type: "agent_start",
      agentId: "agent-b",
      description: "nested task",
      parentAgentId: "agent-a",
      runId: R2,
    },
    call("call-1", "Grep", { presentation: "search" }, R2, "agent-b"),
    result("call-1", "Grep", {}, R2, "agent-b"),
    text("nested text", R2, "agent-b"),
    {
      type: "agent_end",
      agentId: "agent-b",
      description: "nested task",
      text: "nested result",
      runId: R2,
    },
    text("child text", R2, "agent-a"),
    text("parent text", R2),
    {
      type: "background_agent_completed",
      agentId: "agent-a",
      description: "placeholder task",
      status: "completed",
      finalText: "agent result",
      enqueuedAt: 5,
    },
    done(R2),
  ]);
  expect(outline(snapshot)).toEqual([
    [R1, "completed", ["userMessage:client-1:completed", "subAgent:agent-a:completed"]],
    [
      R2,
      "completed",
      ["userMessage:client-2:completed", "agentMessage:run-2:agentMessage:0:completed"],
    ],
  ]);
  expect(
    listChildren(snapshot, R1, "agent-a").map(
      (child) => `${child.type}:${child.itemId}:${child.status}`,
    ),
  ).toEqual([
    "fileRead:agent-a:call-1:completed",
    "subAgent:agent-b:completed",
    "agentMessage:agent-a:agentMessage:0:completed",
  ]);
  expect(
    listChildren(snapshot, R1, "agent-b").map(
      (child) => `${child.type}:${child.itemId}:${child.status}`,
    ),
  ).toEqual(["search:agent-b:call-1:completed", "agentMessage:agent-b:agentMessage:0:completed"]);
  expect(item(snapshot, R1, "agent-a")).toMatchObject({
    agentKind: "native",
    agentId: "agent-a",
    toolCallId: "spawn-1",
    name: "helper",
    background: true,
    childCount: 3,
    result: { text: "agent result" },
  });
  expect(item(snapshot, R1, "agent-b")).toMatchObject({
    parentItemId: "agent-a",
    childCount: 2,
    result: { text: "nested result" },
  });
  const [first, second] = listTurns(snapshot);
  expect(first!.stats).toMatchObject({ subAgents: 1, operations: 0, backgroundRunning: 0 });
  expect(second!.stats.subAgents).toBe(0);
  // The spawning tool call never became a row of its own.
  expect(snapshot.items[R1]!["spawn-1"]).toBeUndefined();
});

test("a native completion without workKind is not repeated after agent_end", () => {
  const { snapshot, ops } = project([
    start(),
    { type: "agent_start", agentId: "agent-a", description: "task", runId: R1 },
    { type: "agent_end", agentId: "agent-a", description: "task", text: "result", runId: R1 },
    done(),
    {
      type: "background_agent_completed",
      agentId: "agent-a",
      description: "task",
      status: "completed",
      finalText: "result",
      enqueuedAt: 5,
    },
  ]);
  expect(outline(snapshot)).toEqual([[R1, "completed", ["subAgent:agent-a:completed"]]]);
  expect(ops.filter((op) => op.op === "upsertItem")).toHaveLength(1);
  expect(item(snapshot, R1, "agent-a").updatedOrdinal).toBe(3);
});

test("a sub-agent's failed request is revoked inside that agent only", () => {
  const { snapshot } = project([
    start(),
    request("m1"),
    text("parent text"),
    { type: "agent_start", agentId: "agent-a", description: "task", runId: R1 },
    request("m1", R1, "agent-a"),
    text("child half", R1, "agent-a"),
    { type: "tombstone", messageId: "m1", agentId: "agent-a", runId: R1 },
    text("child retry", R1, "agent-a"),
    { type: "agent_end", agentId: "agent-a", description: "task", error: "placeholder", runId: R1 },
    done(),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "agentMessage:run-1:agentMessage:0:completed",
    "subAgent:agent-a:failed",
  ]);
  expect(listChildren(snapshot, R1, "agent-a").map((child) => child.itemId)).toEqual([
    "agent-a:agentMessage:1",
  ]);
  expect(item(snapshot, R1, "agent-a").childCount).toBe(1);
});

test("a trailing event for a run that is not remembered never starts a turn", () => {
  const { snapshot } = project([
    start(),
    text("answer"),
    done(),
    { type: "error", error: "late placeholder", runId: "run-forgotten" },
    result("call-ghost", "Read", { presentation: "fileRead" }, "run-forgotten"),
    {
      type: "background_agent_completed",
      agentId: "work-ghost",
      description: "placeholder",
      status: "completed",
      workKind: "video",
      enqueuedAt: 7,
      runId: "run-forgotten",
    },
    done("run-forgotten"),
  ]);
  expect(outline(snapshot)).toEqual([
    [
      R1,
      "completed",
      [
        "agentMessage:run-1:agentMessage:0:completed",
        "notice:run-1:notice:0:completed",
        "fileRead:call-ghost:completed",
        "toolCall:work-ghost:completed",
      ],
    ],
  ]);
});

test("a turn woken by background work has no first user message", () => {
  const { snapshot } = project([
    {
      type: "session_started",
      sessionId: "session-1",
      promptTokens: 0,
      runId: R1,
      trigger: "background_wake",
    },
    { type: "steer_injected", text: "steer first", id: "queue-1", runId: R1 },
    user("goal answer", R1, { clientMessageId: "client-9", withinRun: true }),
    text("continuing"),
    done(R1, { text: "continuing" }),
  ]);
  const [turn] = listTurns(snapshot);
  expect(turn!.firstUserItemId).toBeUndefined();
  expect(turn).toMatchObject({
    trigger: "backgroundWake",
    finalAgentItemId: "run-1:agentMessage:0",
  });
  expect(turn!.items.map((entry) => entry.itemId)).toEqual([
    "queue-1",
    "client-9",
    "run-1:agentMessage:0",
  ]);
});

test("the same user message echoed twice is one item counted once", () => {
  const { snapshot } = project([
    user("hello", R1, { clientMessageId: "client-1" }),
    start(),
    user("hello", R1, { clientMessageId: "client-1" }),
    done(),
    done(),
  ]);
  expect(outline(snapshot)).toEqual([[R1, "completed", ["userMessage:client-1:completed"]]]);
  expect(item(snapshot, R1, "client-1").ordinal).toBe(1);
  expect(listTurns(snapshot)[0]).toMatchObject({
    endOrdinal: 4,
    stats: { byType: { userMessage: 1 } },
  });
});

test("events of an agent that was never announced still land under one agent item", () => {
  const { snapshot } = project([
    start(),
    text("child first", R1, "agent-x"),
    { type: "agent_start", agentId: "agent-x", description: "announced late", runId: R1 },
    { type: "agent_end", agentId: "agent-x", description: "announced late", runId: R1 },
    // Output after the agent ended is shown, already finished.
    text("child late", R1, "agent-x"),
    done(),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual(["subAgent:agent-x:completed"]);
  expect(item(snapshot, R1, "agent-x")).toMatchObject({
    description: "announced late",
    childCount: 2,
  });
  expect(
    listChildren(snapshot, R1, "agent-x").map((child) => [child.itemId, child.status]),
  ).toEqual([
    ["agent-x:agentMessage:0", "completed"],
    ["agent-x:agentMessage:1", "completed"],
  ]);
});

test("a foreground sub-agent left open ends with its turn", () => {
  const { snapshot } = project([
    start(),
    { type: "agent_start", agentId: "agent-a", description: "task", runId: R1 },
    call("call-1", "Read", { presentation: "fileRead" }, R1, "agent-a"),
    done(R1, { reason: "aborted_tools" }),
  ]);
  expect(outline(snapshot)).toEqual([[R1, "interrupted", ["subAgent:agent-a:failed"]]]);
});

test("turns older than the remembered window are forgotten, and late output joins the latest", () => {
  const events: FoldEvent[] = [];
  for (let turn = 0; turn < 70; turn++)
    events.push(start(`run-${turn}`), text(`answer ${turn}`, `run-${turn}`), done(`run-${turn}`));
  events.push(text("very late", "run-0"), text("late", "run-60"));
  const { snapshot, state } = project(events);
  expect(Object.keys(state.turns)).toHaveLength(65);
  expect(state.turns["run-0"]).toBeUndefined();
  const turns = listTurns(snapshot);
  expect(turns).toHaveLength(70);
  expect(turns[0]!.items.map((entry) => entry.itemId)).toEqual(["run-0:agentMessage:0"]);
  expect(turns[60]!.items.map((entry) => entry.itemId)).toEqual([
    "run-60:agentMessage:0",
    "run-60:agentMessage:1",
  ]);
  expect(turns[69]!.items.map((entry) => entry.itemId)).toEqual([
    "run-69:agentMessage:0",
    "run-69:agentMessage:1",
  ]);
});

const bytes = (s: string) => new TextEncoder().encode(s).length;
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value));

function checkPaths(events: FoldEvent[]) {
  const inputs = events.map((event, index) => ({ event, ordinal: index + 1 }));
  const live = project(events);
  for (const turn of listTurns(live.snapshot)) {
    expect(sessionTurn.safeParse({ ...turn, itemsView: "full" }).error?.issues ?? []).toEqual([]);
    expect(
      sessionTurn.safeParse({
        ...turn,
        itemsView: "summary",
        items: summarizeTurn(live.snapshot, turn.turnId),
      }).error?.issues ?? [],
    ).toEqual([]);
    for (const entry of Object.values(live.snapshot.items[turn.turnId] ?? {}))
      sessionItem.parse(entry);
  }
  const rebuild = applyFoldOps(
    createFoldSnapshot(),
    foldEvents(createFoldState("session-1"), inputs),
  );
  expect(rebuild).toEqual(live.snapshot);
  for (let cut = 0; cut <= inputs.length; cut++) {
    const state = createFoldState("session-1");
    const before = foldEvents(state, inputs.slice(0, cut));
    const after = foldEvents(parseFoldState(serializeFoldState(state)), inputs.slice(cut));
    expect([...before, ...after]).toEqual(live.ops);
    const restored = json(applyFoldOps(createFoldSnapshot(), before));
    applyFoldOps(restored, json(after));
    expect(json(restored)).toEqual(json(live.snapshot));
  }
  return live;
}

test("UTF-8 previews preserve complete code points and the original total", () => {
  const big = "中".repeat(30000);
  const field = boundedText(big);
  expect(bytes(field.text)).toBe(65535);
  expect(field).toMatchObject({ truncated: true, totalLength: 90000 });
  expect(boundedText("中😀", 6).text).toBe("中");
  const args = boundedArguments({ big });
  expect("preview" in args).toBe(true);
  if (!("preview" in args)) throw new Error("missing preview");
  expect(bytes(args.preview)).toBeLessThanOrEqual(65536);
  expect(args.totalLength).toBe(bytes(JSON.stringify({ big })));
  const { snapshot } = checkPaths([user(big), text(big), done(R1, { text: big })]);
  const summary = summarizeTurn(snapshot, R1);
  expect(
    summary.map((i) => "text" in i && [bytes(i.text.text), i.text.totalLength, i.text.truncated]),
  ).toEqual([
    [1023, 90000, true],
    [2046, 90000, true],
  ]);
});

test("append after truncation and overlap uses string offsets, even after JSON recovery", () => {
  const prefix = "中".repeat(21845);
  const full = prefix + "😀甲乙";
  let field = json(boundedText(prefix + "😀"));
  field = json(appendLargeText(field, prefix.length, "😀甲"));
  field = json(appendLargeText(field, prefix.length + 2, "甲乙"));
  expect(field.totalLength).toBe(bytes(full));
  expect(field.text).toBe(prefix);
  expect(appendLargeText(field, 0, full)).toEqual(field);
  expect(field).toEqual(boundedText(full));
  for (const room of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
    const head = "a".repeat(65536 - room);
    const tail = "😀中😀末";
    const expected = boundedText(head + tail);
    for (let i = 0; i <= tail.length; i++) {
      const first = json(appendLargeText({ text: head }, head.length, tail.slice(0, i)));
      const joined = appendLargeText(first, head.length + i, tail.slice(i));
      expect(joined.totalLength).toBe(bytes(head + tail));
      expect(joined).toEqual(expected);
    }
  }
  const { snapshot, ops } = checkPaths([
    start(),
    text(prefix),
    text("😀"),
    text("甲"),
    text("乙"),
    done(),
  ]);
  expect(ops.flatMap((op) => (op.op === "appendItem" ? [op.offset] : []))).toEqual([
    0,
    prefix.length,
    prefix.length + 2,
    prefix.length + 3,
  ]);
  expect(item(snapshot, R1, R1 + ":agentMessage:0").text).toEqual(boundedText(full));
});

test("turn_diff charges per file and total retained bytes", () => {
  const diff = "😀".repeat(20000);
  const files = Array.from({ length: 5 }, (_, i) => ({
    path: "f" + i,
    diff,
    status: "modified" as const,
    added: 1,
    removed: 0,
  }));
  const { snapshot } = project([
    start(),
    {
      type: "turn_diff",
      runId: R1,
      turnId: R1,
      cwd: "workspace",
      files,
      trackedPaths: [],
      toolCallIds: [],
      omissions: [],
      complete: true,
    },
  ]);
  const changes = item(snapshot, R1, R1 + ":fileChange:turn").files;
  expect(changes.map((f) => f.diff && [bytes(f.diff.text), f.diff.totalLength])).toEqual([
    [65536, 80000],
    [65536, 80000],
    [65536, 80000],
    [65536, 80000],
    undefined,
  ]);
  expect(changes[4].diffDeferred).toBe(true);
});

test("preliminary user echo cannot publish a second bubble or split an active message", () => {
  const echo: FoldEvent = {
    type: "session_user_message",
    clientMessageId: "next",
    text: "preview",
  };
  expect(project([echo]).ops).toEqual([]);
  const official = user("actual", R2, { clientMessageId: "next" });
  const { snapshot } = checkPaths([
    start(),
    text("a"),
    echo,
    text("b"),
    done(),
    echo,
    official,
    start(R2),
    text("c", R2),
    official,
    text("d", R2),
    done(R2),
  ]);
  expect(outline(snapshot)).toEqual([
    [R1, "completed", ["agentMessage:run-1:agentMessage:0:completed"]],
    [
      R2,
      "completed",
      ["userMessage:next:completed", "agentMessage:run-2:agentMessage:0:completed"],
    ],
  ]);
  expect(item(snapshot, R2, "next").text.text).toBe("actual");
  expect(item(snapshot, R2, R2 + ":agentMessage:0").text.text).toBe("cd");
});

test("internal inputs stay hidden while genuine runless input, Goal answers and steers keep their owner", () => {
  for (const extra of [
    { injected: true },
    { authority: "system" },
    { authority: "agent" },
    { authority: "policy" },
  ]) {
    expect(project([user("private", R1, { clientMessageId: "inner", ...extra })]).ops).toEqual([]);
  }
  const { snapshot } = checkPaths([
    { type: "session_user_message", text: "standalone" },
    start(),
    { type: "session_user_message", text: "answer", withinRun: true, clientMessageId: "goal" },
    { type: "steer_injected", text: "follow", clientMessageId: "steer" },
    done(),
  ]);
  expect(listTurns(snapshot).map((t) => t.items.length)).toEqual([1, 2]);
  expect(item(snapshot, R1, "goal").withinRun).toBe(true);
  expect(item(snapshot, R1, "steer").steer).toBe(true);
  expect(snapshot.turns[R1]!.firstUserItemId).toBeUndefined();
});

test("structured async answers survive either input route without interpreting display text", () => {
  const ask = [
    call("q", "Ask", { presentation: "question" }),
    result("q", "Ask", { question: { status: "asked", requestId: "req" } }),
  ];
  for (const type of ["session_user_message", "steer_injected"] as const) {
    const reply: FoldEvent = {
      type,
      clientMessageId: "ask-user-req",
      runId: R2,
      text: "display",
      asyncAnswer: { requestId: "req", answer: "原始回答" },
    };
    const { snapshot } = checkPaths([...ask, done(), start(R2), reply, reply, done(R2)]);
    expect(item(snapshot, R1, "q")).toMatchObject({
      outcome: "answered",
      answer: { text: "原始回答" },
      answeredBy: "ask-user-req",
    });
    expect(item(snapshot, R2, "ask-user-req")).toMatchObject({
      answers: "q",
      text: { text: "display" },
    });
  }
  const { snapshot } = project([
    ...ask,
    done(),
    user("display", R2, { clientMessageId: "ask-user-req" }),
  ]);
  expect(item(snapshot, R1, "q").answer).toBeUndefined();
  expect(item(snapshot, R1, "q").answeredBy).toBe("ask-user-req");
});

test("summary keeps every top-level text in order, with errors and waiting requests", () => {
  const events: FoldEvent[] = [
    user("u"),
    text("first"),
    call("tool", "Tool"),
    result("tool", "Tool"),
    call("q", "Ask", { presentation: "question" }),
    result("q", "Ask", { question: { status: "asked", requestId: "req" } }),
    { type: "approval_requested", runId: R1, requestId: "p", toolName: "tool", action: "check" },
    text("last"),
    { type: "error", runId: R1, error: "problem" },
  ];
  for (const extra of [
    [],
    [done(R1, { reason: "aborted_streaming" })],
    [done(R1, { reason: "model_error" })],
  ]) {
    const { snapshot } = project([...events, ...extra]);
    expect(summarizeTurn(snapshot, R1).map((i) => ("text" in i ? i.text.text : i.type))).toEqual([
      "u",
      "first",
      "question",
      "approval",
      "last",
      "problem",
    ]);
    expect(snapshot.turns[R1]!.finalAgentItemId).toBeUndefined();
  }
});

test("only a segment after the last hard boundary can become the authoritative final reply", () => {
  const tool = [call("t", "Tool"), result("t", "Tool")];
  const assistant: FoldEvent = {
    type: "assistant_message",
    messageId: "m",
    runId: R1,
    message: { role: "assistant", content: "interim" },
  };
  const cases: [FoldEvent[], string[], string?][] = [
    [[text("interim"), ...tool], ["interim", "final"], "final"],
    [[request("m"), text("interim"), ...tool, assistant], ["interim", "final"], "final"],
    [[text("interim"), ...tool, text("fin")], ["interim", "final"], "final"],
    [[text("interim"), ...tool, text("final")], ["interim", "final"], "final"],
    [
      [
        request("m"),
        text("interim"),
        ...tool,
        text("fin"),
        { ...assistant, message: { role: "assistant", content: "interimfinal" } },
      ],
      ["interim", "final"],
      "final",
    ],
    [[text("fin")], ["final"], "final"],
    [[], ["final"], "final"],
    [[...tool], []],
    [[text("draft"), ...tool], ["draft"]],
  ];
  for (const [events, expected, final] of cases) {
    const { snapshot } = checkPaths([start(), ...events, done(R1, { text: final })]);
    const messages = listTurns(snapshot)[0]!.items.filter((i) => i.type === "agentMessage");
    expect(messages.map((i) => i.text.text)).toEqual(expected);
    expect(messages.filter((i) => i.final).map((i) => i.text.text)).toEqual(final ? [final] : []);
    expect(snapshot.turns[R1]!.finalAgentItemId).toBe(final ? messages.at(-1)!.itemId : undefined);
  }
});

test("cumulative argument objects replace the prior command snapshot", () => {
  const args = (command: string): FoldEvent => ({
    type: "tool_use_args_delta",
    runId: R1,
    toolCallId: "t",
    args: { command },
  });
  const { snapshot } = checkPaths([
    start(),
    call("t", "Tool", { presentation: "commandExecution" }),
    args("中"),
    args("中😀"),
    done(),
  ]);
  expect(item(snapshot, R1, "t")).toMatchObject({
    args: { value: { command: "中😀" } },
    command: { text: "中😀" },
  });
});

test("whole CLI messages preserve independent content blocks through replay", () => {
  const content = [
    { type: "text", text: "a" },
    { type: "tool_use", id: "t" },
    { type: "text", text: "b" },
  ] as const;
  const observed: FoldEvent = {
    type: "assistant_message",
    message: { role: "assistant", content: [...content] },
    runId: R1,
    itemSource: { channel: "fileTracker", itemId: "m" },
  };
  const { snapshot } = checkPaths([
    start(),
    observed,
    { ...observed, itemSource: { channel: "roomAgent", itemId: "m" } },
    done(R1, { text: "b" }),
  ]);
  expect(
    listTurns(snapshot)[0]!.items.map((i) => i.type === "agentMessage" && i.text.text),
  ).toEqual(["a", "b"]);
});

test("replay of a settled CLI message never splits another open item", () => {
  const from = (itemId: string, body: string, channel: "fileTracker" | "roomAgent"): FoldEvent => ({
    type: "text_delta",
    text: body,
    runId: R1,
    itemSource: { channel, itemId },
  });
  const { snapshot } = checkPaths([
    start(),
    from("one", "old", "fileTracker"),
    from("two", "open", "fileTracker"),
    from("one", "old", "roomAgent"),
    from("two", "o", "roomAgent"),
    from("two", "pen!", "roomAgent"),
    done(),
  ]);
  expect(item(snapshot, R1, "one").text.text).toBe("old");
  expect(item(snapshot, R1, "two").text.text).toBe("open!");
  expect(snapshot.turns[R1]!.stats.byType.agentMessage).toBe(2);
});

test("a recorded tool block and a late whole assistant event never replace the next segment with combined text", () => {
  const assistant: FoldEvent = {
    type: "assistant_message",
    runId: R1,
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "before" },
        { type: "tool_use", id: "t" },
        { type: "text", text: "after" },
      ],
    },
  };
  const { snapshot } = checkPaths([
    start(),
    text("before"),
    call("t", "Tool"),
    text("after"),
    assistant,
    done(),
  ]);
  expect(
    listTurns(snapshot)[0]!.items.flatMap((i) => (i.type === "agentMessage" ? [i.text.text] : [])),
  ).toEqual(["before", "after"]);
});

test("a repeated terminal copy of the same complete segment is not an extra item", () => {
  const { snapshot } = checkPaths([
    start(),
    text("中"),
    text("😀"),
    call("t", "Tool"),
    done(R1, { text: "中😀" }),
  ]);
  expect(listTurns(snapshot)[0]!.items.filter((i) => i.type === "agentMessage")).toHaveLength(1);
  expect(item(snapshot, R1, R1 + ":agentMessage:0").final).toBe(true);
});

test("reasoning and text sharing one CLI message id never replace one another", () => {
  const pair = (channel: "fileTracker" | "roomAgent"): FoldEvent[] => [
    { type: "thinking_delta", text: "think", runId: R1, itemSource: { channel, itemId: "m" } },
    { type: "text_delta", text: "say", runId: R1, itemSource: { channel, itemId: "m" } },
  ];
  const { snapshot } = checkPaths([start(), ...pair("fileTracker"), ...pair("roomAgent"), done()]);
  expect(listTurns(snapshot)[0]!.items.map((i) => [i.type, "text" in i && i.text.text])).toEqual([
    ["reasoning", "think"],
    ["agentMessage", "say"],
  ]);
});

test("replayed request boundaries cannot cut a different open CLI item", () => {
  const first = { ...request("m1"), itemSource: { channel: "fileTracker" as const } };
  const second = { ...request("m2"), itemSource: { channel: "roomAgent" as const } };
  const part = { ...text("x"), itemSource: { channel: "roomAgent" as const, itemId: "two" } };
  const { snapshot } = checkPaths([
    start(),
    first,
    second,
    part,
    { ...first, itemSource: { channel: "roomAgent" } },
    part,
    done(),
  ]);
  expect(item(snapshot, R1, "two").text.text).toBe("xx");
  expect(snapshot.turns[R1]!.stats.byType.agentMessage).toBe(1);
});

test("a settled answer replay never restarts a pending async question", () => {
  const { snapshot } = checkPaths([
    start(),
    call("t", "Ask", { presentation: "question" }),
    result("t", "Ask", { question: { status: "asked", requestId: "q" } }),
    done(),
    user("display", R2, {
      clientMessageId: "ask-user-q",
      asyncAnswer: { requestId: "q", answer: "a" },
    }),
    result("t", "Ask", { question: { status: "asked", requestId: "q" } }),
    done(R2),
  ]);
  expect(item(snapshot, R1, "t")).toMatchObject({ answer: { text: "a" }, status: "completed" });
  expect(summarizeTurn(snapshot, R1)).toEqual([]);
});

test("a closed successful turn with no final answer still shows the text it wrote", () => {
  const { snapshot } = checkPaths([
    start(),
    text("progress"),
    call("t", "Tool"),
    result("t", "Tool"),
    done(),
  ]);
  expect(summarizeTurn(snapshot, R1).map((i) => "text" in i && i.text.text)).toEqual(["progress"]);
});

test("a long turn's summary leaves out its oldest replies, never one in the middle", () => {
  const steps = Array.from({ length: 60 }, (_, n) => [
    text(`${n}:` + "y".repeat(1500)),
    call("t" + n, "Tool"),
    result("t" + n, "Tool"),
  ]).flat();
  const { snapshot } = project([user("u"), ...steps, text("last"), done(R1, { text: "last" })]);
  const [first, ...replies] = summarizeTurn(snapshot, R1);
  expect(first!.type).toBe("userMessage");
  const all = listTurns(snapshot)[0]!.items.filter((i) => i.type === "agentMessage");
  expect(snapshot.turns[R1]!.stats.byType.agentMessage).toBe(all.length);
  expect(replies.length).toBeGreaterThan(10);
  expect(replies.length).toBeLessThan(all.length);
  expect(replies).toEqual(all.slice(-replies.length));
  expect(bytes(JSON.stringify(replies.slice(0, -1)))).toBeLessThanOrEqual(
    sessionItemLimits.summaryReplyBytes + 1,
  );
  // Bodies are only read until the budget is spent.
  let read = 0;
  const counted = function* () {
    for (const reply of [...all].reverse()) {
      read++;
      yield reply;
    }
  };
  expect(summaryReplies(counted())).toEqual(replies);
  expect(read).toBe(replies.length + 1);
  expect(summaryReplies(all, 1)).toEqual([all[0]!]);
});

test("a canonical runless input includes its Session identity and belongs to the previous turn", () => {
  const { snapshot } = checkPaths([
    start(),
    done(),
    {
      type: "session_user_message",
      text: "canonical",
      clientMessageId: "c",
      sessionId: "session-1",
    },
  ]);
  expect(item(snapshot, R1, "c").text.text).toBe("canonical");
});

test("summary events cannot leak a pending private result or add tool fields to a question", () => {
  const summary: FoldEvent = {
    type: "tool_summary",
    runId: R1,
    toolCallIds: ["t"],
    summary: "private-placeholder",
  };
  const events = [
    start(),
    call("t", "Tool"),
    summary,
    result("t", "Tool", { withheld: true }),
    summary,
    done(),
  ];
  expect(JSON.stringify(project(events).ops)).not.toContain("private-placeholder");
  const { snapshot } = checkPaths([
    start(),
    call("t", "Ask", { presentation: "question" }),
    result("t", "Ask", { question: { status: "asked", requestId: "ask" } }),
    summary,
    done(),
  ]);
  expect(item(snapshot, R1, "t").summary).toBeUndefined();
});

test("approval replay cannot reinstate an expired request or split the current answer", () => {
  const approval: FoldEvent = {
    type: "approval_requested",
    toolName: "tool",
    requestId: "q",
    action: "check",
    runId: R1,
  };
  const { snapshot } = checkPaths([
    start(),
    text("before"),
    approval,
    { type: "approval_resolved", requestId: "q", decision: "expired", decidedBy: { kind: "host" } },
    text("a"),
    approval,
    text("b"),
    done(R1, { text: "ab" }),
  ]);
  expect(item(snapshot, R1, "q").status).toBe("completed");
  expect(snapshot.turns[R1]!.stats.byType.approval).toBe(1);
  expect(
    listTurns(snapshot)[0]!
      .items.filter((i) => i.type === "agentMessage")
      .map((i) => i.text.text),
  ).toEqual(["before", "ab"]);
});

test("a hidden native spawn cannot expose its prompt, child text or completion", () => {
  const hidden = "private-placeholder";
  const { ops, snapshot } = checkPaths([
    start(),
    call("t", "Agent", { presentation: "subAgent", uiVisibility: "hidden" }),
    { type: "agent_start", agentId: "a", runId: R1, toolCallId: "t", description: hidden },
    text(hidden, R1, "a"),
    { type: "agent_end", agentId: "a", description: hidden, text: hidden, runId: R1 },
    result("t", "Agent", { result: hidden }),
    done(),
  ]);
  expect(JSON.stringify(ops)).not.toContain(hidden);
  expect(listTurns(snapshot)[0]!.items).toEqual([]);
});

test("a late worktree update reclassifies only that worker's files", () => {
  const { snapshot } = checkPaths([
    start(),
    {
      type: "background_work_started",
      runId: R1,
      workId: "w",
      toolCallId: "t",
      workKind: "cc",
      background: true,
      description: "work",
    },
    done(),
    {
      type: "background_agent_completed",
      workKind: "cc",
      agentId: "w",
      status: "completed",
      enqueuedAt: 2,
      description: "work",
      changedFiles: ["a"],
    },
    {
      type: "background_work_updated",
      workId: "w",
      worktree: { branch: "isolated", disposition: "discarded" },
    },
  ]);
  expect(snapshot.turns[R1]!.stats.changedFiles).toBeUndefined();
  expect(snapshot.turns[R1]!.stats.workChanges).toMatchObject([
    { isolated: true, worktree: { disposition: "discarded" } },
  ]);
});

test("new argument snapshots can retract earlier projected command fields", () => {
  const { snapshot } = checkPaths([
    start(),
    call("t", "Tool", { presentation: "commandExecution", args: { command: "old", cwd: "old" } }),
    { type: "tool_use_args_delta", toolCallId: "t", args: {}, runId: R1 },
    done(),
  ]);
  const tool = item(snapshot, R1, "t");
  expect(tool.args).toEqual({ value: {} });
  expect(tool.command).toBeUndefined();
  expect(tool.cwd).toBeUndefined();
});

test("a turn keeps the model that answered it, and nothing from its sub-agents or after its end", () => {
  const model = (id: string, extra: Record<string, unknown> = {}): FoldEvent =>
    ({ type: "turn_model", id, runId: R1, ...extra }) as FoldEvent;
  const { snapshot } = project(
    [
      start(),
      user("go"),
      model("asked", { effort: "high" }),
      model("answered-20261001", { name: "Answered", effort: "high" }),
      model("helper", { agentId: "child" }),
      { type: "turn_complete", reason: "completed", runId: R1 } as FoldEvent,
      model("late"),
      start(R2),
      user("again", R2),
      { type: "turn_model", id: "external", runId: R2 } as FoldEvent,
    ],
    [3, 5],
  );
  const [first, second] = listTurns(snapshot).map((turn) => sessionTurn.parse(turn));
  expect(first!.model).toEqual({ id: "answered-20261001", name: "Answered", effort: "high" });
  expect(second!.model).toEqual({ id: "external" });
  const { snapshot: old } = project([start(), user("before models were recorded")]);
  expect(listTurns(old)[0]).not.toHaveProperty("model");
});

test("a summary keeps both sides of a steer in their original order", () => {
  const { snapshot } = project([
    user("original"),
    text("first answer"),
    { type: "steer_injected", runId: R1, text: "follow-up", clientMessageId: "steer" },
    text("second answer"),
    done(R1, { text: "second answer" }),
  ]);
  expect(summarizeTurn(snapshot, R1).map((i) => "text" in i && i.text.text)).toEqual([
    "original",
    "first answer",
    "follow-up",
    "second answer",
  ]);
});
