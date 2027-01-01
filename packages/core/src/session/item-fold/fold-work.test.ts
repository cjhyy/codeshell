import { expect, test } from "bun:test";
import { sessionItem, sessionTurn } from "../../protocol/session-v3-items.js";
import type { ToolFileChange } from "../../types.js";
import type { FoldEvent } from "./events.js";
import { historyDetailField } from "./detail.js";
import {
  applyFoldOps,
  claudeCodeToolPresentation,
  codexItemPresentation,
  createFoldSnapshot,
  createFoldState,
  foldEvent,
  listChildren,
  listTurns,
  nativeToolPresentation,
  parseFoldState,
  redactEventForJournal,
  selectItemId,
  serializeFoldState,
  summarizeTurn,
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
  for (const turn of Object.values(snapshot.turns)) sessionTurn.parse(turn);
  for (const entries of Object.values(snapshot.items))
    for (const entry of Object.values(entries)) sessionItem.parse(entry);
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
});
const user = (text: string, runId = R1, extra: Record<string, unknown> = {}): FoldEvent =>
  ({ type: "session_user_message", text, runId, ...extra }) as FoldEvent;
const text = (value: string, runId = R1): FoldEvent => ({ type: "text_delta", text: value, runId });
const call = (id: string, toolName: string, extra: Record<string, unknown> = {}, runId = R1) =>
  ({
    type: "tool_use_start",
    toolCall: { id, toolName, args: { placeholder: id }, ...extra },
    runId,
  }) as FoldEvent;
const result = (id: string, toolName: string, extra: Record<string, unknown> = {}, runId = R1) =>
  ({
    type: "tool_result",
    result: { id, toolName, result: `result of ${id}`, ...extra },
    runId,
  }) as FoldEvent;
const done = (runId = R1, extra: Record<string, unknown> = {}): FoldEvent =>
  ({ type: "turn_complete", reason: "completed", runId, ...extra }) as FoldEvent;
const finished = (agentId: string, extra: Record<string, unknown> = {}): FoldEvent =>
  ({
    type: "background_agent_completed",
    agentId,
    description: "placeholder work",
    status: "completed",
    enqueuedAt: 9000,
    ...extra,
  }) as FoldEvent;

test("tool presentation comes from declarations and fixed name tables only", () => {
  expect(nativeToolPresentation({ name: "Bash", presentation: "commandExecution" })).toBe(
    "commandExecution",
  );
  expect(nativeToolPresentation({ name: "Bash" })).toBe("toolCall");
  expect(nativeToolPresentation({ name: "mcp__server__tool" })).toBe("mcpToolCall");
  expect(nativeToolPresentation({ name: "anything", source: "mcp" })).toBe("mcpToolCall");
  expect(
    ["Bash", "Edit", "MultiEdit", "Read", "Glob", "WebFetch", "TodoWrite", "Task", "Agent"].map(
      claudeCodeToolPresentation,
    ),
  ).toEqual([
    "commandExecution",
    "fileChange",
    "fileChange",
    "fileRead",
    "search",
    "webSearch",
    "todoList",
    "subAgent",
    "subAgent",
  ]);
  expect(claudeCodeToolPresentation("mcp__server__tool")).toBe("mcpToolCall");
  expect(claudeCodeToolPresentation("bash")).toBe("toolCall");
  expect(claudeCodeToolPresentation("constructor")).toBe("toolCall");
  expect(
    [
      "commandExecution",
      "fileChange",
      "webSearch",
      "mcpToolCall",
      "plan",
      "collabAgentToolCall",
    ].map(codexItemPresentation),
  ).toEqual(["commandExecution", "fileChange", "webSearch", "mcpToolCall", "todoList", "subAgent"]);
  expect(codexItemPresentation("imageView")).toBe("toolCall");
});

test("item ids: native ones are derived, external ones are the CLI's own", () => {
  expect(selectItemId({ channel: "native" }, "run-1:agentMessage:2")).toBe("run-1:agentMessage:2");
  expect(selectItemId(undefined, "run-1:agentMessage:2")).toBe("run-1:agentMessage:2");
  for (const channel of ["externalRuntime", "roomAgent", "fileTracker"] as const)
    expect(selectItemId({ channel, itemId: "item_7" }, "run-1:agentMessage:2")).toBe("item_7");
  // An external event that lost its identity still gets a deterministic id.
  expect(selectItemId({ channel: "fileTracker" }, "run-1:agentMessage:2")).toBe(
    "run-1:agentMessage:2",
  );
});

test("an external CLI's items are not duplicated when observation hands over to the agent", () => {
  const from = (channel: "fileTracker" | "roomAgent", events: FoldEvent[]) =>
    events.map((event) => ({
      ...event,
      itemSource: {
        channel,
        ...("itemSource" in event ? { itemId: event.itemSource?.itemId } : {}),
      },
    })) as FoldEvent[];
  const turn = (suffix: string): FoldEvent[] => [
    user("placeholder", "cli-turn-1", { clientMessageId: "uuid-user-1" }),
    {
      type: "text_delta",
      text: "Observed answer",
      runId: "cli-turn-1",
      itemSource: { channel: "native", itemId: "uuid-msg-1" },
    },
    call("toolu_1", "Bash", { presentation: "commandExecution" }, "cli-turn-1"),
    result("toolu_1", "Bash", {}, "cli-turn-1"),
    {
      type: "text_delta",
      text: `Second answer${suffix}`,
      runId: "cli-turn-1",
      itemSource: { channel: "native", itemId: "uuid-msg-2" },
    },
  ];
  const { snapshot } = project([
    ...from("fileTracker", turn("")),
    // Takeover: the agent replays what the file already showed, then continues.
    ...from("roomAgent", turn("")),
    ...from("roomAgent", [
      {
        type: "text_delta",
        text: " continued",
        runId: "cli-turn-1",
        itemSource: { channel: "native", itemId: "uuid-msg-2" },
      },
      done("cli-turn-1"),
    ]),
  ]);
  expect(outline(snapshot)).toEqual([
    [
      "cli-turn-1",
      "completed",
      [
        "userMessage:uuid-user-1:completed",
        "agentMessage:uuid-msg-1:completed",
        "commandExecution:toolu_1:completed",
        "agentMessage:uuid-msg-2:completed",
      ],
    ],
  ]);
  expect(item(snapshot, "cli-turn-1", "uuid-msg-1").text.text).toBe("Observed answer");
  expect(item(snapshot, "cli-turn-1", "uuid-msg-2").text.text).toBe("Second answer continued");
  expect(item(snapshot, "cli-turn-1", "uuid-msg-1").source).toEqual({ channel: "fileTracker" });
  expect(listTurns(snapshot)[0]!.stats).toMatchObject({
    operations: 1,
    byType: { userMessage: 1, agentMessage: 2, commandExecution: 1 },
  });
});

