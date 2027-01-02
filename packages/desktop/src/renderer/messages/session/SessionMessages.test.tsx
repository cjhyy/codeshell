import { test, expect, afterEach } from "bun:test";
import { act } from "react";
import type { TeamRunView, WorkOrderReason } from "@cjhyy/code-shell-core/session-v2";
import { teamReasonDetail } from "@cjhyy/code-shell-session-client";
import type { TeamChat } from "../../digital-humans/teamChat";
import {
  project,
  user,
  delta,
  tool,
  result,
  done,
  type Frame,
} from "../../../../scripts/session-items-fixture";
import { mount, props, content, all, unmountAll } from "./SessionMessages.fixture";
afterEach(unmountAll);

test("a secondary watch can show only the requested project and member, without claiming selection", async () => {
  const frames = [user("member request"), done("member response")];
  const visible = await mount(frames, {}, {}, { sessionId: "s", projectId: "p" }, "watch");
  expect(visible.text()).toContain("member response");
  expect(visible.client.selectedSessionId).toBeUndefined();
  for (const target of [
    { sessionId: "different", projectId: "p" },
    { sessionId: "s", projectId: "different" },
  ]) {
    const wrong = await mount(frames, {}, {}, target, "watch");
    expect(wrong.text()).not.toContain("member");
    expect(wrong.find("role", "alert")).toHaveLength(1);
  }
});

const group = {
  name: "Review",
  leadSessionId: "s",
  roster: [
    { profileName: "lead", sessionId: "s", label: "Editor" },
    { profileName: "review", sessionId: "peer", label: "Reviewer" },
  ],
};
type Order = TeamRunView["orders"][number];
const order = (id: string, fields: Partial<Order> = {}): Order => ({
  ...{ messageId: "m-" + id, turnId: "run", toolCallId: id, member: "review" },
  ...{ round: 1, status: "started", createdAt: 1 },
  ...fields,
});
const reported = { status: "completed", finishedAt: 2, reportedAt: 3 } as const;
/** The conversation around this transcript, with the Host's record of its team. */
const chat = (orders: Order[] | null | undefined) =>
  ({
    active: { sessionId: "s", lead: true },
    lead: { sessionId: "s", row: {} },
    team: group,
    members: [],
    run: orders && {
      ...{ version: 1, round: 1, phase: "working", members: [] },
      orders,
    },
  }) as unknown as TeamChat;
const team = (frames: Frame[], orders: Order[] | null | undefined) =>
  mount(frames, {}, { team: group }, undefined, "selected", chat(orders));
const send = (id: string, toolName = "SendMessageToSession"): Frame => {
  const args = { target_session_id: "peer", message: "Check " + id };
  return {
    type: "tool_use_start",
    toolCall: {
      ...{ id, toolName },
      args: toolName === "CallTool" ? { name: "SendMessageToSession", args } : args,
    },
  };
};
const reply = (id: string, fields: object = {}) =>
  work("m-" + id, { workKind: "agent", description: "not read by anyone", ...fields });

test("team chat keeps dispatches and replies visible outside folded tool logs, as its record pairs them", async () => {
  const frames = [
    user("Find the evidence"),
    tool("other"),
    result("other", "unrelated output"),
    send("one", "CallTool"),
    result("one", "sent"),
    done("I will wait"),
    reply("one", { finalText: "Evidence from the report" }),
  ];
  const f = await team(frames, [order("one", reported)]);
  expect(f.find("data-team-exchange", "responded")).toHaveLength(1);
  expect(f.find("data-team-exchange", "reply")).toHaveLength(1);
  expect(f.find("data-team-jump", "task")).toHaveLength(1);
  expect(f.find("data-team-jump", "report")).toHaveLength(1);
  expect(f.find("data-team-anchor", "m-one-report")).toHaveLength(1);
  for (const text of ["Check one", "Evidence from the report", "Editor", "Reviewer"])
    expect(f.text()).toContain(text);
  for (const text of ["CodeShell", "unrelated output", "not read by anyone"])
    expect(f.text()).not.toContain(text);
  // The report says it. What the tool answered stays in the record.
  expect(f.find("data-team-outcome")).toHaveLength(0);
  expect(f.find("data-background-tasks")).toHaveLength(0);
  const mixed = await team(
    [...frames, work("extra", { description: "Check pricing" })],
    [order("one", reported)],
  );
  expect(mixed.find("data-background-tasks")).toHaveLength(1);
  expect(mixed.text()).toContain("Check pricing");
});

test("a member that answered inside the call shows the tool result unchanged", async () => {
  const text = "Message m-one completed in Reviewer.\n\nPassed both checks.";
  const f = await team(
    [user("review"), send("one"), result("one", text), send("two"), result("two", "x"), done("ok")],
    [order("two", { status: "failed", reason: "start_failed" }), order("one", reported)],
  );
  expect(content(f.find("data-team-outcome")[0])).toContain(text);
  expect(f.find("data-team-exchange", "responded")).toHaveLength(1);
  expect(f.find("data-team-exchange", "failed")).toHaveLength(1);
  expect(f.find("data-team-exchange", "reply")).toHaveLength(0);
});

test("group receipts distinguish queued work, long replies, cancellation and unrelated results", async () => {
  const f = await team(
    [
      user("review"),
      send("one"),
      result("one", "sent"),
      send("two"),
      result("two", "sent"),
      send("three"),
      result("three", "sent"),
      done("Waiting"),
      reply("one", { finalText: "1\n2\n3\n4\n5\n6\nFull report" }),
      reply("three", {
        ...{ status: "cancelled", finalText: "Partial output", error: "Raw stop reason" },
      }),
      reply("stranger", { finalText: "Somebody else" }),
    ],
    [
      order("three", { status: "cancelled", reason: "stopped", reportedAt: 3 }),
      order("two", { status: "queued" }),
      order("one", reported),
    ],
  );
  expect(f.find("data-team-exchange", "queued")).toHaveLength(1);
  expect(f.find("data-team-exchange", "reply")).toHaveLength(1);
  expect(f.find("data-team-exchange", "cancelled")).toHaveLength(2);
  expect(f.find("data-team-interrupted")).toHaveLength(1);
  expect(f.find("data-background-tasks")).toHaveLength(1);
  expect(f.text()).toContain("Partial output");
  expect(f.text()).not.toContain("Raw stop reason");
  expect(f.text()).not.toContain("Full report");
  await f.click("data-team-expand");
  expect(f.text()).toContain("Full report");
  await f.click("data-team-expand");
  expect(f.text()).not.toContain("Full report");
});

test("every status and every reason of an order is drawn with its own words", async () => {
  const frames = [user("review"), send("one"), result("one", "sent"), done("ok")];
  const f = await team(frames, []);
  const words = new Set<string>();
  // Typed in full, so a new status has to be drawn here too.
  const statuses: Record<Order["status"], string> = {
    accepted: "sent",
    queued: "queued",
    started: "running",
    completed: "finished",
    failed: "failed",
    cancelled: "cancelled",
    refused: "denied",
  };
  for (const [status, shown] of Object.entries(statuses) as [Order["status"], string][]) {
    await f.regroup(chat([order("one", { status })]));
    const [card] = f.find("data-team-exchange");
    expect(props(card)["data-team-exchange"]).toBe(shown);
    words.add(content(card));
  }
  expect(words.size).toBe(Object.keys(statuses).length);
  for (const reason of Object.keys(teamReasonDetail) as WorkOrderReason[]) {
    await f.regroup(chat([order("one", { status: "refused", reason })]));
    const detail = content(f.find("data-team-detail")[0]);
    expect(detail).toMatch(/[\u4e00-\u9fff].*。$/);
  }
});

test("a dispatch the record does not name is a plain card, and a team without a record an ordinary log", async () => {
  const frames = [
    user("review"),
    send("one"),
    result("one", "Message sent."),
    done("ok"),
    reply("one", { finalText: "An old report" }),
  ];
  const f = await team(frames, []);
  expect(f.find("data-team-exchange", "plain")).toHaveLength(1);
  expect(f.text()).toContain("Check one");
  // Not read yet looks the same, so nothing moves when the record arrives.
  await f.regroup(chat(undefined));
  expect(f.find("data-team-exchange", "plain")).toHaveLength(1);
  await f.regroup(chat(null));
  expect(f.find("data-team-exchange")).toHaveLength(0);
  expect(f.find("data-background-tasks")).toHaveLength(1);
  expect(f.text()).toContain("ok");
  await f.click("data-process");
  await f.click("data-disclosure", "toolCall");
  expect(f.text()).toContain("Check one");
});

test("each text and steer keeps its place while the steps between them fold by themselves", async () => {
  const f = await mount([
    user("检查模块"),
    delta("检查中"),
    tool("read", "fileRead"),
    result("read", "内容"),
    { type: "steer_injected", text: "也检查导出" },
    tool("two"),
    result("two", "ok"),
    done("**修复完成**", { durationMs: 61000 }),
  ]);
  expect(f.text()).toContain("1m 1s");
  expect(f.text().split("也检查导出")).toHaveLength(2);
  expect(f.text()).toMatch(/检查中.*读取 1 次.*也检查导出.*调用工具 1 次.*修复完成/s);
  expect(all(f.el).some((x) => x.nodeName === "STRONG" && content(x) === "修复完成")).toBe(true);
  await f.click("data-process");
  expect(f.find("data-item-type", "fileRead")).toHaveLength(1);
  // Opening the first group leaves the second one folded, and every text where it was.
  expect(f.find("data-process").map((n) => props(n)["aria-expanded"])).toEqual([true, false]);
  expect(f.find("data-item-id", "two")).toHaveLength(0);
  expect(f.text()).toMatch(/检查中.*也检查导出.*修复完成/s);
  expect(f.text().split("也检查导出")).toHaveLength(2);
});