test("a file change result keeps the provider's per-file metadata across a checkpoint", () => {
  const change: ToolFileChange = {
    path: "a.ts",
    movePath: "b.ts",
    status: "modified",
    diff: "-a\n+b",
    diffFormat: "unified",
    added: 1,
    removed: 1,
  };
  const { snapshot } = project(
    [
      start(),
      call("edit", "Edit", { presentation: "fileChange" }),
      result("edit", "Edit", { fileChanges: [change] }),
      done(),
    ],
    [2],
  );
  expect(item(snapshot, R1, "edit").files).toEqual([{ ...change, diff: { text: change.diff } }]);
});

test("a deferred tool-result diff is read by its unique path from the owning result only", () => {
  const change: ToolFileChange = { path: "a.ts", status: "modified", diff: "-a\n+b" };
  const own = result("edit", "Edit", { fileChanges: [change] });
  const { snapshot } = project([
    start(),
    call("edit", "Edit", { presentation: "fileChange" }),
    own,
    done(),
  ]);
  const edit = item(snapshot, R1, "edit");
  expect(historyDetailField(own, edit, "diff", undefined, "a.ts")).toBe(change.diff);
  expect(historyDetailField(own, edit, "diff", undefined, "b.ts")).toBeUndefined();
  expect(historyDetailField(own, edit, "diff")).toBeUndefined();
  // Another call's result or an ambiguous path never answers for this item.
  const other = result("other", "Edit", { fileChanges: [change] });
  expect(historyDetailField(other, edit, "diff", undefined, "a.ts")).toBeUndefined();
  const twice = result("edit", "Edit", { fileChanges: [change, { ...change, diff: "x" }] });
  expect(historyDetailField(twice, edit, "diff", undefined, "a.ts")).toBeUndefined();
});

test("a withheld result never reaches the journal event or the item", () => {
  const secret = "PLAINTEXT-PLACEHOLDER-SECRET";
  const sensitive = result("call-1", "ReadSecret", {
    sensitive: true,
    result: secret,
    contentBlocks: [{ type: "text", text: secret }],
    displayResult: "[withheld]",
  });
  const hidden = result("call-2", "RoomTool", { withheld: true, result: secret, error: secret });
  const journaled = [sensitive, hidden].map(redactEventForJournal);
  expect(JSON.stringify(journaled)).not.toContain(secret);
  expect(journaled.map((event) => (event as any).result)).toEqual([
    {
      id: "call-1",
      toolName: "ReadSecret",
      sensitive: true,
      withheld: true,
      displayResult: "[withheld]",
    },
    { id: "call-2", toolName: "RoomTool", withheld: true },
  ]);
  // An ordinary result passes through untouched, as the same object.
  const plain = result("call-3", "Read");
  expect(redactEventForJournal(plain)).toBe(plain);

  // Even an event that skipped the journal filter cannot leak through the fold.
  for (const events of [journaled, [sensitive, hidden]]) {
    const { snapshot, ops } = project([
      start(),
      call("call-1", "ReadSecret"),
      call("call-2", "RoomTool"),
      ...events,
      done(),
    ]);
    expect(JSON.stringify(ops)).not.toContain(secret);
    expect(item(snapshot, R1, "call-1")).toMatchObject({
      status: "completed",
      withheld: true,
      result: { text: "[withheld]" },
    });
    expect(item(snapshot, R1, "call-2").withheld).toBe(true);
    expect(item(snapshot, R1, "call-2").result).toBeUndefined();
    expect(item(snapshot, R1, "call-2").error).toBeUndefined();
  }
});

test("a synchronous question ends with its tool result", () => {
  const { snapshot } = project([
    start(),
    call("ask-1", "AskUserQuestion", { presentation: "question" }),
    result("ask-1", "AskUserQuestion", { question: { status: "answered", answer: "blue" } }),
    call("ask-2", "AskUserQuestion", { presentation: "question" }),
    result("ask-2", "AskUserQuestion", { question: { status: "timed_out" } }),
    done(),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "question:ask-1:completed",
    "question:ask-2:completed",
  ]);
  expect(item(snapshot, R1, "ask-1")).toMatchObject({
    outcome: "answered",
    answer: { text: "blue" },
  });
  expect(item(snapshot, R1, "ask-2").outcome).toBe("timedOut");
});

test("an asynchronous question waits until its answer or its closing event", () => {
  const ask = (id: string, requestId: string): FoldEvent[] => [
    call(id, "AskUserQuestionAsync", { presentation: "question" }),
    result(id, "AskUserQuestionAsync", { question: { status: "asked", requestId } }),
  ];
  const events: FoldEvent[] = [start(), ...ask("ask-1", "req-1"), ...ask("ask-2", "req-2"), done()];
  const waiting = project(events);
  expect(outline(waiting.snapshot)[0]).toEqual([
    R1,
    "completed",
    ["question:ask-1:waiting", "question:ask-2:waiting"],
  ]);
  expect(item(waiting.snapshot, R1, "ask-1")).toMatchObject({
    requestId: "req-1",
    asynchronous: true,
  });
  expect(summarizeTurn(waiting.snapshot, R1).map((entry) => entry.itemId)).toEqual([
    "ask-1",
    "ask-2",
  ]);

  const { snapshot } = project([
    ...events,
    user("Answer to your earlier question", R2, { clientMessageId: "ask-user-req-1" }),
    done(R2),
    { type: "question_closed", requestId: "req-2", outcome: "session_closed" },
    // A second close for a request that already ended changes nothing.
    { type: "question_closed", requestId: "req-1", outcome: "cancelled" },
  ]);
  expect(outline(snapshot)).toEqual([
    [R1, "completed", ["question:ask-1:completed", "question:ask-2:completed"]],
    [R2, "completed", ["userMessage:ask-user-req-1:completed"]],
  ]);
  expect(item(snapshot, R1, "ask-1")).toMatchObject({
    outcome: "answered",
    answeredBy: "ask-user-req-1",
    updatedOrdinal: 7,
  });
  expect(item(snapshot, R2, "ask-user-req-1").answers).toBe("ask-1");
  expect(item(snapshot, R1, "ask-2")).toMatchObject({
    outcome: "sessionClosed",
    updatedOrdinal: 9,
  });
});

test("an approval is an item from request to decision, and a denial declines its tool", () => {
  const { snapshot } = project([
    start(),
    call("call-1", "Bash", { presentation: "commandExecution" }),
    {
      type: "approval_requested",
      requestId: "appr-1",
      toolName: "Bash",
      action: "run placeholder",
      risk: "high",
      toolCallId: "call-1",
      runId: R1,
    },
    {
      type: "approval_resolved",
      requestId: "appr-1",
      decision: "denied",
      decidedBy: { kind: "user", surface: "mobile" },
      runId: R1,
    },
    result("call-1", "Bash", { isError: true, error: "denied" }),
    call("call-2", "Bash", { presentation: "commandExecution" }),
    {
      type: "approval_requested",
      requestId: "appr-2",
      toolName: "Bash",
      action: "run placeholder",
      toolCallId: "call-2",
      runId: R1,
    },
    done(R1, { reason: "aborted_tools" }),
    // The Host restarted with nobody waiting any more.
    {
      type: "approval_resolved",
      requestId: "appr-2",
      decision: "expired",
      decidedBy: { kind: "host" },
    },
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "commandExecution:call-1:declined",
    "approval:appr-1:completed",
    "commandExecution:call-2:failed",
    "approval:appr-2:completed",
  ]);
  expect(item(snapshot, R1, "appr-1")).toMatchObject({
    decision: "denied",
    risk: "high",
    decidedBy: { kind: "user", surface: "mobile" },
    action: { text: "run placeholder" },
  });
  expect(item(snapshot, R1, "appr-2")).toMatchObject({
    decision: "expired",
    decidedBy: { kind: "host" },
  });
});

test("a pending approval stays waiting across a turn end and shows in the summary", () => {
  const { snapshot } = project([
    start(),
    user("go", R1, { clientMessageId: "client-1" }),
    call("call-1", "Bash", { presentation: "commandExecution" }),
    {
      type: "approval_requested",
      requestId: "appr-1",
      toolName: "Bash",
      action: "run placeholder",
      toolCallId: "call-1",
      runId: R1,
    },
  ]);
  expect(item(snapshot, R1, "appr-1").status).toBe("waiting");
  expect(summarizeTurn(snapshot, R1).map((entry) => entry.itemId)).toEqual(["client-1", "appr-1"]);
});

test("a background command finishes in the turn that launched it", () => {
  const events: FoldEvent[] = [
    start(),
    user("run it", R1, { clientMessageId: "client-1" }),
    call("call-1", "Bash", {
      presentation: "commandExecution",
      args: { command: "sleep placeholder" },
    }),
    {
      type: "background_work_started",
      workId: "shell-1",
      toolCallId: "call-1",
      workKind: "shell",
      description: "placeholder",
      background: true,
      runId: R1,
    },
    result("call-1", "Bash", { result: "started" }),
    done(),
  ];
  const running = project(events);
  expect(outline(running.snapshot)).toEqual([
    [R1, "completed", ["userMessage:client-1:completed", "commandExecution:call-1:inProgress"]],
  ]);
  expect(item(running.snapshot, R1, "call-1")).toMatchObject({
    background: true,
    workId: "shell-1",
  });
  expect(listTurns(running.snapshot)[0]!.stats.backgroundRunning).toBe(1);

  const { snapshot } = project([
    ...events,
    start(R2),
    user("meanwhile", R2, { clientMessageId: "client-2" }),
    finished("shell-1", {
      workKind: "shell",
      command: "sleep placeholder",
      exitCode: 3,
      status: "failed",
      error: "exit 3",
    }),
    done(R2),
  ]);
  expect(outline(snapshot)).toEqual([
    [R1, "completed", ["userMessage:client-1:completed", "commandExecution:call-1:failed"]],
    [R2, "completed", ["userMessage:client-2:completed"]],
  ]);
  expect(item(snapshot, R1, "call-1")).toMatchObject({
    exitCode: 3,
    error: { text: "exit 3" },
    completedAt: 9000,
    updatedOrdinal: 9,
  });
  expect(listTurns(snapshot)[0]).toMatchObject({
    updatedOrdinal: 9,
    stats: { backgroundRunning: 0 },
  });
});

test("a cancelled background task and a video job settle their own tool items", () => {
  const { snapshot } = project([
    start(),
    call("call-1", "GenerateVideo"),
    {
      type: "background_work_started",
      workId: "video-1",
      toolCallId: "call-1",
      workKind: "video",
      description: "placeholder",
      background: true,
      runId: R1,
    },
    result("call-1", "GenerateVideo"),
    call("call-2", "Bash", { presentation: "commandExecution" }),
    {
      type: "background_work_started",
      workId: "shell-2",
      toolCallId: "call-2",
      workKind: "shell",
      description: "placeholder",
      background: true,
      runId: R1,
    },
    result("call-2", "Bash"),
    done(),
    finished("shell-2", {
      workKind: "shell",
      status: "cancelled",
      signal: "SIGTERM",
      error: "cancelled",
    }),
    finished("video-1", { workKind: "video", finalText: "placeholder.mp4" }),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "toolCall:call-1:completed",
    "commandExecution:call-2:failed",
  ]);
  expect(item(snapshot, R1, "call-2")).toMatchObject({ cancelled: true, signal: "SIGTERM" });
  expect(item(snapshot, R1, "call-1")).toMatchObject({
    background: true,
    result: { text: "placeholder.mp4" },
  });
});

test("DriveAgent is one external sub-agent item, foreground or background", () => {
  const drive = (workId: string, toolCallId: string, background: boolean): FoldEvent[] => [
    call(toolCallId, "DriveAgent", { presentation: "subAgent" }),
    {
      type: "background_work_started",
      workId,
      toolCallId,
      workKind: "cc",
      description: "placeholder task",
      background,
      cli: "codex",
      cwd: "/placeholder/workspace",
      originClientMessageId: "client-1",
      runId: R1,
    },
    { type: "background_work_updated", workId, externalSessionId: `ext-${workId}`, runId: R1 },
  ];
  const { snapshot } = project([
    start(),
    user("drive", R1, { clientMessageId: "client-1" }),
    ...drive("work-fg", "call-fg", false),
    finished("work-fg", {
      workKind: "cc",
      finalText: "foreground result",
      ccSessionId: "ext-work-fg",
      runId: R1,
    }),
    result("call-fg", "DriveAgent"),
    ...drive("work-bg", "call-bg", true),
    result("call-bg", "DriveAgent"),
    done(),
    start(R2),
    finished("work-bg", {
      workKind: "cc",
      finalText: "background result",
      changedFiles: ["a.ts", "b.ts"],
      permissionDenials: 2,
      originClientMessageId: "client-1",
    }),
    done(R2),
  ]);
  expect(outline(snapshot)).toEqual([
    [
      R1,
      "completed",
      [
        "userMessage:client-1:completed",
        "subAgent:work-fg:completed",
        "subAgent:work-bg:completed",
        "fileChange:run-1:fileChange:work:work-bg:completed",
      ],
    ],
    [R2, "completed", []],
  ]);
  expect(item(snapshot, R1, "work-fg")).toMatchObject({
    agentKind: "externalCli",
    cli: "codex",
    workId: "work-fg",
    toolCallId: "call-fg",
    externalSessionId: "ext-work-fg",
    result: { text: "foreground result" },
  });
  expect(item(snapshot, R1, "work-fg").background).toBeUndefined();
  expect(item(snapshot, R1, "work-bg")).toMatchObject({
    background: true,
    changedFileCount: 2,
    permissionDenials: 2,
    result: { text: "background result" },
  });
  expect(item(snapshot, R1, "run-1:fileChange:work:work-bg")).toMatchObject({
    scope: "work",
    workId: "work-bg",
    files: [{ path: "a.ts" }, { path: "b.ts" }],
  });
  const stats = listTurns(snapshot)[0]!.stats;
  expect(stats).toMatchObject({
    subAgents: 2,
    operations: 0,
    backgroundRunning: 0,
    workChanges: [{ workId: "work-bg", files: 2, isolated: false }],
  });
});