test("an actionable approval comes only from the current waiter and becomes history in background", async () => {
  const frames: Frame[] = [
    user("run"),
    {
      type: "approval_requested",
      requestId: "gate",
      toolName: "sample",
      action: "检查命令",
      risk: "high",
    },
  ];
  const seen: string[] = [];
  const f = await mount(
    frames,
    {},
    {
      onApproval: ({ request }) => {
        seen.push(request.requestId);
      },
    },
  );
  const item = f.client.current!.state.items.find((i) => i.type === "approval")!;
  const pending = {
    approvals: [{ requestId: "gate", itemId: item.itemId, turnId: item.turnId }],
    questions: [],
  };
  const status = () =>
    f.send("session-v2/session/status", {
      status: { sessionId: "s", runState: "waiting", pending },
    });
  expect(f.find("data-approval")).toHaveLength(0);
  await act(async () => status());
  const old = props(f.find("data-approval")[0]).onClick;
  await act(async () => f.receiver.foreground(false));
  expect(f.find("data-approval")).toHaveLength(0);
  await act(async () => old());
  expect(seen).toEqual([]);
  await act(async () => f.receiver.foreground(true));
  await act(async () => status());
  await f.click("data-approval");
  expect(seen).toEqual(["gate"]);
});

const agent = (agentId = "worker"): Frame => ({
  type: "agent_start",
  agentId,
  name: "核查",
  description: "检查依赖",
});
const child = (event: Frame, agentId = "worker"): Frame => ({ ...event, agentId });
const thinking = (text: string): Frame => ({ type: "thinking_delta", text });
const request = (messageId: string): Frame => ({
  type: "stream_request_start",
  turnNumber: 1,
  messageId,
});
const undo = (messageId: string): Frame => ({ type: "tombstone", messageId });
const steer: Frame = { type: "steer_injected", text: "追问", clientMessageId: "follow" };
const changes = (paths: string[]): Frame => ({
  type: "turn_diff",
  turnId: "run",
  cwd: "workspace",
  complete: true,
  omissions: [],
  files: paths.map((path) => ({
    path,
    status: "modified",
    added: 1,
    removed: 1,
    diff:
      "diff --git a/" +
      path +
      " b/" +
      path +
      "\n--- a/" +
      path +
      "\n+++ b/" +
      path +
      "\n@@ -1 +1 @@\n-old\n+new " +
      path,
  })),
});

test("all 17 public item kinds render from one projected journal, with no tool name dispatch", async () => {
  const types = [
    "commandExecution",
    "fileRead",
    "fileChange",
    "search",
    "webSearch",
    "mcpToolCall",
    "toolCall",
  ];
  const f = await mount([
    user("检查"),
    delta("整理"),
    thinking("分析中"),
    ...types.flatMap((kind, i) => [
      tool(String(i), kind, { command: "sample command" }),
      result(String(i), "工作结果 " + i),
    ]),
    agent(),
    { type: "task_update", tasks: [{ id: "task", subject: "子任务", status: "pending" }] },
    tool("q", "question", {
      question: "继续吗？",
      options: [{ label: "继续", description: "进入下一步" }],
    }),
    { type: "approval_requested", toolName: "sample", action: "检查授权", requestId: "approval" },
    { type: "goal_set", objective: "逐项核实" },
    { type: "context_compact", strategy: "summary", before: 6, after: 2 },
    { type: "error", error: "公开错误" },
  ]);
  await f.steps();
  expect(new Set(f.find("data-item-type").map((x) => props(x)["data-item-type"]))).toEqual(
    new Set([
      ...types,
      "userMessage",
      "agentMessage",
      "reasoning",
      "subAgent",
      "todoList",
      "question",
      "approval",
      "goal",
      "contextCompaction",
      "notice",
    ]),
  );
  for (const text of [
    "检查",
    "整理",
    "sample command",
    "检查依赖",
    "子任务",
    "继续吗？",
    "进入下一步",
    "检查授权",
    "逐项核实",
    "上下文已压缩",
    "公开错误",
  ])
    expect(f.text()).toContain(text);
  for (const kind of types) await f.click("data-disclosure", kind);
  for (const [i] of types.entries()) expect(f.text()).toContain("工作结果 " + i);
  expect(f.find("data-approval")).toHaveLength(0);
  expect(f.find("data-question")).toHaveLength(0);
});

test("deleting earlier messages does not read as an ordinary compaction", async () => {
  for (const strategy of ["snip", "window", "emergency"]) {
    const f = await mount([
      user("继续"),
      { type: "context_compact", strategy, before: 6, after: 2 },
    ]);
    expect(f.text()).toContain("已从上下文删掉较早的内容");
    expect(f.text()).not.toContain("上下文已压缩");
  }
});

test("image metadata uses its own user address and verbatim text even for reminder syntax", async () => {
  const prefix = "a".repeat(16);
  const file = {
    attachmentId: "att_" + prefix + "_" + "b".repeat(36),
    leaf: prefix + "-private",
    sha256: "a".repeat(64),
    name: "sample.png",
    size: 20,
    mime: "image/png",
    width: 4,
    height: 5,
  };
  let selected: unknown;
  const body = "<system-reminder>literal</system-reminder>";
  const f = await mount(
    [{ ...user("model-only"), historyAttachments: { text: body, files: [file] } }],
    {},
    {
      onAttachment: (target) => {
        selected = target;
      },
    },
  );
  expect(f.text()).toContain(body);
  expect(f.text()).toContain("sample.png");
  expect(f.text()).toContain("4 × 5");
  expect(f.text()).not.toContain("model-only");
  expect(f.text()).not.toContain(file.leaf);
  const node = all(f.el).find((e) => e.nodeName === "BUTTON" && content(e).includes("sample.png"));
  await act(async () => props(node).onClick());
  expect(selected).toMatchObject({
    hostId: "host",
    projectId: "p",
    sessionId: "s",
    item: { itemId: "request", turnId: "run" },
    attachment: { attachmentId: file.attachmentId },
  });
  expect(JSON.stringify(selected)).not.toContain(file.sha256);
});

test("hidden and withheld tools never reveal opaque bodies, image blocks or range actions", async () => {
  const f = await mount([
    user("visible"),
    {
      type: "tool_use_start",
      toolCall: { id: "hidden", toolName: "opaque", uiVisibility: "hidden", args: {} },
    },
    result("hidden", "private", { uiVisibility: "hidden" }),
    tool("redacted"),
    result("redacted", "private", { sensitive: true, error: "private", displayResult: "private" }),
    tool("kept"),
    result("kept", "public", { contentBlocks: [{ type: "image", data: "private" }] }),
  ]);
  await f.steps();
  expect(f.find("data-item-id", "hidden")).toHaveLength(0);
  await f.click("data-disclosure", "toolCall");
  await f.click("data-disclosure", "toolCall", 1);
  expect(f.text()).not.toContain("private");
  expect(f.text()).toContain("内容已隐藏");
  expect(f.text()).toContain("public");
  expect(all(f.el).filter((e) => e.nodeName === "IMG")).toHaveLength(0);
  expect(f.find("data-range")).toHaveLength(0);
});

test("interleaved tools preserve frame order, distinct summaries, grouping and no empty placeholder", async () => {
  const f = await mount([
    user("input"),
    request("start"),
    tool("first"),
    tool("first"),
    thinking("note"),
    tool("second"),
    result("second", "right"),
    result("first", "left"),
    { type: "tool_summary", toolCallIds: ["first"], summary: "earlier detail" },
    { type: "tool_summary", toolCallIds: ["unknown"], summary: "wrong detail" },
    delta("interim"),
    tool("third"),
    delta("latest"),
  ]);
  // Groups are folded, a running one names its current step.
  expect(f.find("data-item-id", "first")).toHaveLength(0);
  expect(f.find("data-process-summary").map(content)).toEqual([
    "调用工具 2 次",
    "进行中 · 调用工具 1 次",
  ]);
  expect(f.find("data-process-current").map(content)).toEqual(["sample"]);
  await f.steps();
  expect(f.find("data-item-id", "first")).toHaveLength(1);
  expect(f.find("data-item-type", "agentMessage")).toHaveLength(2);
  expect(content(f.find("data-item-id", "first")[0])).toContain("earlier detail");
  expect(content(f.find("data-item-id", "second")[0])).not.toContain("earlier detail");
  expect(f.text()).not.toContain("wrong detail");
  expect(f.find("data-item-type").map((e) => props(e)["data-item-type"])).toEqual([
    "userMessage",
    "toolCall",
    "reasoning",
    "toolCall",
    "agentMessage",
    "toolCall",
    "agentMessage",
  ]);
  await f.click("data-process");
  expect(f.text()).not.toContain("earlier detail");
  expect(f.text()).toContain("interim");
  expect(f.text()).toContain("latest");
});

test.each(["aborted_streaming", "aborted_tools", "model_error", "completed"])(
  "one terminal row for %s with no stale live tool",
  async (reason) => {
    const f = await mount([
      user("input"),
      delta("partial"),
      tool("lost"),
      done("", { reason, durationMs: 5000 }),
    ]);
    const normal = reason === "completed";
    await f.steps();
    expect(f.text()).toContain("partial");
    expect(f.find("data-terminal")).toHaveLength(normal ? 0 : 1);
    if (!normal) expect(f.text()).toContain(reason === "model_error" ? "失败" : "已停止");
    expect(f.text()).toContain("5s");
    expect(props(f.find("data-item-id", "lost")[0])["data-state"]).not.toBe("inProgress");
  },
);

test.each([
  [0, ""],
  [999, ""],
  [1000, "1s"],
  [59000, "59s"],
  [60000, "1m"],
  [61000, "1m 1s"],
  [3600000, "1h"],
  [90061000, "1d 1h 1m 1s"],
] as const)("whole-turn duration %d ms wins over wider timestamps", async (ms, label) => {
  const f = await mount([
    { ...user("time"), timestamp: 1000 },
    { ...tool("sample"), timestamp: 4000 },
    { ...result("sample", "ok"), timestamp: 5000 },
    done("done", { durationMs: ms, completedAt: 90000000 }),
  ]);
  expect(f.text().includes("本轮用时")).toBe(!!label);
  expect(f.text()).toContain(label);
});
test.each([
  [1000, 3000, 4000, 81000, "1m 20s"],
  [0, 1000, 23000, 0, "22s"],
  [6000, 1000, 23000, 7000, "22s"],
  [0, 0, 100000, 0, ""],
] as const)("source clocks use the widest valid span %d %d %d %d", async (a, b, c, d, label) => {
  const f = await mount([
    { ...user("input"), timestamp: a },
    { ...tool("sample"), timestamp: b },
    { ...result("sample", "ok"), timestamp: c },
    done("finished", { startedAt: a, completedAt: d }),
  ]);
  expect(f.text().includes("本轮用时")).toBe(!!label);
  expect(f.text()).toContain(label);
});