test("a foreground DriveAgent handed off to the background stays one running item", () => {
  const started = (background: boolean): FoldEvent => ({
    type: "background_work_started",
    workId: "work-1",
    toolCallId: "call-1",
    workKind: "cc",
    description: "placeholder",
    background,
    cli: "codex",
    runId: R1,
  });
  const launched = [
    start(),
    user("drive", R1, { clientMessageId: "client-1" }),
    call("call-1", "DriveAgent", { presentation: "subAgent" }),
    started(false),
    started(true),
    result("call-1", "DriveAgent"),
    done(),
  ];
  const running = project(launched);
  expect(outline(running.snapshot)[0]).toEqual([
    R1,
    "completed",
    ["userMessage:client-1:completed", "subAgent:work-1:inProgress"],
  ]);
  expect(item(running.snapshot, R1, "work-1").background).toBe(true);
  expect(listTurns(running.snapshot)[0]!.stats.backgroundRunning).toBe(1);
  const settled = project([
    ...launched,
    start(R2),
    finished("work-1", {
      workKind: "cc",
      finalText: "late result",
      originClientMessageId: "client-1",
    }),
    done(R2),
  ]);
  expect(item(settled.snapshot, R1, "work-1")).toMatchObject({
    status: "completed",
    result: { text: "late result" },
  });
  expect(listTurns(settled.snapshot)[0]!.stats.backgroundRunning).toBe(0);
});

test("work in an isolated worktree keeps its changes apart and records the outcome", () => {
  const { snapshot } = project([
    start(),
    call("call-1", "DriveAgent", { presentation: "subAgent" }),
    {
      type: "background_work_started",
      workId: "work-1",
      toolCallId: "call-1",
      workKind: "cc",
      description: "placeholder",
      background: true,
      cli: "claude-code",
      isolation: "worktree",
      worktree: { path: "/placeholder/worktrees/w1", branch: "placeholder-branch" },
      runId: R1,
    },
    result("call-1", "DriveAgent"),
    {
      type: "turn_diff",
      turnId: R1,
      cwd: "/placeholder/workspace",
      files: [
        {
          path: "/placeholder/workspace/main.ts",
          status: "modified",
          diff: "@@",
          added: 1,
          removed: 1,
        },
      ],
      trackedPaths: [],
      toolCallIds: [],
      complete: true,
      omissions: [],
      runId: R1,
    },
    done(),
    finished("work-1", {
      workKind: "cc",
      changedFiles: ["x.ts", "y.ts", "z.ts"],
      worktree: { path: "/placeholder/worktrees/w1", branch: "placeholder-branch" },
    }),
    { type: "background_work_updated", workId: "work-1", worktree: { disposition: "discarded" } },
  ]);
  expect(item(snapshot, R1, "work-1")).toMatchObject({
    isolation: "worktree",
    worktree: {
      path: "/placeholder/worktrees/w1",
      branch: "placeholder-branch",
      disposition: "discarded",
    },
    changedFileCount: 3,
  });
  expect(item(snapshot, R1, "run-1:fileChange:work:work-1").worktree).toEqual({
    path: "/placeholder/worktrees/w1",
    branch: "placeholder-branch",
    disposition: "discarded",
  });
  expect(listTurns(snapshot)[0]!.stats).toMatchObject({
    changedFiles: { count: 1, added: 1, removed: 1 },
    workChanges: [
      {
        workId: "work-1",
        files: 3,
        isolated: true,
        worktree: {
          path: "/placeholder/worktrees/w1",
          branch: "placeholder-branch",
          disposition: "discarded",
        },
      },
    ],
  });
});

test("a completion with no start event still lands once, on the latest turn", () => {
  const { snapshot } = project([
    start(),
    user("go", R1, { clientMessageId: "client-1" }),
    done(),
    finished("cc-9", { workKind: "cc", finalText: "placeholder", ccSessionId: "ext-9" }),
    finished("sh-9", { workKind: "shell", command: "placeholder", exitCode: 0 }),
    finished("sh-9", { workKind: "shell", command: "placeholder", exitCode: 0 }),
  ]);
  expect(outline(snapshot)[0]![2]).toEqual([
    "userMessage:client-1:completed",
    "subAgent:cc-9:completed",
    "commandExecution:sh-9:completed",
  ]);
  expect(item(snapshot, R1, "cc-9")).toMatchObject({
    agentKind: "externalCli",
    externalSessionId: "ext-9",
  });
  expect(item(snapshot, R1, "sh-9")).toMatchObject({
    background: true,
    command: { text: "placeholder" },
    exitCode: 0,
  });
});

const scenario: FoldEvent[] = [
  start(),
  user("first", R1, { clientMessageId: "client-1" }),
  { type: "stream_request_start", turnNumber: 1, messageId: "m1", runId: R1 },
  { type: "thinking_delta", text: "hm", runId: R1 },
  text("part one"),
  call("call-a", "Grep", { presentation: "search" }),
  call("call-b", "Bash", { presentation: "commandExecution" }),
  {
    type: "background_work_started",
    workId: "shell-1",
    toolCallId: "call-b",
    workKind: "shell",
    description: "placeholder",
    background: true,
    runId: R1,
  },
  result("call-b", "Bash"),
  result("call-a", "Grep"),
  { type: "stream_request_start", turnNumber: 2, messageId: "m2", runId: R1 },
  text("broken"),
  { type: "tombstone", messageId: "m2", runId: R1 },
  { type: "stream_request_start", turnNumber: 2, messageId: "m3", runId: R1 },
  call("spawn", "Agent", { presentation: "subAgent" }),
  { type: "agent_start", agentId: "agent-a", description: "task", toolCallId: "spawn", runId: R1 },
  { type: "text_delta", text: "child", runId: R1, agentId: "agent-a" },
  { type: "agent_backgrounded", agentId: "agent-a", description: "task", runId: R1 },
  result("spawn", "Agent"),
  call("ask", "AskUserQuestionAsync", { presentation: "question" }),
  result("ask", "AskUserQuestionAsync", { question: { status: "asked", requestId: "req-1" } }),
  text("part two"),
  done(R1, { text: "part two" }),
  start(R2),
  user("answer", R2, { clientMessageId: "ask-user-req-1" }),
  { type: "text_delta", text: " more", runId: R2, agentId: "agent-a" },
  finished("shell-1", { workKind: "shell", exitCode: 0 }),
  text("second reply", R2),
  finished("agent-a", { finalText: "agent done" }),
  done(R2, { text: "second reply" }),
];

test("cutting anywhere and resuming from JSON changes nothing", () => {
  const whole = project(scenario);
  // The expected result is stated outright, so equal-but-wrong folds cannot pass.
  expect(outline(whole.snapshot)).toEqual([
    [
      R1,
      "completed",
      [
        "userMessage:client-1:completed",
        "reasoning:run-1:reasoning:0:completed",
        "agentMessage:run-1:agentMessage:0:completed",
        "search:call-a:completed",
        "commandExecution:call-b:completed",
        "subAgent:agent-a:completed",
        "question:ask:completed",
        "agentMessage:run-1:agentMessage:2:completed",
      ],
    ],
    [
      R2,
      "completed",
      ["userMessage:ask-user-req-1:completed", "agentMessage:run-2:agentMessage:0:completed"],
    ],
  ]);
  expect(
    listChildren(whole.snapshot, R1, "agent-a").map((child) => (child as any).text.text),
  ).toEqual(["child more"]);
  const expected = JSON.stringify([listTurns(whole.snapshot), whole.snapshot.removed, whole.ops]);
  for (let cut = 0; cut < scenario.length; cut++) {
    const resumed = project(scenario, [cut]);
    expect(
      JSON.stringify([listTurns(resumed.snapshot), resumed.snapshot.removed, resumed.ops]),
    ).toBe(expected);
    expect(serializeFoldState(resumed.state)).toBe(serializeFoldState(whole.state));
  }
  const everyEvent = project(
    scenario,
    scenario.map((_, index) => index),
  );
  expect(
    JSON.stringify([listTurns(everyEvent.snapshot), everyEvent.snapshot.removed, everyEvent.ops]),
  ).toBe(expected);
});

test("every folded turn and item satisfies the strict v3 schema", () => {
  const { snapshot } = project(scenario);
  const turns = listTurns(snapshot);
  expect(turns).toHaveLength(2);
  for (const turn of turns) {
    const { items, ...row } = turn;
    expect(sessionTurn.safeParse(row).error?.issues ?? []).toEqual([]);
    for (const entry of [...items, ...Object.values(snapshot.items[turn.turnId] ?? {})])
      expect(sessionItem.safeParse(entry).error?.issues ?? []).toEqual([]);
  }
});

test("a steered summary retains the conversation and limits each message independently", () => {
  const long = "y".repeat(5000);
  const { snapshot } = project([
    start(),
    user(long, R1, { clientMessageId: "client-1" }),
    { type: "steer_injected", text: "steer", id: "steer-1", runId: R1 },
    text("intermediate"),
    call("call-1", "Read", { presentation: "fileRead" }),
    result("call-1", "Read"),
    text(long),
    done(R1, { text: long }),
  ]);
  const summary = summarizeTurn(snapshot, R1) as Record<string, any>[];
  expect(summary.map((entry) => entry.itemId)).toEqual([
    "client-1",
    "steer-1",
    "run-1:agentMessage:0",
    "run-1:agentMessage:1",
  ]);
  expect(summary[1]!.text).toEqual({ text: "steer" });
  expect(summary[2]!.text).toEqual({ text: "intermediate" });
  expect(summary[0]!.text).toEqual({
    text: long.slice(0, 1024),
    truncated: true,
    totalLength: 5000,
  });
  expect(summary[3]!.text).toEqual({
    text: long.slice(0, 2048),
    truncated: true,
    totalLength: 5000,
  });
  // The index copy is untouched.
  expect(item(snapshot, R1, "client-1").text).toEqual({ text: long });
});

test("fold state stays small however long the session and holds no message text", () => {
  const state = createFoldState("session-1");
  let ordinal = 0;
  let largest = 0;
  for (let turn = 0; turn < 400; turn++) {
    const runId = `run-${turn}`;
    const events: FoldEvent[] = [
      start(runId),
      user(`UNIQUE-USER-TEXT-${turn}`, runId, { clientMessageId: `client-${turn}` }),
      text(`UNIQUE-AGENT-TEXT-${turn} ${"z".repeat(2000)}`, runId),
      call(`call-${turn}`, "Bash", { presentation: "commandExecution" }, runId),
      result(`call-${turn}`, "Bash", {}, runId),
      { type: "agent_start", agentId: `agent-${turn}`, description: "task", runId },
      { type: "agent_end", agentId: `agent-${turn}`, description: "task", text: "ok", runId },
      done(runId),
    ];
    for (const event of events) foldEvent(state, { event, ordinal: ++ordinal });
    largest = Math.max(largest, serializeFoldState(state).length);
  }
  const serialized = serializeFoldState(state);
  expect(serialized).not.toContain("UNIQUE-AGENT-TEXT");
  expect(serialized).not.toContain("UNIQUE-USER-TEXT");
  expect(serialized).not.toContain('run-0"');
  expect(largest).toBeLessThan(96 * 1024);
  expect(serialized.length).toBe(largest);
  expect(Object.keys(parseFoldState(serialized)).sort()).toEqual(Object.keys(state).sort());
});

test("a fold state from another version or session is refused", () => {
  const serialized = serializeFoldState(createFoldState("session-1"));
  expect(() => parseFoldState(serialized.replace('"version":1', '"version":99'))).toThrow();
  expect(() => parseFoldState("{}")).toThrow();
  expect(() => parseFoldState(serialized, "session-2")).toThrow();
  expect(parseFoldState(serialized, "session-1").sessionId).toBe("session-1");
});

test("whole messages read from a CLI transcript keep the CLI's ids across a replay", () => {
  const message = (uuid: string, body: string): FoldEvent => ({
    type: "assistant_message",
    messageId: uuid,
    message: { role: "assistant", content: [{ type: "text", text: body }] },
    runId: "cli-turn-1",
    itemSource: { channel: "fileTracker" },
  });
  const observed = [message("uuid-a", "first message"), message("uuid-b", "second message")];
  const { snapshot, ops } = project([
    ...observed,
    ...observed.map((event) => ({ ...event, itemSource: { channel: "roomAgent" as const } })),
    {
      type: "turn_complete",
      reason: "completed",
      text: "second message",
      runId: "cli-turn-1",
      itemSource: { channel: "roomAgent" },
    },
  ]);
  expect(outline(snapshot)).toEqual([
    ["cli-turn-1", "completed", ["agentMessage:uuid-a:completed", "agentMessage:uuid-b:completed"]],
  ]);
  expect(ops.filter((op) => op.op === "upsertItem")).toHaveLength(2);
  expect(item(snapshot, "cli-turn-1", "uuid-b")).toMatchObject({
    final: true,
    text: { text: "second message" },
  });
});