test("no steps for conversation, same ids in different turns survive and literal text is never parsed", async () => {
  const f = await mount([
    user("first"),
    delta("reply"),
    done("reply"),
    ...[user("second"), delta("second reply"), done("second reply")].map((i) => ({
      ...i,
      runId: "second",
    })),
  ]);
  expect(f.find("data-turn-id")).toHaveLength(2);
  expect(f.find("data-item-id", "request")).toHaveLength(2);
  expect(f.text()).toContain("first");
  expect(f.text()).toContain("second reply");
  expect(f.find("data-process")).toHaveLength(0);
});

test("retry tombstones remove partial prose, thinking and unexecuted calls, never settled siblings", async () => {
  const f = await mount([
    user("start"),
    request("a"),
    thinking("old thinking"),
    delta("old text"),
    tool("kept"),
    result("kept", "ok"),
    tool("revoked"),
    undo("a"),
    undo("revoked"),
    request("b"),
    thinking("new thinking"),
    delta("replacement"),
    undo("a"),
    undo("unknown"),
    done("authoritative"),
  ]);
  await f.click("data-process");
  expect(f.find("data-item-id", "kept")).toHaveLength(1);
  expect(f.find("data-item-id", "revoked")).toHaveLength(0);
  expect(f.find("data-item-type", "reasoning")).toHaveLength(1);
  const heading = all(f.el).find((x) => props(x).className === "cs-thinking-heading");
  await act(async () => props(heading).onClick());
  expect(f.text()).toContain("new thinking");
  for (const s of ["old thinking", "old text", "replacement"]) expect(f.text()).not.toContain(s);
  expect(f.text().split("authoritative")).toHaveLength(2);
});

test("goal rounds, question detail and transfer stay between the right messages", async () => {
  const f = await mount([
    {
      type: "context_transfer",
      summary: "交接内容",
      sourceSessionId: "previous",
      sourceEventCount: 3,
    },
    user("input"),
    {
      type: "goal_progress",
      goalId: "objective",
      status: "not_met",
      round: 1,
      gaps: "未检查",
      waitingForUser: "需要决定",
      waitingForUserDetail: {
        level: "consent",
        questions: [{ id: "x", question: "继续吗", options: [{ label: "继续" }] }],
      },
    },
    { type: "goal_progress", status: "approaching_limit", round: 2, turnsRemaining: 3 },
    { type: "goal_progress", status: "met", round: 3 },
    delta("done"),
    done("done"),
  ]);
  expect(f.text().indexOf("交接内容")).toBeLessThan(f.text().indexOf("input"));
  expect(f.text()).toContain("交接内容");
  expect(f.find("data-item-type", "goal")).toHaveLength(3);
  for (const s of ["未检查", "需要决定", "继续吗", "目标已达成"]) expect(f.text()).toContain(s);
});

test("a per-file snapshot preserves two separate patches and passes the actual item to review", async () => {
  let opened: unknown;
  const f = await mount(
    [user("input"), changes(["old"]), changes(["a.ts", "b.ts"]), done("complete")],
    {},
    {
      onReview: (target) => {
        opened = target;
      },
    },
  );
  expect(f.find("data-item-type", "fileChange")).toHaveLength(1);
  expect(f.find("data-file", "old")).toHaveLength(0);
  expect(f.find("data-file")).toHaveLength(2);
  await f.click("data-disclosure", "diff", 1);
  expect(f.text()).toContain("+new b.ts");
  expect(f.text()).not.toContain("+new a.ts");
  const button = all(f.find("data-file", "b.ts")[0]).find(
    (e) => e.nodeName === "BUTTON" && content(e) === "查看改动",
  );
  await act(async () => props(button).onClick());
  expect(opened).toMatchObject({
    sessionId: "s",
    path: "b.ts",
    item: { turnId: "run", scope: "turn" },
  });
});

test.each(["summary", "notLoaded"] as const)(
  "a downgraded %s turn is read whole on one press, to its last page",
  async (mode) => {
    const frames = [user("input"), delta("middle"), tool("t"), result("t", "ok"), done("final")];
    const { open } = project(frames),
      turn = open.turns[0]!,
      items = turn.items!;
    const f = await mount(frames, {
      "session-v2/sessions/open": () => ({
        ...open,
        turns: [
          {
            ...turn,
            itemsView: mode,
            items: mode === "summary" ? [items[0], items.at(-1)] : undefined,
          },
        ],
      }),
      "session-v2/items/list": (p) =>
        p.cursor ? { data: [] } : { data: items, nextCursor: "again" },
    });
    expect(f.find("data-item-id", "request")).toHaveLength(mode === "summary" ? 1 : 0);
    expect(f.find("data-process")).toHaveLength(0);
    await f.click("data-load-items");
    expect(f.text()).toContain("middle");
    expect(f.find("data-load-items")).toHaveLength(0);
    await f.steps();
    expect(f.find("data-item-id", "t")).toHaveLength(1);
    expect(
      f.calls.filter((c) => c.method === "session-v2/items/list").map((c) => c.params.cursor),
    ).toEqual([undefined, "again"]);
  },
);

test("native child cursors survive collapse, with separate sibling and parent tools of the same id", async () => {
  const frames = [
    user("main"),
    tool("t"),
    agent(),
    child(delta("first child")),
    child(tool("t")),
    child(tool("t")),
    child(result("t", "child result")),
    child({ type: "tool_summary", summary: "child summary", toolCallIds: ["t"] }),
    agent("sibling"),
    child(delta("second child"), "sibling"),
    result("t", "parent result"),
    delta("parent reply"),
  ];
  const { children } = project(frames);
  const f = await mount(frames, {
    "session-v2/items/list": (p) => {
      const rows = children(p.turnId, p.parentItemId);
      return p.parentItemId === "sibling"
        ? { data: rows }
        : p.cursor
          ? { data: rows.slice(1) }
          : { data: rows.slice(0, 1), nextCursor: "more" };
    },
  });
  const pages = () =>
    f.calls.filter((c) => c.method === "session-v2/items/list").map((c) => c.params.cursor);
  expect(pages()).toEqual([]);
  await f.steps();
  await f.click("data-disclosure", "subAgent");
  expect(f.text()).toContain("first child");
  expect(f.text()).not.toContain("second child");
  await f.click("data-disclosure", "subAgent");
  await f.click("data-disclosure", "subAgent");
  await f.click("data-load-items", "worker");
  expect(pages()).toEqual([undefined, "more"]);
  await f.click("data-disclosure", "subAgent", 1);
  expect(f.find("data-item-id", "worker:t")).toHaveLength(1);
  expect(f.find("data-item-id", "t")).toHaveLength(1);
  expect(f.text()).toContain("parent reply");
  expect(content(f.find("data-item-id", "sibling")[0])).toContain("second child");
  expect(content(f.find("data-item-id", "worker")[0])).not.toContain("second child");
  await f.click("data-disclosure", "toolCall", 1);
  expect(content(f.find("data-item-id", "worker:t")[0])).toContain("child result");
  expect(content(f.find("data-item-id", "worker:t")[0])).toContain("child summary");
  expect(content(f.find("data-item-id", "t")[0])).not.toContain("child summary");
});

test("per-path deferred diff follows readRange.next in bytes, with independent rewind and terminal state", async () => {
  const frames = [user("abc"), changes(["a", "b"])];
  const { open } = project(frames);
  const files = open.turns[0]!.items!.find((i) => i.type === "fileChange")!;
  files.files = files.files!.map(({ path }) => ({ path, diffDeferred: true }));
  const f = await mount(frames, {
    "session-v2/sessions/open": () => open,
    "session-v2/items/read": ({ range: { offset, path, field } }) => ({
      data: [],
      missing: [],
      range: {
        status: "ok",
        field,
        offset,
        text: offset ? path : "文🌿",
        totalLength: 8,
        end: !!offset,
      },
    }),
  });
  await f.click("data-disclosure", "diff", 1);
  expect(f.calls.some((c) => c.method === "session-v2/items/read")).toBe(false);
  await f.click("data-range", "diff");
  expect(f.text()).toContain("文🌿");
  await f.click("data-range", "diff");
  expect(f.find("data-range")).toHaveLength(0);
  const prev = all(f.el).find((n) => n.nodeName === "BUTTON" && content(n) === "上一段");
  await act(async () => props(prev).onClick());
  expect(f.text()).toContain("文🌿");
  await f.click("data-disclosure", "diff");
  await f.click("data-range", "diff");
  expect(
    f.calls
      .filter((c) => c.method === "session-v2/items/read")
      .map((c) => [c.params.range.path, c.params.range.offset]),
  ).toEqual([
    ["b", 0],
    ["b", 7],
    ["b", 0],
    ["a", 0],
  ]);
});

const long = [user("input"), tool("tool"), result("tool", "x".repeat(70000))];
test.each([
  ["withheld", "内容已隐藏"],
  ["missing", "内容已不可用"],
  ["archived", "原文已归档"],
] as const)("range %s never offers another read", async (status, label) => {
  const f = await mount(long, {
    "session-v2/items/read": () => ({ data: [], missing: [], range: { status } }),
  });
  await f.steps();
  await f.click("data-disclosure", "toolCall");
  await f.click("data-range", "result");
  expect(f.text()).toContain(label);
  expect(f.find("data-range")).toHaveLength(0);
  if (status === "withheld") expect(f.text()).not.toContain("xxx");
});