test("a background command launched inside a sub-agent stays under that agent", () => {
  const { snapshot } = project([
    start(),
    { type: "agent_start", agentId: "agent-a", description: "task", runId: R1 },
    {
      type: "tool_use_start",
      toolCall: { id: "call-1", toolName: "Bash", args: {}, presentation: "commandExecution" },
      agentId: "agent-a",
      runId: R1,
    },
    {
      type: "background_work_started",
      workId: "shell-1",
      toolCallId: "call-1",
      workKind: "shell",
      description: "placeholder",
      background: true,
      runId: R1,
    },
    {
      type: "tool_result",
      result: { id: "call-1", toolName: "Bash", result: "started" },
      agentId: "agent-a",
      runId: R1,
    },
    { type: "agent_end", agentId: "agent-a", description: "task", text: "ok", runId: R1 },
    done(),
    finished("shell-1", { workKind: "shell", exitCode: 0 }),
  ]);
  expect(outline(snapshot)).toEqual([[R1, "completed", ["subAgent:agent-a:completed"]]]);
  expect(listChildren(snapshot, R1, "agent-a")).toMatchObject([
    {
      itemId: "agent-a:call-1",
      type: "commandExecution",
      status: "completed",
      background: true,
      workId: "shell-1",
      exitCode: 0,
    },
  ]);
  expect(listTurns(snapshot)[0]!.stats.backgroundRunning).toBe(0);
});

test("work whose launching call is unknown shows once, when it completes", () => {
  const { snapshot } = project([
    start(),
    {
      type: "background_work_started",
      workId: "shell-1",
      toolCallId: "call-unknown",
      workKind: "shell",
      description: "placeholder",
      background: true,
      runId: R1,
    },
    done(),
    finished("shell-1", { workKind: "shell", command: "placeholder", exitCode: 0 }),
  ]);
  expect(outline(snapshot)).toEqual([[R1, "completed", ["commandExecution:shell-1:completed"]]]);
  expect(listTurns(snapshot)[0]!.stats.backgroundRunning).toBe(0);
});

const launch = (
  workKind: "shell" | "cc" | "video" | "agent" = "shell",
  background = true,
): FoldEvent => ({
  type: "background_work_started",
  workId: "w",
  toolCallId: "t",
  workKind,
  description: "task",
  background,
  runId: R1,
});
const shell = call("t", "Bash", { presentation: "commandExecution" });
const launched = result("t", "Bash", { result: "started", timestamp: 1 });
const failure = finished("w", {
  workKind: "shell",
  status: "failed",
  exitCode: 7,
  error: "failed",
});
const resume = (events: FoldEvent[]) =>
  project(
    events,
    events.map((_, i) => i),
  );

for (const [label, events] of [
  ["tool before registration", [launched, launch(), failure]],
  ["receipt before tool", [launch(), failure, launched]],
  ["tool then receipt", [launch(), launched, failure]],
  ["late duplicate launch", [launch(), launched, failure, launched]],
  ["receipt before registration", [failure, launch(), launched]],
] as const) {
  test("command ownership and exit status survive " + label, () => {
    const { snapshot } = resume([start(), shell, ...events, done()]);
    expect(outline(snapshot)).toEqual([[R1, "completed", ["commandExecution:t:failed"]]]);
    expect(item(snapshot, R1, "t")).toMatchObject({
      workId: "w",
      background: true,
      exitCode: 7,
      completedAt: 9000,
      error: { text: "failed" },
    });
    expect(snapshot.turns[R1]!.stats).toMatchObject({ operations: 1, backgroundRunning: 0 });
    expect(sessionItem.safeParse(item(snapshot, R1, "t")).success).toBe(true);
  });
}

test("a late registration reopens the command until the actual receipt", () => {
  const { snapshot } = resume([start(), shell, { ...launched, timestamp: 3 }, launch(), done()]);
  expect(item(snapshot, R1, "t")).toMatchObject({ status: "inProgress", workId: "w" });
  expect(item(snapshot, R1, "t").completedAt).toBeUndefined();
  expect(snapshot.turns[R1]!.stats.backgroundRunning).toBe(1);
});

test("video and foreground/background CLI jobs absorb their launcher and keep cancellation", () => {
  for (const [kind, background] of [
    ["video", true],
    ["cc", true],
    ["cc", false],
  ] as const) {
    for (const presentation of kind === "cc" ? ["toolCall", "subAgent"] : ["toolCall"]) {
      const begun = launch(kind, background);
      const cancelled = finished("w", { workKind: kind, status: "cancelled", error: "cancel" });
      for (const order of [
        [launched, begun, cancelled],
        [begun, cancelled, launched],
        [begun, launched, cancelled],
      ]) {
        const { snapshot } = resume([
          start(),
          call("t", "Tool", { presentation }),
          ...order,
          done(),
        ]);
        const [turn] = listTurns(snapshot);
        expect(turn!.items).toHaveLength(1);
        expect(turn!.items[0]).toMatchObject({
          type: kind === "cc" ? "subAgent" : "toolCall",
          status: "failed",
          workId: "w",
          cancelled: true,
        });
        expect(turn!.stats.backgroundRunning).toBe(0);
        expect(sessionTurn.safeParse(turn).error?.issues ?? []).toEqual([]);
      }
    }
  }
});

const child: FoldEvent = { type: "agent_start", agentId: "a", runId: R1, description: "task" };
const endChild: FoldEvent = {
  type: "agent_end",
  agentId: "a",
  runId: R1,
  description: "task",
  text: "ok",
};
const backgroundChild: FoldEvent = {
  type: "agent_backgrounded",
  agentId: "a",
  runId: R1,
  description: "task",
};
test("native agent registration and an implicit-kind receipt use one identity", () => {
  const job = { ...launch("agent"), agentId: "a" } as FoldEvent;
  for (const order of [
    [job, child],
    [child, job],
  ]) {
    const { snapshot } = resume([
      start(),
      call("t", "Agent", { presentation: "subAgent" }),
      ...order,
      launched,
      done(),
      finished("w", { finalText: "answer" }),
      endChild,
    ]);
    expect(outline(snapshot)).toEqual([[R1, "completed", ["subAgent:a:completed"]]]);
    expect(item(snapshot, R1, "a")).toMatchObject({ workId: "w", result: { text: "answer" } });
    expect(snapshot.turns[R1]!.stats.backgroundRunning).toBe(0);
  }
});

test("pending work and its originating stats survive 70 closed turns and are released afterwards", () => {
  const gap = Array.from({ length: 70 }, (_, i) => [start("gap" + i), done("gap" + i)]).flat();
  const events: FoldEvent[] = [
    start(),
    shell,
    launch(),
    launched,
    child,
    backgroundChild,
    { type: "approval_requested", requestId: "p", toolName: "tool", action: "check", runId: R1 },
    call("q", "Ask", { presentation: "question" }),
    result("q", "Ask", { question: { status: "asked", requestId: "req" } }),
    done(),
    ...gap,
  ];
  const pending = resume(events);
  expect(pending.state.turns[R1]?.stats.backgroundRunning).toBe(2);
  const { snapshot, state } = resume([
    ...events,
    failure,
    finished("a", { finalText: "done" }),
    { type: "approval_resolved", requestId: "p", decision: "expired", decidedBy: { kind: "host" } },
    user("reply", R2, { clientMessageId: "ask-user-req" }),
    done(R2),
  ]);
  expect(snapshot.turns[R1]!.stats.backgroundRunning).toBe(0);
  expect(item(snapshot, R1, "t").exitCode).toBe(7);
  expect(item(snapshot, R1, "p").decision).toBe("expired");
  expect(item(snapshot, R1, "q").answeredBy).toBe("ask-user-req");
  expect(Object.keys(state.turns).length).toBeLessThanOrEqual(65);
  expect(state.turns[R1]).toBeUndefined();
});