function delayed() {
  let resolve!: (v: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
test.each(["switch", "revoke"] as const)(
  "pending range cannot leak after %s or duplicate on double click",
  async (mode) => {
    const wait = delayed();
    const f = await mount(long, { "session-v2/items/read": () => wait.promise });
    await f.steps();
    await f.click("data-disclosure", "toolCall");
    const load = props(f.find("data-range")[0]).onClick;
    await act(async () => {
      load();
      load();
    });
    expect(f.calls.filter((c) => c.method === "session-v2/items/read")).toHaveLength(1);
    await act(async () => {
      if (mode === "revoke")
        f.send("session-v2/session/unsubscribed", { sessionId: "s", reason: "revoked" });
      else await f.client.open("new");
    });
    await act(async () => {
      wait.resolve({
        data: [],
        missing: [],
        range: {
          status: "ok",
          offset: 0,
          text: "stale",
          field: "result",
          totalLength: 5,
          end: true,
        },
      });
      load();
    });
    expect(f.text()).not.toContain("stale");
    expect(f.calls.filter((c) => c.method === "session-v2/items/read")).toHaveLength(1);
    if (mode === "revoke") expect(f.text()).toBe("");
  },
);

test("turn process and first expanded tool keep their nodes when a second streams in, including equal-length corrections", async () => {
  const frames = [
    user("ask"),
    delta("prelude"),
    tool("a", "fileRead", { path: "first" }),
    result("a", "abc"),
  ];
  const f = await mount(frames);
  await f.steps();
  await f.click("data-disclosure", "fileRead");
  const old = f.find("data-item-id", "a")[0],
    header = f.find("data-process")[0];
  const other = project([
    ...frames,
    tool("b", "commandExecution", { command: "pwd" }),
  ]).open.turns[0]!.items!.at(-1)!;
  await act(async () => f.send("session-v2/item/started", { item: other }));
  // Open, the line leaves the current command to the row below it.
  expect(content(f.find("data-process")[0])).toBe("进行中 · 执行 1 条命令 · 读取 1 次");
  expect(f.find("data-process")[0] === header).toBe(true);
  expect(f.find("data-item-id", "a")[0] === old).toBe(true);
  const item = f.client.current!.state.items.find((i) => i.itemId === "a")!;
  for (const change of [
    { args: { value: { path: "other" } } },
    { error: { text: "problem" }, status: "failed" },
    { result: { text: "def" }, status: "completed" },
  ]) {
    await act(async () =>
      f.send("session-v2/item/updated", {
        item: { ...item, ...change, updatedOrdinal: 10 + f.calls.length },
      }),
    );
    expect(f.text()).toContain(change.args ? "other" : change.error ? "problem" : "def");
    expect(f.find("data-item-id", "a")[0] === old).toBe(true);
  }
  await act(async () =>
    f.send("session-v2/item/removed", { turnId: "run", itemIds: ["b"], removedOrdinal: 30 }),
  );
  expect(f.find("data-item-id", "b")).toHaveLength(0);
  expect(f.find("data-item-id", "a")[0] === old).toBe(true);
});

test("accepted input uses the input id rather than operation id and yields to a single injected echo", async () => {
  const wait = delayed(),
    key = {
      sessionId: "s",
      hostId: "host",
      projectId: "p",
      inputId: "follow",
      operationId: "operation",
    };
  const f = await mount([user("ask")], { "session-v2/sessions/submitInput": () => wait.promise });
  let request!: Promise<unknown>;
  await act(async () => {
    request = f.client.submitInput({ ...key, channel: "native", input: { text: "追问" } });
  });
  expect(f.find("data-optimistic", "sending")).toHaveLength(1);
  expect(f.text().split("追问")).toHaveLength(2);
  const item = project([user("ask"), steer]).open.turns[0]!.items!.at(-1);
  await act(async () => f.send("session-v2/item/completed", { item }));
  await act(async () => {
    wait.resolve({ receipt: { ...key, status: "accepted", turnId: "run" } });
    await request;
  });
  expect(f.find("data-optimistic")).toHaveLength(0);
  expect(f.text().split("追问")).toHaveLength(2);
  expect(f.find("data-item-type", "userMessage")).toHaveLength(2);
});

test("loading, unpublished, empty, failed retry and revoked have distinct views", async () => {
  const wait = delayed();
  const f = await mount([]);
  expect(f.find("data-phase", "unpublished")).toHaveLength(1);
  f.handlers["session-v2/sessions/open"] = () => wait.promise;
  let opening!: Promise<unknown>;
  await act(async () => {
    opening = f.client.open("next");
  });
  expect(f.find("data-phase", "loading")).toHaveLength(1);
  await act(async () => {
    wait.resolve({ ...project([], "next").open, watermark: 1 });
    await opening;
  });
  expect(f.find("data-phase", "empty")).toHaveLength(1);
  const recover = f.handlers["session-v2/sessions/changes"];
  f.handlers["session-v2/sessions/changes"] = () => {
    throw Error("untrusted detail");
  };
  await act(async () => {
    await expect(f.client.current!.refresh()).rejects.toThrow();
  });
  expect(f.find("data-phase", "failed")).toHaveLength(1);
  expect(f.text()).not.toContain("untrusted detail");
  f.handlers["session-v2/sessions/changes"] = recover;
  const retry = all(f.el).find((n) => n.nodeName === "BUTTON" && content(n) === "重试");
  await act(async () => props(retry).onClick());
  expect(f.find("data-phase", "empty")).toHaveLength(1);
  await act(async () =>
    f.send("session-v2/session/unsubscribed", { sessionId: "next", reason: "revoked" }),
  );
  expect(f.text()).toBe("");
});

test("every non-ready view fills the feed height; a switch shows loading, never the previous failure", async () => {
  const wait = delayed();
  const f = await mount([], {}, undefined, { sessionId: "next", projectId: "p" });
  const phase = (name: string) => f.find("data-phase", name);
  const fills = (node: any) =>
    ["flex-1", "h-full", "min-h-0"].every((c) => props(node).className.split(" ").includes(c));
  // The client still holds the previous Session: loading, not "无法加载消息".
  expect(phase("loading")).toHaveLength(1);
  expect(fills(phase("loading")[0])).toBe(true);
  expect(f.text()).not.toContain("无法加载消息");
  expect(props(phase("loading")[0]).role).toBe("status");
  // The spinner is drawn only after a short delay.
  expect(all(phase("loading")[0]).some((n) => n.nodeName?.toLowerCase() === "svg")).toBe(false);
  await act(() => new Promise((r) => setTimeout(r, 250)));
  expect(all(phase("loading")[0]).some((n) => n.nodeName?.toLowerCase() === "svg")).toBe(true);
  f.handlers["session-v2/sessions/open"] = () => wait.promise;
  let opening!: Promise<unknown>;
  await act(async () => {
    opening = f.client.open("next").catch(() => {});
  });
  expect(phase("loading")).toHaveLength(1);
  expect(fills(phase("loading")[0])).toBe(true);
  expect(f.text()).not.toContain("无法加载消息");
  // Registered without published output: no internal wording.
  await act(async () => {
    wait.resolve(project([], "next").open);
    await opening;
  });
  expect(phase("unpublished")).toHaveLength(1);
  expect(f.text()).not.toContain("已登记");
  expect(f.text()).not.toContain("尚无已发布");
  expect(fills(f.find("data-session-feed")[0].parentNode)).toBe(true);
});

test("a failed open of the selected Session fills the feed with an inline retry", async () => {
  const f = await mount([], {}, undefined, { sessionId: "next", projectId: "p" });
  f.handlers["session-v2/sessions/open"] = () => {
    throw Error("untrusted detail");
  };
  await act(async () => {
    await f.client.open("next").catch(() => {});
  });
  const failed = f.find("data-phase", "failed");
  expect(failed).toHaveLength(1);
  expect(props(failed[0]).className.split(" ")).toContain("flex-1");
  expect(props(failed[0]).role).toBe("alert");
  expect(f.text()).toContain("无法加载消息");
  expect(f.text()).toContain("重试");
  expect(f.text()).not.toContain("untrusted detail");
});

test("nested question remains reachable without expanding history and a stale waiter cannot answer its replacement", async () => {
  const frames = [user("ask"), agent(), child(tool("q", "question", { question: "哪一项？" }))];
  const { open, children } = project(frames);
  const question = children("run", "worker")[0]!;
  const pending = (requestId: string) => ({
    questions: [{ itemId: question.itemId, turnId: "run", requestId }],
    approvals: [],
  });
  const seen: string[] = [];
  const f = await mount(
    frames,
    {
      "session-v2/sessions/open": () => ({
        ...open,
        pending: pending("original"),
        turns: [{ ...open.turns[0], itemsView: "summary", items: [question] }],
      }),
    },
    { onQuestion: ({ request }) => seen.push(request.requestId) },
  );
  expect(f.find("data-question")).toHaveLength(1);
  const old = props(f.find("data-question")[0]).onClick;
  await act(async () =>
    f.send("session-v2/session/status", {
      status: { sessionId: "s", runState: "waiting", pending: pending("next") },
    }),
  );
  await act(async () => old());
  expect(seen).toEqual([]);
  await f.click("data-question");
  expect(seen).toEqual(["next"]);
  await act(async () =>
    f.send("session-v2/item/completed", {
      item: {
        ...question,
        status: "completed",
        updatedOrdinal: 10,
        outcome: "answered",
        answer: { text: "第二项" },
      },
    }),
  );
  expect(f.find("data-question")).toHaveLength(0);
  expect(f.text()).toContain("第二项");
});

test("canonical prose, request boundaries, tool-first reasoning and replay clocks stay in sequence", async () => {
  const reply = (text: string): Frame => ({
    type: "assistant_message",
    message: { role: "assistant", content: text },
  });
  const f = await mount([
    user("input"),
    request("one"),
    thinking("plan"),
    request("two"),
    thinking("act"),
    delta("temporary"),
    reply("canonical"),
    tool("read"),
    thinking("check"),
    delta("after"),
    { ...reply("after"), timestamp: 100000 },
    result("read", "done"),
  ]);
  await f.steps();
  expect(f.text()).not.toContain("temporary");
  expect(f.text().split("canonical")).toHaveLength(2);
  expect(f.find("data-item-type", "reasoning").map((e) => props(e)["data-state"])).toEqual([
    "completed",
    "completed",
    "completed",
  ]);
  expect(f.find("data-message-state", "done")).toHaveLength(2);
  expect(f.find("data-turn-status", "inProgress")).toHaveLength(1);
  expect(f.find("data-item-type").map((n) => props(n)["data-item-type"])).toEqual([
    "userMessage",
    "reasoning",
    "reasoning",
    "agentMessage",
    "toolCall",
    "reasoning",
    "agentMessage",
  ]);
});

test("external background activity follows the live status without adding a chat item", async () => {
  const f = await mount([user("check"), delta("work")]);
  const status = async (tasks: { id: string; kind: "subagent" | "shell" }[]) =>
    act(async () =>
      f.send("session-v2/session/status", {
        status: {
          sessionId: "s",
          runState: "running",
          pending: { questions: [], approvals: [] },
          backgroundTasks: tasks,
        },
      }),
    );
  await status([
    { id: "a", kind: "subagent" },
    { id: "b", kind: "shell" },
  ]);
  expect(f.text()).toContain("1 个子代理");
  expect(f.text()).toContain("1 个后台命令");
  expect(f.find("data-item-type")).toHaveLength(2);
  await status([]);
  expect(f.text()).not.toContain("1 个子代理");
});

test("a group the reader opened stays open when its turn ends, with every text still in place", async () => {
  const frames = [
    user("review"),
    delta("start"),
    tool("t"),
    steer,
    delta("comment"),
    result("t", "ok"),
  ];
  const f = await mount(frames);
  const report = project([...frames, done("finished", { durationMs: 8200 })]).open.turns[0]!;
  const button = f.find("data-process")[0];
  expect(props(button)["aria-expanded"]).toBe(false);
  await f.steps();
  expect(f.text()).toContain("追问");
  expect(f.text()).toContain("comment");
  const { items, ...turn } = report;
  await act(async () => {
    for (const item of items!) f.send("session-v2/item/completed", { item });
    f.send("session-v2/turn/completed", { turn });
  });
  expect(f.find("data-process")[0] === button).toBe(true);
  expect(props(button)["aria-expanded"]).toBe(true);
  expect(f.text()).toContain("8s");
  expect(f.text()).toMatch(/start.*追问.*finished/s);
  expect(f.text().split("追问")).toHaveLength(2);
});

test("no double stop or empty errors and no usage on a turn without measurements", async () => {
  const stop = done("", { reason: "aborted_streaming" });
  const f = await mount([
    user("input"),
    { type: "error", error: "" },
    thinking("partial"),
    delta("draft"),
    stop,
    stop,
    ...[
      user("second", "next"),
      request("next"),
      delta("new"),
      done("reply", { usage: { promptTokens: 3, cacheReadTokens: 1 } }),
    ].map((i) => ({ ...i, runId: "second" })),
  ]);
  expect(f.find("data-terminal", "interrupted")).toHaveLength(1);
  expect(f.find("data-item-type", "notice")).toHaveLength(0);
  expect(f.find("data-message-state", "streaming")).toHaveLength(0);
  expect(f.find("data-message-kind", "turn-usage")).toHaveLength(1);
  expect(content(f.find("data-turn-id", "run")[0])).not.toContain("reply");
  expect(content(f.find("data-turn-id", "second")[0])).toContain("reply");
});

test("live child updates and corrections replace equal-length text without remounting parent or sibling", async () => {
  const frames = [
    user("main"),
    agent(),
    child(delta("old")),
    child(tool("t")),
    agent("peer"),
    child(delta("peer"), "peer"),
    delta("unrelated"),
  ];
  const f = await mount(frames);
  await f.click("data-disclosure", "subAgent");
  await f.click("data-disclosure", "subAgent", 1);
  const nodes = ["worker", "peer", "worker:t"].map((id) => f.find("data-item-id", id)[0]);
  const changed = project([...frames, child(result("t", "settled"))]).children("run", "worker");
  const [text, toolItem] = changed;
  await act(async () => {
    f.send("session-v2/item/completed", { item: toolItem });
    f.send("session-v2/item/updated", {
      item: { ...text, text: { text: "new" }, updatedOrdinal: 11 },
    });
  });
  await f.click("data-disclosure", "toolCall");
  expect(content(nodes[0])).toContain("new");
  expect(content(nodes[0])).not.toContain("old");
  expect(content(nodes[0])).toContain("settled");
  expect(content(nodes[1])).toContain("peer");
  expect(f.text()).toContain("unrelated");
  for (const [k, id] of ["worker", "peer", "worker:t"].entries())
    expect(f.find("data-item-id", id)[0] === nodes[k]).toBe(true);
});

test("child request tombstone retains settled calls, sibling, parent and prior child output, including across background", async () => {
  const f = await mount([
    user("main"),
    agent(),
    child(request("one")),
    child(delta("prior")),
    child(tool("success")),
    child(result("success", "kept")),
    { type: "agent_backgrounded", agentId: "worker" },
    child(request("two")),
    child(delta("discard")),
    child(tool("unexecuted")),
    agent("peer"),
    child(delta("sibling"), "peer"),
    child(undo("two")),
    child(undo("unexecuted")),
    child(request("three")),
    child(delta("replacement")),
    child(undo("two")),
    child(undo("missing")),
    delta("parent"),
    done("parent"),
  ]);
  await f.click("data-disclosure", "subAgent");
  const worker = f.find("data-item-id", "worker")[0];
  expect(content(worker)).toContain("prior");
  expect(content(worker)).toContain("replacement");
  expect(content(worker)).toContain("后台运行");
  expect(content(worker)).not.toContain("discard");
  expect(f.find("data-item-id", "worker:unexecuted")).toHaveLength(0);
  expect(f.find("data-item-id", "worker:success")).toHaveLength(1);
  expect(f.text()).toContain("parent");
  // A finished sub-agent keeps its own entry.
  await f.click("data-disclosure", "subAgent", 1);
  expect(f.text()).toContain("sibling");
});

test("agent termination freezes its missing tool, result and timestamps while the parent keeps streaming", async () => {
  const f = await mount([
    user("input"),
    { ...agent(), timestamp: 1000 },
    child(delta("nested")),
    child(tool("lost")),
    child({ type: "error", error: "child error" }),
    child(done("nested")),
    {
      type: "agent_end",
      agentId: "worker",
      text: "first response",
      timestamp: 5000,
      delivery: { childSessionId: "child-session" },
    },
    { type: "agent_end", agentId: "worker", text: "duplicate" },
    delta("parent reply"),
  ]);
  const node = f.find("data-item-id", "worker")[0];
  expect(content(node)).toContain("4s");
  await f.click("data-disclosure", "subAgent");
  expect(content(node)).toContain("first response");
  expect(content(node)).not.toContain("duplicate");
  expect(content(node)).toContain("child error");
  expect(content(node)).toContain("未完成");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
  expect(f.text()).toContain("parent reply");
  expect(f.text()).not.toContain("打开子会话");
});

const work = (agentId: string, fields: object): Frame => ({
  type: "background_agent_completed",
  agentId,
  workKind: "cc",
  description: "task",
  status: "completed",
  originClientMessageId: "request",
  enqueuedAt: 1000,
  ...fields,
});
test("late background files stay on the launching turn and separate roots, without replacing the next live reply", async () => {
  const frames = [
    user("first"),
    changes(["src/shared.ts"]),
    done("first reply"),
    ...[
      user("second", "next"),
      delta("still streaming"),
      work("a", {
        changedFiles: ["src/shared.ts", "src/shared.ts"],
        worktree: { path: "isolated", branch: "feature", disposition: "kept" },
      }),
      work("b", { changedFiles: ["src/shared.ts"] }),
    ].map((i) => ({ ...i, runId: "next" })),
  ];
  const f = await mount(frames);
  const first = f.find("data-turn-id", "run")[0],
    second = f.find("data-turn-id", "next")[0];
  expect(f.find("data-file", "src/shared.ts")).toHaveLength(3);
  expect(content(first)).toContain("isolated");
  expect(content(first)).toContain("feature");
  expect(content(first).split("任务改动")).toHaveLength(3);
  expect(content(second)).not.toContain("shared.ts");
  expect(content(second)).toContain("still streaming");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
});

test.each([
  [{ status: "failed", workKind: "shell", signal: "TERM", error: "stopped" }, "TERM"],
  [{ status: "failed", workKind: "shell", exitCode: 7, error: "failure" }, "退出码 7"],
  [{ status: "failed", workKind: "shell", error: "old failure" }, "old failure"],
  [{ status: "cancelled", workKind: "video" }, "已停止"],
  [{ status: "completed", workKind: "video", finalText: "clip.mp4" }, "clip.mp4"],
  [{ status: "failed", workKind: "video", error: "problem" }, "problem"],
] as const)("background completion preserves structured outcome %j", async (fields, label) => {
  const f = await mount([user("input"), work("work", fields)]);
  await f.steps();
  if (fields.status !== "cancelled")
    await f.click("data-disclosure", fields.workKind === "shell" ? "commandExecution" : "toolCall");
  expect(f.text()).toContain(label);
  if (fields.status === "failed") expect(f.text()).not.toContain("已取消");
  if (fields.status === "cancelled") expect(f.text()).not.toContain("失败");
});

test("goal warning supersession respects goal and revision and leaves unrelated rounds alone", async () => {
  const mark = (round: number, status: string, goalId = "goal"): Frame => ({
    type: "goal_progress",
    goalId,
    revision: 2,
    round,
    status,
    turnsRemaining: round,
  });
  const f = await mount([
    user("input"),
    mark(1, "approaching_limit"),
    mark(2, "approaching_limit"),
    mark(3, "not_met"),
    mark(4, "approaching_limit", "other"),
    mark(5, "met", "other"),
  ]);
  expect(f.text().split("目标接近轮次上限")).toHaveLength(2);
  expect(f.text()).toContain("还剩 2 轮");
  expect(f.text()).toContain("目标未达成 · 第 3 轮");
  expect(f.text()).toContain("目标已达成");
});

test("a goal round recorded twice is one line with what is missing", async () => {
  const round = (n: number, gaps?: string, goalId = "g"): Frame => ({
    type: "goal_progress",
    goalId,
    status: "not_met",
    round: n,
    gaps,
  });
  const f = await mount([
    user("input"),
    round(5),
    round(5, "缺测试"),
    round(6, "缺类型"),
    round(6, undefined),
    round(6, "另一个目标", "other"),
  ]);
  expect(f.find("data-item-type", "goal").map(content)).toEqual([
    "目标未达成 · 第 5 轮— 还差:缺测试",
    "目标未达成 · 第 6 轮— 还差:缺类型",
    "目标未达成 · 第 6 轮— 还差:另一个目标",
  ]);
});

test("a goal change says what changed and repeats the objective only when it did", async () => {
  const change = (revision: number, objective: string, paused: boolean): Frame => ({
    type: "goal_updated",
    goalId: "g",
    revision,
    objective,
    paused,
  });
  const f = await mount([
    user("input"),
    { type: "goal_set", goalId: "g", revision: 1, objective: "做完", replaced: false },
    change(2, "做完", true),
    change(3, "做完", false),
    change(4, "做完并测试", false),
  ]);
  const rows = f.find("data-item-type", "goal");
  expect(rows.map(content)).toEqual([
    "设置目标— 做完做完",
    "目标已暂停",
    "目标已继续",
    "更新目标— 做完并测试做完并测试",
  ]);
  expect(rows.map((row) => all(row).some((n) => n.nodeName === "DETAILS"))).toEqual([
    true,
    false,
    false,
    true,
  ]);
  // The earlier record is outside the loaded page: no edit is claimed.
  const partial = await mount([user("input"), change(5, "做完", false)]);
  expect(content(partial.find("data-item-type", "goal")[0])).toStartWith("目标进行中");
});

test("a goal question stays open until it is answered, then keeps its text one click away", async () => {
  const ask: Frame = {
    type: "goal_progress",
    goalId: "g",
    status: "not_met",
    round: 2,
    waitingForUser: "需要决定",
    waitingForUserDetail: {
      level: "consent",
      questions: [{ id: "x", question: "继续吗", options: [{ label: "继续" }] }],
    },
  };
  const shell = (f: Awaited<ReturnType<typeof mount>>) =>
    all(f.find("data-item-type", "goal")[0]).some((n) => n.nodeName === "DETAILS");
  const open = await mount([user("input"), ask]);
  expect(shell(open)).toBe(false);
  expect(open.text()).toContain("继续吗");
  const answered = await mount([
    user("input"),
    ask,
    done("asked"),
    { ...user("同意", "next"), runId: "second" },
  ]);
  expect(shell(answered)).toBe(true);
  for (const s of ["需要决定", "继续吗", "继续"]) expect(answered.text()).toContain(s);
});

test("blank prose leaves no empty group and a waiting turn says so once", async () => {
  const f = await mount([
    user("input"),
    tool("a"),
    result("a", "ok"),
    { type: "error", error: "notice" },
    thinking(" \n"),
    {
      type: "goal_progress",
      goalId: "g",
      status: "not_met",
      round: 1,
      waiting: { sinceMs: 1, tasks: [{ kind: "shell", label: "检查" }] },
    },
    done("", { completionKind: "background_wait" }),
  ]);
  expect(f.find("data-process")).toHaveLength(1);
  expect(f.text().split("等待后台任务")).toHaveLength(2);
  expect(f.find("data-terminal")).toHaveLength(0);
});

test("a background wait stops counting when the next turn starts", async () => {
  const f = await mount([
    { ...user("input"), timestamp: 1000 },
    {
      type: "goal_progress",
      goalId: "g",
      status: "not_met",
      round: 1,
      waiting: { sinceMs: 60_000, tasks: [{ kind: "shell", label: "检查" }] },
      timestamp: 60_000,
    },
    { ...done("", { completionKind: "background_wait" }), timestamp: 60_000 },
    { ...user("继续", "next"), runId: "second", timestamp: 1_260_000 },
  ]);
  expect(content(f.find("data-item-type", "goal")[0])).toContain("等了后台任务 20m");
});

test("a command row reads as its description and keeps the command one step away", async () => {
  const f = await mount([
    user("input"),
    tool("a", "commandExecution", { command: "cd /x && bun test", description: " 运行测试 " }),
    result("a", "ok"),
    tool("b", "commandExecution", { command: "pwd", description: " " }),
  ]);
  await f.steps();
  const row = (id: string) => f.find("data-item-id", id)[0];
  expect(content(row("a"))).toContain("运行测试");
  expect(content(row("a"))).not.toContain("bun test");
  expect(all(row("a")).some((n) => props(n)?.title === "cd /x && bun test")).toBe(true);
  expect(content(row("b"))).toContain("pwd");
  await f.click("data-disclosure", "commandExecution");
  expect(content(row("a"))).toContain("cd /x && bun test");
});

test("zero-net complete diff vanishes, an omitted snapshot remains explicit and separate after steer", async () => {
  const f = await mount([user("input"), changes(["before"]), steer, changes([])]);
  expect(f.find("data-item-type", "fileChange")).toHaveLength(0);
  const update = project([
    user("input"),
    changes(["before"]),
    steer,
    changes([]),
    { ...changes([]), complete: false, omissions: [{ reason: "budget" }] },
  ]).open.turns[0]!.items!.find((i) => i.type === "fileChange");
  await act(async () => f.send("session-v2/item/updated", { item: update }));
  expect(f.find("data-item-type", "fileChange")).toHaveLength(1);
  expect(f.text()).toContain("仅显示部分内容");
  expect(f.text()).not.toContain("before");
  expect(f.find("data-file")).toHaveLength(0);
  expect(f.text()).toContain("追问");
});

test("a late turn snapshot updates only its owner after steer and later independent edits", async () => {
  const f = await mount([
    user("first"),
    changes(["original"]),
    steer,
    done("reply"),
    ...[
      user("next", "next"),
      { ...changes(["second.ts"]), turnId: "second" },
      delta("progress"),
      changes(["first.ts"]),
    ].map((e) => ({ ...e, runId: "second" })),
  ]);
  const [first, next] = f.find("data-turn-id");
  expect(content(first)).toContain("first.ts");
  expect(content(first)).not.toContain("original");
  expect(content(next)).not.toContain("first.ts");
  expect(content(next)).toContain("second.ts");
  expect(content(next)).toContain("progress");
  expect(f.find("data-item-type", "fileChange")).toHaveLength(2);
});

test("background agents expose live status by work id, then a UTF-8 bounded preview, never a linked transcript read", async () => {
  const frames = [
    user("run"),
    tool("launch"),
    {
      type: "background_work_started",
      workId: "external",
      workKind: "cc",
      cli: "sample-cli",
      description: "review",
      background: true,
      toolCallId: "launch",
    },
    done("waiting"),
  ] as Frame[];
  const f = await mount(frames);
  expect(f.find("data-item-id", "launch")).toHaveLength(0);
  await act(async () =>
    f.send("session-v2/session/status", {
      status: {
        sessionId: "s",
        runState: "running",
        pending: { questions: [], approvals: [] },
        backgroundWork: [
          { workId: "other", lastActivity: "unrelated" },
          {
            workId: "external",
            phase: "reviewing",
            lastActivity: "checked",
            permissionDenials: 1,
            sandboxBlocked: 2,
            waitingApproval: true,
          },
        ],
      },
    }),
  );
  for (const label of ["sample-cli", "checked", "权限拒绝 1", "沙箱拦截 2", "审批"])
    expect(f.text()).toContain(label);
  expect(f.text()).not.toContain("unrelated");
  // The phase is an internal word, not a label.
  expect(f.text()).not.toContain("reviewing");
  const final = project([
    ...frames,
    work("external", {
      finalText: "🌿".repeat(600) + "end",
      permissionDenials: 2,
      ccSessionId: "ext-id",
    }),
  ]).open.turns[0]!.items!.find((i) => i.type === "subAgent");
  await act(async () => f.send("session-v2/item/completed", { item: final }));
  expect(f.text()).not.toContain("checked");
  expect(f.text()).toContain("权限拒绝 2");
  expect(f.text().split("🌿")).toHaveLength(513);
  expect(f.text()).not.toContain("end");
  await f.click("data-disclosure", "subAgent");
  expect(f.text()).toContain("end");
  expect(
    f.calls.some(
      (c) => c.method === "session-v2/sessions/openLinked" || c.method === "session-v2/items/list",
    ),
  ).toBe(false);
});

test("a finished background launch folds into the process, leaves its exit code to its own row and does not inflate the duration", async () => {
  const f = await mount([
    { ...user("input"), timestamp: 1000 },
    { ...tool("cmd", "commandExecution", { command: "check" }), timestamp: 2000 },
    {
      type: "background_work_started",
      workId: "shell",
      toolCallId: "cmd",
      workKind: "shell",
      description: "check",
      background: true,
    },
    tool("other"),
    result("other", "ok"),
    done("answer", { completedAt: 8000 }),
    work("shell", {
      workKind: "shell",
      enqueuedAt: 500000,
      exitCode: 1,
      status: "failed",
      error: "failure",
    }),
  ]);
  expect(f.text()).toContain("本轮用时 7s");
  expect(f.find("data-item-id", "cmd")).toHaveLength(0);
  expect(f.find("data-item-id", "other")).toHaveLength(0);
  expect(content(f.find("data-process-summary")[0])).toContain("执行 1 条命令 · 调用工具 1 次");
  await f.click("data-process");
  expect(f.find("data-item-id", "cmd")).toHaveLength(1);
  // The command ran and returned its code; only work that broke is called a failure.
  expect(f.text()).toContain("已退出 · 代码 1");
  expect(content(f.find("data-background-tasks")[0])).toContain("1 非正常退出");
  // The whole list folds to its counts, and stays folded when the Session is shown again.
  expect(f.find("data-disclosure", "backgroundTask")).toHaveLength(1);
  await f.click("data-background-toggle");
  expect(f.find("data-disclosure", "backgroundTask")).toHaveLength(0);
  expect(content(f.find("data-background-tasks")[0])).toContain("1 非正常退出");
  await f.click("data-background-toggle");
  expect(f.find("data-disclosure", "backgroundTask")).toHaveLength(1);
});

test("a long turn counts its steps from its record and reads them when a group opens", async () => {
  const frames = [
    user("input"),
    delta("先查"),
    ...["a", "b", "c", "d"].flatMap((id) => [
      tool(id, "commandExecution", { command: id }),
      result(id, "output " + id),
    ]),
    done("answer"),
  ];
  const { open } = project(frames),
    turn = open.turns[0]!,
    items = turn.items!;
  const first = items.find((i) => i.type === "commandExecution")!;
  const f = await mount(frames, {
    "session-v2/sessions/open": () => ({
      ...open,
      turns: [
        {
          ...turn,
          itemsView: "summary",
          items: items.filter((i) => i.type !== "commandExecution"),
          steps: {
            through: open.watermark,
            groups: [
              {
                itemId: first.itemId,
                ordinal: first.ordinal,
                ordinalInFrame: first.ordinalInFrame,
                count: 4,
                byType: { commandExecution: 4 },
              },
            ],
          },
        },
      ],
    }),
    "session-v2/items/list": ({ cursor }: { cursor?: string }) =>
      cursor ? { data: items.slice(3) } : { data: items.slice(0, 3), nextCursor: "next" },
  });
  const line = () => content(f.find("data-process-summary")[0]);
  expect(line()).toBe("执行 4 条命令");
  expect(f.find("data-load-items")).toHaveLength(0);
  expect(f.calls.some((c) => c.method === "session-v2/items/list")).toBe(false);
  await f.steps();
  expect(line()).toStartWith("执行 4 条命令");
  expect(f.find("data-item-type", "commandExecution")).toHaveLength(4);
  expect(f.find("data-steps-more")).toHaveLength(0);
  expect(f.text()).toMatch(/先查.*执行 4 条命令.*answer/s);
});

test.each([
  ["aborted_streaming", "interrupted"],
  ["model_error", "failed"],
] as const)(
  "a turn that ended with %s folds its commands like a finished one",
  async (reason, status) => {
    const f = await mount([
      user("input"),
      tool("a"),
      result("a", "one"),
      tool("b"),
      result("b", "two"),
      done("", { reason, durationMs: 1118000 }),
    ]);
    const header = f.find("data-process")[0];
    expect(props(header)["aria-expanded"]).toBe(false);
    expect(content(f.find("data-process-summary")[0])).toContain("调用工具 2 次");
    expect(f.find("data-item-type", "toolCall")).toHaveLength(0);
    // The outcome is said once, with its time.
    expect(f.text().split("18m 38s")).toHaveLength(2);
    expect(f.find("data-turn-status", status)).toHaveLength(1);
    await f.click("data-process");
    expect(f.find("data-item-type", "toolCall")).toHaveLength(2);
  },
);

test("a steer parts the steps into two groups, and a recalled memory is named once", async () => {
  const f = await mount([
    user("检查"),
    { type: "memory_recalled", name: "偏好" },
    {
      type: "tool_use_start",
      toolCall: {
        id: "one",
        toolName: "MemoryRead",
        presentation: "toolCall",
        args: { scope: "user", name: "偏好" },
      },
    },
    result("one", "ok"),
    { type: "steer_injected", text: "也看导出" },
    { type: "memory_recalled", name: "约定" },
    tool("two"),
    result("two", "ok"),
    done("完成", { durationMs: 5000 }),
  ]);
  const order = () =>
    f
      .find("data-item-type")
      .map((n) => props(n)["data-item-type"])
      .filter((type) => type !== "agentMessage");
  // Folded: two lines, no tools, the steer between them.
  expect(f.find("data-process")).toHaveLength(2);
  expect(order()).toEqual(["userMessage", "userMessage"]);
  expect(f.text()).toMatch(/调用工具 1 次.*也看导出.*调用工具 1 次/s);
  expect(f.text().split("也看导出")).toHaveLength(2);
  // Expanded: the original order. The read names its memory, with no second row.
  await f.steps();
  expect(order()).toEqual(["userMessage", "toolCall", "userMessage", "toolCall"]);
  expect(content(f.find("data-item-id", "one")[0])).toContain("MemoryRead · 偏好");
});

test("child tasks, thought, requests and fallback do not create top-level messages", async () => {
  const f = await mount([
    user("main"),
    request("main"),
    agent(),
    child(request("step")),
    child(thinking("think")),
    child(delta("mistake")),
    child(tool("pending")),
    child(undo("step")),
    child(undo("pending")),
    child(request("retry")),
    child(delta("fresh")),
    child({ type: "task_update", tasks: [{ id: "x", subject: "inside only", status: "pending" }] }),
    delta("main reply"),
  ]);
  expect(f.find("data-item-type", "agentMessage")).toHaveLength(1);
  expect(f.find("data-item-type", "reasoning")).toHaveLength(0);
  expect(f.text()).not.toContain("inside only");
  await f.click("data-disclosure", "subAgent");
  expect(f.text()).toContain("inside only");
  expect(f.text()).toContain("fresh");
  expect(f.text()).not.toContain("mistake");
  expect(f.find("data-item-id", "worker:pending")).toHaveLength(0);
  expect(f.text()).toContain("main reply");
});

test("history decisions and question answers stay read only on repeated journal delivery", async () => {
  const approval: Frame = {
    type: "approval_requested",
    requestId: "a",
    toolName: "sample",
    action: "one prompt",
  };
  const action: Frame = {
    type: "approval_resolved",
    requestId: "a",
    decision: "approved",
    decidedBy: { kind: "user", surface: "desktop" },
  };
  const f = await mount(
    [
      user("start"),
      approval,
      action,
      approval,
      action,
      tool("q", "question", { question: "choose" }),
      result("q", "done", { question: { status: "answered", answer: "recorded" } }),
      delta("continue"),
    ],
    {},
    {
      onQuestion: () => {
        throw Error("history");
      },
      onApproval: () => {
        throw Error("history");
      },
    },
  );
  expect(f.find("data-approval")).toHaveLength(0);
  expect(f.find("data-question")).toHaveLength(0);
  expect(f.text().split("one prompt")).toHaveLength(2);
  expect(f.text()).toContain("已批准");
  expect(f.text()).toContain("已回答");
  expect(f.text()).toContain("recorded");
  expect(f.text()).toContain("continue");
});

test("unmount retires a pending range and retained approval handlers without closing the owning client", async () => {
  const wait = delayed();
  const calls: string[] = [];
  const f = await mount(
    [
      ...long,
      { type: "approval_requested", requestId: "a", toolName: "sample", action: "approve" },
    ],
    { "session-v2/items/read": () => wait.promise },
    { onApproval: ({ request }) => calls.push(request.requestId) },
  );
  const view = f.client.current;
  const pending = { approvals: [{ requestId: "a", turnId: "run", itemId: "a" }], questions: [] };
  await act(async () =>
    f.send("session-v2/session/status", {
      status: { sessionId: "s", runState: "waiting", pending },
    }),
  );
  const approve = props(f.find("data-approval")[0]).onClick;
  await f.steps();
  await f.click("data-disclosure", "toolCall");
  await f.click("data-range", "result");
  f.detach();
  await act(async () => {
    approve();
    wait.resolve({ data: [], missing: [], range: { status: "archived" } });
  });
  expect(f.text()).toBe("");
  expect(calls).toEqual([]);
  expect(f.client.current === view).toBe(true);
});

test("replacing the text above does not replace or open a folded group", async () => {
  const f = await mount([user("start"), delta("lead"), tool("t")]);
  const old = f.client.current!.state.items.find((i) => i.type === "agentMessage")!;
  const button = f.find("data-process")[0];
  await act(async () => {
    f.send("session-v2/item/removed", { turnId: "run", itemIds: [old.itemId], removedOrdinal: 8 });
    f.send("session-v2/item/started", {
      item: { ...old, itemId: "fresh", text: { text: "renewed" }, updatedOrdinal: 9 },
    });
  });
  expect(f.find("data-process")[0] === button).toBe(true);
  expect(props(button)["aria-expanded"]).toBe(false);
  expect(f.text()).toContain("renewed");
  expect(f.text()).not.toContain("lead");
});

test("a queued host message keeps its origin next to direct input, including in read-only previews", async () => {
  const frames = [
    user("direct question"),
    done("direct answer"),
    { type: "session_started", trigger: "host_message", runId: "assigned" },
    { ...user("incoming assignment"), runId: "assigned" },
    { ...done("done"), runId: "assigned" },
  ];
  const active = await mount(frames);
  const inspection = await mount(frames, {}, {}, { sessionId: "s", projectId: "p" }, "watch");
  for (const view of [active, inspection]) {
    expect(view.find("data-host-message")).toHaveLength(1);
    expect(view.text()).toContain("转入的消息");
    expect(view.text().indexOf("direct answer")).toBeLessThan(view.text().indexOf("转入的消息"));
    expect(view.text()).toContain("incoming assignment");
  }
});

test("a background wake follows the completed process without a user placeholder or an extra turn for id-less steer", async () => {
  const frames = [
    user("run"),
    tool("a"),
    result("a", "done"),
    done("report"),
    ...(
      [
        { type: "session_started", trigger: "background_wake", backgroundWorkIds: ["a"] },
        tool("b"),
        { type: "steer_injected", text: "continue" },
        delta("progress"),
      ] as Frame[]
    ).map((frame) => ({ ...frame, runId: "wake" })),
  ];
  const f = await mount(frames);
  expect(f.find("data-turn-id")).toHaveLength(2);
  expect(f.text()).toContain("后台任务完成后继续");
  expect(f.find("data-item-type", "userMessage")).toHaveLength(2);
  for (const id of ["run", "wake"])
    expect(props(f.find("data-process", id)[0])["aria-expanded"]).toBe(false);
  expect(f.text()).toContain("continue");
});

test.each(["agent_end", "background_agent_completed"] as const)(
  "late %s settles the original native agent after a new user turn",
  async (type) => {
    const f = await mount([
      user("run"),
      agent(),
      { type: "agent_backgrounded", agentId: "worker" },
      done("report"),
      { ...user("next", "next"), runId: "second" },
      { ...delta("progress"), runId: "second" },
      {
        type,
        runId: "second",
        agentId: "worker",
        text: "final note",
        finalText: "final note",
        status: "completed",
        description: "review",
        enqueuedAt: 100,
      },
    ]);
    const worker = f.find("data-item-id", "worker")[0];
    expect(props(worker)["data-state"]).toBe("completed");
    expect(content(f.find("data-turn-id", "run")[0])).toContain("final note");
    expect(content(f.find("data-turn-id", "second")[0])).not.toContain("final note");
    expect(f.text()).not.toContain("后台运行");
    expect(f.text()).toContain("progress");
  },
);

test("a child and main request replace revoked text with their own canonical message and keep earlier settled calls", async () => {
  const reply = (text: string): Frame => ({
    type: "assistant_message",
    message: { role: "assistant", content: text },
  });
  const f = await mount([
    user("ask"),
    request("m"),
    delta("bad main"),
    agent(),
    child(request("a")),
    child(delta("bad child")),
    child(tool("settled")),
    child(result("settled", "ok")),
    child(undo("a")),
    undo("m"),
    request("n"),
    reply("main text"),
    child(request("b")),
    child(reply("child text")),
  ]);
  expect(f.text()).toContain("main text");
  expect(f.text()).not.toContain("child text");
  await f.click("data-disclosure", "subAgent");
  expect(content(f.find("data-item-id", "worker")[0])).toContain("child text");
  expect(f.find("data-item-id", "worker:settled")).toHaveLength(1);
  expect(f.text()).not.toContain("bad");
});

test("only the registered child identity opens from the native agent card", async () => {
  let target: unknown;
  const f = await mount(
    [
      user("run"),
      agent(),
      {
        type: "agent_end",
        agentId: "worker",
        text: "short",
        delivery: { childSessionId: "child" },
      },
    ],
    {},
    {
      onChild: (value) => {
        target = value;
      },
    },
  );
  expect(f.text()).toContain("short");
  await f.click("data-disclosure", "subAgent");
  const node = all(f.el).find((n) => n.nodeName === "BUTTON" && content(n) === "打开子会话");
  await act(async () => props(node).onClick());
  expect(target).toMatchObject({
    sessionId: "s",
    hostId: "host",
    projectId: "p",
    childSessionId: "child",
    item: { turnId: "run", itemId: "worker" },
  });
});

test("a linked asynchronous reply is visible only once even when the next turn owns the user item", async () => {
  const f = await mount([
    user("question"),
    tool("q", "question", { question: "选择" }),
    result("q", "asked", { question: { status: "asked", requestId: "gate" } }),
    done("wait"),
    {
      ...user("第二项", "reply"),
      runId: "next",
      asyncAnswer: { requestId: "gate", answer: "第二项" },
    },
  ]);
  expect(f.find("data-turn-id")).toHaveLength(2);
  expect(f.text()).toContain("已回答");
  expect(content(f.find("data-turn-id", "next")[0])).toContain("第二项");
  expect(f.text().split("第二项")).toHaveLength(2);
});

test("Goal 续跑按钮只作用于状态中仍在运行的相同修订", async () => {
  const calls: unknown[] = [];
  const f = await mount(
    [
      user("input"),
      {
        type: "goal_progress",
        goalId: "g",
        revision: 2,
        status: "approaching_limit",
        round: 2,
        turnsRemaining: 3,
        nearest: "turns",
      },
    ],
    {},
    { onExtendGoal: (opts) => calls.push(opts) },
  );
  const status = (revision: number) =>
    f.send("session-v2/session/status", {
      status: {
        sessionId: "s",
        runState: "running",
        pending: { questions: [], approvals: [] },
        activeGoal: { goalId: "g", revision, objective: "objective", paused: false },
      },
    });
  await act(async () => status(2));
  const button = all(f.el).find((el) => el.nodeName === "BUTTON" && content(el).includes("50"));
  expect(button).toBeDefined();
  const click = props(button).onClick;
  await act(async () => click());
  expect(calls).toEqual([{ addTurns: 50, operationId: expect.any(String) }]);
  await act(async () => status(3));
  await act(async () => click());
  expect(calls).toHaveLength(1);
});

test("an external agent opens its task page from the list while it runs and from its card afterwards", async () => {
  const opened: unknown[] = [];
  const dispatch = window.dispatchEvent;
  window.dispatchEvent = ((event: CustomEvent) => {
    if (event.type === "codeshell:open-cli-session") opened.push(event.detail);
    return dispatch.call(window, event);
  }) as typeof dispatch;
  try {
    const frames: Frame[] = [
      user("input"),
      {
        type: "background_work_started",
        workId: "cc-1",
        toolCallId: "launch",
        workKind: "cc",
        description: "修复",
        background: true,
        cli: "claude",
        cwd: "/repo",
      },
      done("reply", { completionKind: "background_wait" }),
    ];
    const open = async (f: Awaited<ReturnType<typeof mount>>, area: string, value?: string) => {
      const button = all(f.find(area, value)[0]).find(
        (n) => n.nodeName === "BUTTON" && props(n)["aria-label"] === "查看 Claude Code 进度",
      )!;
      await act(async () => props(button).onClick({ stopPropagation() {} }));
    };
    const running = await mount(frames);
    // One live row: the launch itself is a plain line.
    expect(running.find("data-disclosure", "subAgent")).toHaveLength(0);
    expect(content(running.find("data-agent-launch")[0])).toBe("已转到后台修复");
    expect(running.text()).not.toContain("后台运行");
    await open(running, "data-background-tasks");
    const finished = await mount([...frames, work("cc-1", { ccSessionId: "ext" })]);
    await open(finished, "data-item-type", "subAgent");
    await open(finished, "data-background-tasks");
    const detail = {
      jobId: "cc-1",
      title: "修复",
      cliKind: "claude-code",
      cwd: "/repo",
      sourceSessionId: "s",
    };
    expect(opened).toEqual([
      detail,
      { ...detail, externalSessionId: "ext" },
      { ...detail, externalSessionId: "ext" },
    ]);
  } finally {
    window.dispatchEvent = dispatch;
  }
});

test("background work stays listed after the last turn, with the turn's own time and usage above it", async () => {
  const start = (id: string): Frame => ({
    type: "background_work_started",
    workId: id,
    toolCallId: "call-" + id,
    workKind: "cc",
    description: "审查 " + id,
    background: true,
    cli: "claude-code",
    timestamp: 1000,
  });
  const f = await mount([
    user("input"),
    start("a"),
    start("b"),
    {
      ...work("a", { description: "审查 a", finalText: "## 结论\n通过", enqueuedAt: 62_000 }),
      timestamp: 62_000,
    },
    done("reply", {
      completionKind: "background_wait",
      durationMs: 61_000,
      usage: { promptTokens: 2000, cacheReadTokens: 1000 },
    }),
  ]);
  const list = f.find("data-background-tasks")[0];
  expect(content(list)).toContain("后台任务 · 1 运行中 · 1 已完成");
  expect(content(list)).toContain("审查 aClaude Code · 已完成 · 1m 1s");
  expect(content(list)).toContain("1m 1s");
  expect(content(f.find("data-turn-totals")[0])).toBe(
    "本轮用时 1m 1s · 用量 2.0k（其中缓存 1.0k）",
  );
  expect(f.text()).not.toContain("等待后台任务");
  // The card's preview reads as text, not as Markdown source.
  expect(f.text()).toContain("结论");
  expect(f.text()).not.toContain("##");
  await f.click("data-disclosure", "backgroundTask");
  expect(content(f.find("data-background-tasks")[0])).toContain("通过");
});

test("an opened background command shows what it runs and its latest output, and follows it only while it runs", async () => {
  const command = (id: string, extra: object = {}): Frame[] => [
    {
      ...tool(id, "commandExecution", { command: "watch-" + id, description: "看住 " + id }),
      timestamp: 1000,
    },
    {
      type: "background_work_started",
      workId: "bg-" + id,
      toolCallId: id,
      workKind: "shell",
      description: "watch-" + id,
      background: true,
      timestamp: 1000,
      ...extra,
    },
  ];
  const asked: string[] = [];
  const host = window as unknown as { codeshell?: Record<string, unknown> };
  const before = host.codeshell;
  host.codeshell = {
    ...before,
    backgroundShellTail: async (sessionId: string, shellId: string) => {
      asked.push(sessionId + ":" + shellId);
      return shellId === "bg-old"
        ? { text: "all green\n", truncated: false }
        : { text: "", truncated: false };
    },
  };
  try {
    const f = await mount([
      user("input"),
      ...command("old"),
      {
        ...work("bg-old", { workKind: "shell", status: "cancelled", enqueuedAt: 62_000 }),
        timestamp: 62_000,
      },
      ...command("new"),
      {
        type: "background_work_started",
        workId: "cc",
        toolCallId: "call-cc",
        workKind: "cc",
        description: "审查",
        background: true,
        cli: "codex",
        timestamp: 1000,
      },
      done("reply", { completionKind: "background_wait" }),
    ]);
    const list = () => content(f.find("data-background-tasks")[0]);
    expect(list()).toContain("看住 old运行命令 · 已停止 · 1m 1s");
    expect(list()).toContain("2 运行中 · 1 已停止");
    expect(asked).toEqual([]);
    // A running agent has nothing to open yet, so its row offers no control.
    expect(f.find("data-disclosure", "backgroundTask")).toHaveLength(2);
    await f.click("data-disclosure", "backgroundTask");
    expect(list()).toContain("watch-old");
    expect(list()).toContain("all green");
    expect(asked).toEqual(["s:bg-old"]);
    await f.click("data-disclosure", "backgroundTask", 1);
    expect(list()).toContain("watch-new");
    expect(list()).toContain("还没有输出");
  } finally {
    host.codeshell = before;
  }
});