test("cache limits do not discard live requests, agents or work", () => {
  const state = createFoldState("s");
  const snapshot = createFoldSnapshot();
  let ordinal = 0;
  const send = (event: FoldEvent) =>
    applyFoldOps(snapshot, foldEvent(state, { event, ordinal: ++ordinal }));
  send(start());
  for (let i = 0; i < 260; i++) {
    send({
      type: "approval_requested",
      requestId: "p" + i,
      toolName: "tool",
      action: "check",
      runId: R1,
    });
    send({ type: "agent_start", agentId: "a" + i, description: "task", runId: R1 });
    send({ ...launch("cc"), workId: "w" + i, toolCallId: "t" + i } as FoldEvent);
  }
  for (let i = 0; i < 260; i++) {
    send({
      type: "approval_resolved",
      requestId: "p" + i,
      decision: "expired",
      decidedBy: { kind: "host" },
    });
    send({ type: "agent_end", agentId: "a" + i, description: "task", text: "ok", runId: R1 });
    send(finished("w" + i, { workKind: "cc" }));
  }
  expect(item(snapshot, R1, "p0").status).toBe("completed");
  expect(item(snapshot, R1, "a0").status).toBe("completed");
  expect(snapshot.turns[R1]!.stats).toMatchObject({ subAgents: 520, backgroundRunning: 0 });
  expect(state.agentOrder.length).toBeLessThanOrEqual(256);
  expect(state.workOrder.length).toBeLessThanOrEqual(128);
});

test("work files join the origin once in either order with turn_diff, without invented line counts", () => {
  const diff: FoldEvent = {
    type: "turn_diff",
    turnId: R1,
    runId: R1,
    cwd: "workspace",
    trackedPaths: [],
    toolCallIds: [],
    complete: true,
    omissions: [],
    files: [{ path: "a", diff: "content", status: "added", added: 2, removed: 1 }],
  };
  const change = finished("w", { workKind: "cc", changedFiles: ["b", "a", "b"] });
  const before = [
    start(),
    user("question", R1, { clientMessageId: "owner" }),
    launch("cc"),
    done(),
    start(R2),
  ];
  const only = resume([...before, change]).snapshot;
  expect(only.turns[R1]!.stats.changedFiles).toEqual({ count: 2, names: ["b", "a"] });
  for (const order of [
    [diff, change],
    [change, diff],
  ]) {
    const { snapshot } = resume([...before, ...order, diff, change, done(R2)]);
    expect(snapshot.turns[R1]!.stats.changedFiles).toEqual({
      count: 2,
      names: ["a", "b"],
      added: 2,
      removed: 1,
    });
    expect(snapshot.turns[R2]!.stats.changedFiles).toBeUndefined();
    expect(item(snapshot, R1, "w").changedFileCount).toBe(2);
  }
});

test("ending a child or interrupting its parent seals text and fails only unfinished foreground tools", () => {
  const interrupted = done(R1, { reason: "aborted_tools" });
  const inside = [
    start(),
    child,
    { ...shell, agentId: "a" } as FoldEvent,
    launch(),
    { ...launched, agentId: "a" } as FoldEvent,
    { ...call("fg", "Tool"), agentId: "a" } as FoldEvent,
    { ...text("partial"), agentId: "a" } as FoldEvent,
  ];
  for (const end of [[endChild, done()], [interrupted]]) {
    const { snapshot } = resume([...inside, ...end]);
    expect(item(snapshot, R1, "a:fg")).toMatchObject({ status: "failed", unfinished: true });
    expect(item(snapshot, R1, "a:agentMessage:0").status).toBe("completed");
    expect(item(snapshot, R1, "a:t").status).toBe("inProgress");
    const settled = resume([...inside, ...end, failure]).snapshot;
    expect(item(settled, R1, "a:t")).toMatchObject({ status: "failed", exitCode: 7 });
    expect(settled.turns[R1]!.stats.backgroundRunning).toBe(0);
  }
});

test("CLI reasoning and multiple content blocks survive takeover and old replays", () => {
  const block = (
    channel: "roomAgent" | "fileTracker",
    blockIndex: number,
    body: string,
    thinking = false,
  ): FoldEvent => ({
    type: thinking ? "thinking_delta" : "text_delta",
    text: body,
    runId: R1,
    itemSource: { channel, itemId: "uuid", blockIndex },
  });
  const observed = [
    block("fileTracker", 0, "thought", true),
    block("fileTracker", 1, "a"),
    block("fileTracker", 2, "bc"),
  ];
  const { snapshot } = resume([
    start(),
    ...observed,
    block("roomAgent", 0, "thought", true),
    block("roomAgent", 1, "a"),
    block("roomAgent", 2, "b"),
    block("roomAgent", 2, "cd"),
    done(),
  ]);
  const [turn] = listTurns(snapshot);
  expect(turn!.items.map((i) => [i.type, "text" in i && i.text.text])).toEqual([
    ["reasoning", "thought"],
    ["agentMessage", "a"],
    ["agentMessage", "bcd"],
  ]);
  expect(turn!.stats.byType).toEqual({ reasoning: 1, agentMessage: 2 });
});

test("replayed whole messages and tool starts cannot seal current reasoning or update a different CLI item", () => {
  const source = { channel: "fileTracker", itemId: "old" } as const;
  const msg: FoldEvent = {
    type: "assistant_message",
    message: { role: "assistant", content: "old" },
    runId: R1,
    itemSource: source,
  };
  const tool = {
    ...call("id", "Tool"),
    itemSource: { channel: "fileTracker" as const, itemId: "cli-call" },
  };
  const replay = { ...tool, itemSource: { channel: "roomAgent" as const, itemId: "cli-call" } };
  const think: FoldEvent = {
    type: "thinking_delta",
    text: "x",
    runId: R1,
    itemSource: { channel: "roomAgent", itemId: "new" },
  };
  const { snapshot } = resume([
    start(),
    msg,
    tool,
    think,
    { ...msg, itemSource: { channel: "roomAgent", itemId: "old" } },
    replay,
    think,
    done(),
  ]);
  expect(item(snapshot, R1, "new").text.text).toBe("xx");
  expect(snapshot.turns[R1]!.stats.byType.reasoning).toBe(1);
});

test("approved display forms survive redaction, private copies and hidden tools do not", () => {
  const secret = "private-placeholder";
  for (const flag of [{ sensitive: true }, { withheld: true }]) {
    const raw = result("t", "Tool", {
      ...flag,
      result: secret,
      error: secret,
      contentBlocks: [{ type: "text", text: secret }],
      question: { status: "answered", answer: secret },
      transcriptResult: "public",
      privateResult: secret,
    });
    const safe = redactEventForJournal(raw);
    expect(JSON.stringify(safe)).not.toContain(secret);
    expect(redactEventForJournal(safe)).toEqual(safe);
    for (const event of [raw, safe]) {
      const { ops, snapshot } = project([start(), call("t", "Tool"), event]);
      expect(JSON.stringify(ops)).not.toContain(secret);
      expect(item(snapshot, R1, "t")).toMatchObject({ withheld: true, result: { text: "public" } });
    }
    const mirrored = result("m", "Tool", {
      ...flag,
      result: secret,
      transcriptResult: secret,
      displayResult: "allowed",
    });
    expect(JSON.stringify(redactEventForJournal(mirrored))).not.toContain(secret);
  }
});

test("ui-hidden tools emit no args, results or summary into the projection", () => {
  const secret = "private-placeholder";
  const events: FoldEvent[] = [
    call("t", "Tool", { uiVisibility: "hidden", args: { value: secret } }),
    { type: "tool_use_args_delta", runId: R1, toolCallId: "t", args: { value: secret } },
    result("t", "Tool", { result: secret }),
    { type: "tool_summary", summary: secret, toolCallIds: ["t"], runId: R1 },
    result("orphan", "Tool", { uiVisibility: "hidden", result: secret }),
  ];
  const { ops, snapshot } = resume([start(), ...events, done()]);
  expect(JSON.stringify(ops)).not.toContain(secret);
  expect(listTurns(snapshot)[0]!.items).toHaveLength(0);
});

test("registration without tool metadata still absorbs a late launcher", () => {
  for (const order of [
    [launch(), shell, launched],
    [launch(), launched],
    [shell, launch(), launched],
  ]) {
    const { snapshot } = resume([start(), ...order, done(), failure]);
    const [turn] = listTurns(snapshot);
    expect(turn!.items).toHaveLength(1);
    expect(turn!.items[0]).toMatchObject({
      type: "commandExecution",
      status: "failed",
      exitCode: 7,
    });
    expect(sessionTurn.safeParse(turn).error?.issues ?? []).toEqual([]);
    expect(turn!.stats.operations).toBe(1);
  }
});

test("a failed launch result for a real CLI task cannot leave a separate failed tool", () => {
  const events = [
    start(),
    call("t", "Tool", { presentation: "subAgent" }),
    result("t", "Tool", { isError: true, error: "launch" }),
    launch("cc"),
    finished("w", { workKind: "cc", status: "cancelled" }),
    done(),
  ];
  expect(outline(resume(events).snapshot)).toEqual([[R1, "completed", ["subAgent:w:failed"]]]);
});

test("unfinished foreground DriveAgent ends with its interrupted parent", () => {
  const { snapshot, state } = resume([
    start(),
    call("t", "Tool", { presentation: "subAgent" }),
    launch("cc", false),
    done(R1, { reason: "aborted_tools" }),
  ]);
  expect(item(snapshot, R1, "w").status).toBe("failed");
  expect(state.works.w!.done).toBe(true);
});

test("hidden tool work cannot reappear through completion or file changes", () => {
  const secret = "private-placeholder";
  const { snapshot, ops } = resume([
    start(),
    call("t", "Tool", { uiVisibility: "hidden" }),
    launch("cc"),
    launched,
    finished("w", { workKind: "cc", finalText: secret, changedFiles: [secret] }),
    done(),
  ]);
  expect(JSON.stringify(ops)).not.toContain(secret);
  expect(listTurns(snapshot)[0]!.items).toHaveLength(0);
});

test("an interrupted parent cannot close the foreground child of a background agent", () => {
  const events: FoldEvent[] = [
    start(),
    child,
    backgroundChild,
    { type: "agent_start", agentId: "nested", description: "task", parentAgentId: "a", runId: R1 },
    { ...text("draft"), agentId: "nested" } as FoldEvent,
    done(R1, { reason: "aborted_tools" }),
  ];
  expect(item(resume(events).snapshot, R1, "nested").status).toBe("inProgress");
  const { snapshot } = resume([...events, finished("a")]);
  expect(item(snapshot, R1, "nested").status).toBe("failed");
  expect(item(snapshot, R1, "nested:agentMessage:0").status).toBe("completed");
});

test("old operations cannot replace a newer receipt or resurrect its launcher", () => {
  const { snapshot, ops } = resume([start(), shell, launched, launch(), failure, done()]);
  const expected = JSON.stringify(snapshot);
  applyFoldOps(
    snapshot,
    ops.filter((op) => op.op === "patchItem" && op.updatedOrdinal < 5),
  );
  expect(JSON.stringify(snapshot)).toBe(expected);
});

test("native agent_start absorbs its launcher by tool id even without a tool presentation", () => {
  const { snapshot } = resume([
    start(),
    call("t", "Tool"),
    { ...child, toolCallId: "t" } as FoldEvent,
    launched,
    endChild,
    done(),
  ]);
  expect(outline(snapshot)).toEqual([[R1, "completed", ["subAgent:a:completed"]]]);
  expect(snapshot.turns[R1]!.stats).toMatchObject({ operations: 0, subAgents: 1 });
});

test("a late worktree in the completion keeps its own paths out of the workspace", () => {
  const { snapshot } = resume([
    start(),
    launch("cc"),
    done(),
    finished("w", {
      workKind: "cc",
      changedFiles: ["a"],
      worktree: { branch: "isolated", disposition: "discarded" },
    }),
  ]);
  expect(snapshot.turns[R1]!.stats.changedFiles).toBeUndefined();
  expect(snapshot.turns[R1]!.stats.workChanges).toMatchObject([
    { workId: "w", isolated: true, files: 1 },
  ]);
});

test("a scoped background launch cannot hijack the parent's same-named tool", () => {
  const { snapshot } = resume([
    start(),
    shell,
    child,
    { ...shell, agentId: "a" } as FoldEvent,
    { ...launch(), agentId: "a" } as FoldEvent,
    { ...launched, agentId: "a" } as FoldEvent,
    launched,
    endChild,
    done(),
    failure,
  ]);
  expect(item(snapshot, R1, "t").status).toBe("completed");
  expect(item(snapshot, R1, "t").workId).toBeUndefined();
  expect(item(snapshot, R1, "a:t")).toMatchObject({ status: "failed", exitCode: 7, workId: "w" });
});

test("a real foreground work receipt supersedes the provisional failure at a parent stop", () => {
  const { snapshot } = resume([
    start(),
    call("t", "Tool", { presentation: "subAgent" }),
    launch("cc", false),
    done(R1, { reason: "aborted_tools" }),
    finished("w", { workKind: "cc", status: "cancelled", error: "stopped" }),
    launched,
  ]);
  expect(item(snapshot, R1, "w")).toMatchObject({
    status: "failed",
    cancelled: true,
    error: { text: "stopped" },
  });
  expect(listTurns(snapshot)[0]!.items).toHaveLength(1);
});
