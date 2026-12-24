// Scenarios moved from messages/streamGroups.test.ts (old buildStreamItems
// grouping) to the v3 read path: raw stream frames -> item-fold -> session
// client -> rendered SessionMessages. Mapping: docs/todo/session-v2-step6-test-migration/streamGroups.test.md
import { test, expect, afterEach } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import {
  fixture,
  project,
  user,
  delta,
  done,
  type Frame,
} from "../../../../../scripts/session-items-fixture";
import { SessionMessages } from "../SessionMessages";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});
function props(el: any) {
  return el[Object.keys(el).find((i) => i.startsWith("__reactProps$"))!] ?? {};
}
function all(el: any): any[] {
  return [el, ...Array.from(el.childNodes ?? []).flatMap(all)];
}
function content(el: any): string {
  return el.childNodes?.length
    ? Array.from(el.childNodes).map(content).join("")
    : (el.nodeValue ?? el.textContent ?? "");
}
async function mount(frames: Frame[]) {
  ensureMiniDom();
  const f = await fixture(frames);
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(<SessionMessages client={f.client} />);
    await f.client.open("s");
  });
  const find = (key: string, value?: string) =>
    all(el).filter((x) =>
      value === undefined ? props(x)[key] !== undefined : props(x)[key] === value,
    );
  const click = async (key: string, value?: string, index = 0) => {
    const node = find(key, value)[index];
    if (!node) throw Error("No " + key + " " + value + " in " + content(el));
    await act(async () => {
      props(node).onClick({ currentTarget: node, stopPropagation() {} });
    });
  };
  const ids = (type?: string) =>
    find("data-item-type")
      .filter((n) => type === undefined || props(n)["data-item-type"] === type)
      .map((n) => props(n)["data-item-id"]);
  return { ...f, el, text: () => content(el), find, click, ids };
}

// Real tool names with their declared presentation, as the native host writes them.
const PRESENTATION: Record<string, string> = {
  Read: "fileRead",
  Glob: "search",
  Grep: "search",
  Bash: "commandExecution",
  WebSearch: "webSearch",
  WebFetch: "webSearch",
};
function call(id: string, toolName: string, args: object = {}, timestamp?: number): Frame {
  return {
    type: "tool_use_start",
    toolCall: { id, toolName, presentation: PRESENTATION[toolName] ?? "toolCall", args },
    ...(timestamp !== undefined ? { timestamp } : {}),
  };
}
function reply(id: string, toolName: string, text = "ok", extra: object = {}): Frame {
  return { type: "tool_result", result: { id, toolName, result: text, ...extra } };
}
const ran = (id: string, toolName: string, args: object = {}) => [
  call(id, toolName, args),
  reply(id, toolName),
];
const goalDone = (id = "goal", text = "ok", extra: object = {}) => [
  call(id, "complete_goal"),
  reply(id, "complete_goal", text, extra),
];
const later = (frames: Frame[], runId = "second") => frames.map((f) => ({ ...f, runId }));
const expanded = (f: Awaited<ReturnType<typeof mount>>, turn = "run") =>
  props(f.find("data-process", turn)[0])["aria-expanded"];

// ── interrupted turn (stopped) ──────────────────────────────────────────────

test("an interrupted-then-continued turn folds under its stop header, apart from the next turn", async () => {
  const f = await mount([
    user("do a long thing"),
    delta("working…"),
    ...ran("read", "Read"),
    ...ran("bash", "Bash", { command: "ls" }),
    done("", { reason: "aborted_tools" }),
    ...later([user("actually just use the browser", "next"), delta("ok"), call("web", "WebFetch")]),
  ]);
  const first = f.find("data-turn-id", "run")[0];
  expect(props(first)["data-turn-status"]).toBe("interrupted");
  expect(expanded(f)).toBe(false);
  await f.click("data-process", "run");
  expect(all(first).filter((n) => props(n)["data-item-id"] === "read")).toHaveLength(1);
  expect(content(f.find("data-terminal", "interrupted")[0])).toContain("已停止");
  expect(f.find("data-process", "second")).toHaveLength(1);
});

// ── outer process card vs final answer ──────────────────────────────────────

test("lead-in, mid-run narration and five tools share one process card; the final summary stays outside", async () => {
  const f = await mount([
    user("hi"),
    delta("我先查一下。"),
    ...ran("glob", "Glob"),
    ...ran("grep", "Grep"),
    ...ran("r1", "Read"),
    delta("目录比较大，我继续读核心入口。"),
    ...ran("r2", "Read"),
    ...ran("r3", "Read"),
    delta("总结如下。"),
    done("总结如下。"),
  ]);
  expect(f.find("data-process")).toHaveLength(1);
  expect(expanded(f)).toBe(false);
  expect(f.text()).toContain("总结如下。");
  expect(f.text()).not.toContain("我先查一下。");
  expect(f.text()).not.toContain("目录比较大");
  await f.click("data-process");
  expect(f.text()).toContain("我先查一下。");
  expect(f.text()).toContain("目录比较大");
  // Only the newest group is open.
  expect(f.ids()).not.toContain("glob");
  await f.click("data-disclosure", "operations");
  expect(f.ids().filter((id) => ["glob", "grep", "r1", "r2", "r3"].includes(id))).toHaveLength(5);
  // Order: process content, then the final reply exactly once, last.
  expect(f.ids().at(-1)).toBe(f.ids("agentMessage").at(-1));
  expect(f.text().split("总结如下。")).toHaveLength(2);
  expect(f.text().indexOf("目录比较大")).toBeLessThan(f.text().indexOf("总结如下。"));
});

test("DIFFERS: a trailing bookkeeping tool keeps the report outside, but the tool itself folds behind the header", async () => {
  const f = await mount([
    user("hi"),
    ...ran("ws", "WebSearch", { query: "spx" }),
    ...ran("wf", "WebFetch", { url: "https://x.test" }),
    delta("## 每日美股晨报\n标普500 +0.30%"),
    ...ran("mem", "UpdateAutomationMemory"),
    done("## 每日美股晨报\n标普500 +0.30%"),
  ]);
  expect(f.find("data-process")).toHaveLength(1);
  // Report visible outside the collapsed card (same as old).
  expect(f.text()).toContain("每日美股晨报");
  // Old: the bookkeeping tool rendered inline after the report. New: it joins
  // the turn's process region and is hidden until the card is opened.
  expect(f.ids()).not.toContain("mem");
  await f.click("data-process");
  await f.click("data-disclosure", "operations");
  expect(f.ids()).toEqual(["request", "ws", "wf", "run:agentMessage:0", "mem"]);
  expect(f.text().split("每日美股晨报")).toHaveLength(2);
});

test("DIFFERS: a turn whose only tool is bookkeeping now shows a process header after the report", async () => {
  const f = await mount([
    user("hi"),
    delta("报告正文。"),
    ...ran("mem", "UpdateAutomationMemory"),
    done("报告正文。"),
  ]);
  expect(f.text()).toContain("报告正文。");
  // Old expectation: no process card at all. Observed: one folded header.
  expect(f.find("data-process")).toHaveLength(1);
  expect(f.ids()).toEqual(["request", "run:agentMessage:0"]);
});

// ── goal completion tool ────────────────────────────────────────────────────

test("DIFFERS: a successful trailing goal completion keeps the report outside but is not hidden inside the card", async () => {
  const report = "## 完成报告\n原来的完整输出应保持可见。";
  const f = await mount([
    user("hi"),
    ...ran("read", "Read"),
    delta(report),
    ...goalDone(),
    done(report),
  ]);
  expect(f.find("data-process")).toHaveLength(1);
  expect(f.text()).toContain("原来的完整输出应保持可见。");
  expect(f.ids()).toEqual(["request", "run:agentMessage:0"]);
  await f.click("data-process");
  // Old: complete_goal removed entirely. New: listed after the report.
  expect(f.ids()).toEqual(["request", "read", "run:agentMessage:0", "goal"]);
});

test("DIFFERS: a report followed only by goal completion still gets a process header", async () => {
  const f = await mount([
    user("hi"),
    delta("全部完成，以下是交付结果。"),
    ...goalDone(),
    done("全部完成，以下是交付结果。"),
  ]);
  expect(f.text()).toContain("全部完成，以下是交付结果。");
  expect(f.find("data-process")).toHaveLength(1);
  await f.click("data-process");
  expect(f.ids()).toContain("goal");
});

test("DIFFERS: completion metadata after the goal tool keeps the report visible; the tool is listed on expand", async () => {
  const f = await mount([
    user("hi"),
    delta("完整最终报告。"),
    ...goalDone(),
    { type: "thinking_delta", text: "收尾状态已记录。" },
    delta(" \n "),
    { type: "task_update", tasks: [] },
    { type: "goal_progress", status: "met", round: 3 },
    done("完整最终报告。"),
  ]);
  expect(f.text()).toContain("完整最终报告。");
  expect(f.text()).toContain("目标已达成");
  expect(f.text().split("完整最终报告。")).toHaveLength(2);
  expect(f.ids()).not.toContain("goal");
  await f.click("data-process");
  expect(f.ids()).toContain("goal");
});

test("a later user turn does not make the previous goal completion or folded report reappear", async () => {
  const f = await mount([
    user("完成目标"),
    delta("已交付的完整报告。"),
    ...goalDone(),
    { type: "goal_progress", status: "met", round: 1 },
    done("已交付的完整报告。"),
    ...later([user("再看一个问题", "next"), ...ran("read", "Read"), done("后续问题的回答。")]),
  ]);
  const first = f.find("data-turn-id", "run")[0];
  expect(content(first)).toContain("已交付的完整报告。");
  expect(content(first)).toContain("目标已达成");
  expect(all(first).some((n) => props(n)["data-item-id"] === "goal")).toBe(false);
  expect(f.find("data-process", "second")).toHaveLength(1);
  expect(f.ids().at(-1)).toBe("second:agentMessage:0");
  expect(f.text().split("已交付的完整报告。")).toHaveLength(2);
});

const unfinished: [string, Frame[]][] = [
  ["queued", [call("goal", "complete_goal")]],
  ["running", [call("goal", "complete_goal")]],
  [
    "failed",
    [
      call("goal", "complete_goal"),
      reply("goal", "complete_goal", "boom", { isError: true }),
      done("完成前的输出。"),
    ],
  ],
  [
    "denied",
    [
      {
        type: "approval_requested",
        requestId: "gate",
        toolName: "complete_goal",
        toolCallId: "goal",
        action: "complete",
      },
      call("goal", "complete_goal"),
      {
        type: "approval_resolved",
        requestId: "gate",
        decision: "denied",
        decidedBy: { kind: "user", surface: "desktop" },
      },
      reply("goal", "complete_goal", "denied", { isError: true }),
      done("完成前的输出。"),
    ],
  ],
  ["cancelled", [call("goal", "complete_goal"), done("", { reason: "aborted_tools" })]],
];
for (const [status, tail] of unfinished)
  test(`keeps a trailing ${status} goal completion visible`, async () => {
    const f = await mount([user("hi"), delta("完成前的输出。"), ...tail]);
    if (f.find("data-process").length && !expanded(f)) await f.click("data-process");
    expect(f.ids()).toContain("goal");
    expect(f.text()).toContain("完成前的输出。");
    const state = props(f.find("data-item-id", "goal")[0])["data-state"];
    expect(state).not.toBe("completed");
  });

test("keeps an external goal rejection even when its JSON result has succeeded tool status", async () => {
  for (const rejection of [
    { ok: false, message: "Goal changed or could not be saved; no completion recorded." },
    { ok: false, error: "The operation still has unverified writes." },
  ]) {
    const f = await mount([
      user("hi"),
      delta("待确认的完成报告。"),
      ...goalDone("goal", JSON.stringify(rejection)),
      done("待确认的完成报告。"),
    ]);
    await f.click("data-process");
    expect(f.ids()).toContain("goal");
  }
});

test("DIFFERS: a successful external goal completion JSON result is not hidden", async () => {
  const f = await mount([
    user("hi"),
    delta("已交付的完整报告。"),
    ...goalDone("goal", JSON.stringify({ ok: true })),
    done("已交付的完整报告。"),
  ]);
  expect(f.ids()).toEqual(["request", "run:agentMessage:0"]);
  await f.click("data-process");
  expect(f.ids()).toEqual(["request", "run:agentMessage:0", "goal"]);
});

for (const following of ["assistant", "tool"] as const)
  test(`keeps goal completion when a later ${following} continues the turn`, async () => {
    const f = await mount([
      user("hi"),
      delta("先前的报告。"),
      ...goalDone(),
      ...(following === "assistant"
        ? [delta("还有后续说明。"), done("还有后续说明。")]
        : [...ran("read", "Read"), done("")]),
    ]);
    if (following === "assistant") expect(f.ids().at(-1)).toBe("run:agentMessage:1");
    await f.click("data-process");
    expect(f.ids()).toContain("goal");
    if (following === "tool") expect(f.ids()).toContain("read");
  });

test("diagnostics and goal continuation after completion remain visible", async () => {
  const diagnostics: [string, Frame[], string][] = [
    ["notice", [{ type: "error", error: "目标完成状态未能保存。" }], "目标完成状态未能保存。"],
    ["turn error", [done("", { reason: "model_error" })], "失败"],
    ["not met", [{ type: "goal_progress", status: "not_met", round: 2 }], "目标未达成"],
    [
      "waiting",
      [{ type: "goal_progress", status: "met", round: 2, waiting: { sinceMs: 100, tasks: [] } }],
      "等待后台任务",
    ],
    [
      "continuation",
      [{ type: "steer_injected", text: "目标仍未完成，请继续。" }],
      "目标仍未完成，请继续。",
    ],
  ];
  for (const [, diagnostic, visible] of diagnostics) {
    const f = await mount([user("hi"), delta("报告。"), ...goalDone(), ...diagnostic]);
    if (f.find("data-process").length && !expanded(f)) await f.click("data-process");
    expect(f.ids()).toContain("goal");
    expect(f.text()).toContain(visible);
    expect(f.text()).toContain("报告。");
  }
});

// ── inner grouping ──────────────────────────────────────────────────────────

test("inside the card, adjacent tools group together and narration splits the groups", async () => {
  const f = await mount([
    user("hi"),
    ...ran("glob", "Glob"),
    ...ran("grep", "Grep"),
    delta("中间说明。"),
    ...ran("r1", "Read"),
    ...ran("r2", "Read"),
    delta("结束。"),
    done("结束。"),
  ]);
  await f.click("data-process");
  const groups = f.find("data-disclosure", "operations");
  expect(groups).toHaveLength(2);
  for (const g of groups) expect(content(g)).toContain("已处理 2 条命令");
  const text = f.text();
  expect(text.indexOf("中间说明。")).toBeGreaterThan(0);
  expect(groups.map((g) => props(g)["aria-expanded"])).toEqual([false, true]);
  await f.click("data-disclosure", "operations");
  expect(f.ids()).toEqual([
    "request",
    "glob",
    "grep",
    "run:agentMessage:0",
    "r1",
    "r2",
    "run:agentMessage:1",
  ]);
});

test("granted approvals and the to-do list leave one process, with only its newest group open", async () => {
  const gate = (decision: string, id: string): Frame[] => [
    {
      type: "approval_requested",
      requestId: "gate-" + id,
      toolName: "Bash",
      toolCallId: id,
      action: "跑测试",
    },
    {
      type: "approval_resolved",
      requestId: "gate-" + id,
      decision,
      decidedBy: { kind: "user", surface: "desktop" },
    } as Frame,
  ];
  const f = await mount([
    user("hi"),
    ...ran("a", "Read"),
    ...ran("b", "Grep"),
    { type: "task_update", tasks: [{ id: "1", subject: "盘点", status: "in_progress" }] } as Frame,
    delta("继续。"),
    ...ran("c", "Read"),
    call("d", "Bash", { command: "test" }),
    ...gate("approved", "d"),
    reply("d", "Bash"),
    call("e", "Bash", { command: "lint" }),
    ...gate("approved", "e"),
    reply("e", "Bash"),
  ]);
  // One frame: neither the list nor the granted approval cuts it in two.
  expect(f.find("data-process")).toHaveLength(1);
  const groups = f.find("data-disclosure", "operations");
  expect(groups.map((g) => [content(g).slice(0, 9), props(g)["aria-expanded"]])).toEqual([
    ["已处理 2 条命令", false],
    ["已处理 3 条命令", true],
  ]);
  // Any number of approvals takes one row; its details are a click away.
  expect(f.find("data-approval-granted")).toHaveLength(0);
  expect(content(f.find("data-disclosure", "approvals")[0])).toBe("已批准 2 项");
  await f.click("data-disclosure", "approvals");
  expect(f.find("data-approval-granted").map(content)).toEqual([
    "已批准 · Bash · 跑测试",
    "已批准 · Bash · 跑测试",
  ]);
  // The to-do list keeps its own place, open while the turn runs.
  expect(props(f.find("data-disclosure", "todoList")[0])["aria-expanded"]).toBe(true);
  expect(f.text()).toContain("盘点");
  await f.click("data-process");
  expect(f.ids()).toEqual(["request", "run:todoList"]);
  expect(f.find("data-approval-granted")).toHaveLength(0);
  // A refusal explains why the work changed course, so it stays in view.
  const refused = await mount([
    user("hi"),
    call("d", "Bash", { command: "test" }),
    ...gate("denied", "d"),
    reply("d", "Bash", "denied", { isError: true }),
    done("换个办法。"),
  ]);
  expect(expanded(refused)).toBe(false);
  expect(refused.text()).toContain("跑测试");
});

test("a finished to-do list folds to its count above the answer; an empty one shows nothing", async () => {
  const list = (status: string) => [{ id: "1", subject: "盘点", status }];
  const turn = (last: object) => [
    user("hi"),
    { type: "task_update", tasks: list("in_progress") } as Frame,
    ...ran("a", "Read"),
    last as Frame,
    delta("结论。"),
    done("结论。"),
  ];
  const f = await mount(turn({ type: "task_update", tasks: [], finished: list("completed") }));
  expect(f.ids()).toEqual(["request", "run:todoList", "run:agentMessage:0"]);
  const row = f.find("data-disclosure", "todoList")[0];
  expect(props(row)["aria-expanded"]).toBe(false);
  expect(content(row)).toContain("1/1");
  await f.click("data-disclosure", "todoList");
  expect(f.text()).toContain("盘点");
  const cleared = await mount(turn({ type: "task_update", tasks: [] }));
  expect(cleared.ids()).toEqual(["request", "run:agentMessage:0"]);
});

test("a tools-first live process keeps its header node when the first tool becomes a group", async () => {
  const frames: Frame[] = [user("Inspect the files"), ...ran("read", "Read")];
  const f = await mount(frames);
  const header = f.find("data-process")[0];
  expect(expanded(f)).toBe(true);
  expect(f.find("data-disclosure", "operations")).toHaveLength(0);
  const second = project([...frames, call("grep", "Grep")]).open.turns[0]!.items!.at(-1)!;
  await act(async () => f.send("session-v2/item/started", { item: second }));
  expect(f.find("data-process")[0] === header).toBe(true);
  expect(expanded(f)).toBe(true);
  expect(content(f.find("data-disclosure", "operations")[0])).toContain("已处理 2 条命令");
});

test("a completed turn is folded with the whole-turn duration", async () => {
  const f = await mount([
    { ...user("run"), timestamp: 100_000 },
    call("bash", "Bash", { command: "make" }, 101_000),
    { ...reply("bash", "Bash"), timestamp: 102_000 },
    delta("done"),
    done("done", { completedAt: 103_000 }),
  ]);
  expect(props(f.find("data-turn-id", "run")[0])["data-turn-status"]).toBe("completed");
  expect(expanded(f)).toBe(false);
  expect(content(f.find("data-process-time")[0])).toBe("已处理 3s");
});

test("a real new user turn folds the prior completed turn while the new one is live", async () => {
  const f = await mount([
    user("first task"),
    ...ran("bash", "Bash"),
    done("done"),
    ...later([user("second task", "next"), call("read", "Read")]),
  ]);
  expect(f.find("data-turn-id")).toHaveLength(2);
  expect(expanded(f, "run")).toBe(false);
  expect(expanded(f, "second")).toBe(true);
  expect(content(f.find("data-process", "second")[0])).toContain("处理中");
});

// ── activity labels ─────────────────────────────────────────────────────────

test("DIFFERS: the closed live process names the latest tool, but not from its arguments", async () => {
  const f = await mount([
    user("hi"),
    ...ran("read", "Read", { file_path: "/repo/src/index.ts" }),
    ...ran("grep", "Grep", { pattern: "runner.permission" }),
  ]);
  // Open, the rows name each step, so the header stays still.
  expect(content(f.find("data-process")[0])).toBe("处理中");
  await f.click("data-process");
  const label = content(f.find("data-process")[0]);
  // Old: "已搜索 runner.permission" (parsed from args). New: type + tool name.
  expect(label).toContain("搜索");
  expect(label).toContain("Grep");
  expect(label).not.toContain("runner.permission");
});

test("the tool group label shows the latest concrete command", async () => {
  const f = await mount([
    user("hi"),
    ...ran("read", "Read", { file_path: "/repo/src/index.ts" }),
    ...ran("bash", "Bash", { command: "bun test streamGroups.test.ts" }),
  ]);
  // Closed, the label names the command it hides.
  await f.click("data-disclosure", "operations");
  const label = content(f.find("data-disclosure", "operations")[0]);
  expect(label).toContain("已处理 2 条命令");
  expect(label).toContain("bun test streamGroups.test.ts");
});

// ── turn process duration ───────────────────────────────────────────────────

test("the process duration spans the whole turn, not the near-zero tool span", async () => {
  const f = await mount([
    { ...user("帮我查一下"), timestamp: 100_000 },
    call("skill", "Skill", {}, 105_000),
    { ...reply("skill", "Skill"), timestamp: 105_000 },
    delta("查完了。"),
    done("查完了。", { completedAt: 108_000 }),
  ]);
  expect(content(f.find("data-process-time")[0])).toBe("已处理 8s");
});

// ── live sub-agent updates (old reconcileStreamItems) ───────────────────────

for (const settled of [false, true])
  test(`a child tool result appears while the agent is ${settled ? "completed" : "running"}`, async () => {
    const child = (frame: Frame): Frame => ({ ...frame, agentId: "a1" });
    const frames: Frame[] = [
      user("hi"),
      { type: "agent_start", agentId: "a1", name: "sub", description: "sub" },
      child(call("t0", "Read")),
      ...(settled
        ? [{ type: "agent_end", agentId: "a1", text: "", status: "completed" } as Frame]
        : []),
    ];
    const f = await mount(frames);
    await f.click("data-disclosure", "subAgent");
    const agentNode = f.find("data-item-id", "a1")[0];
    const toolItem = project([...frames, child(reply("t0", "Read", "child file contents"))])
      .children("run", "a1")
      .find((i) => i.itemId === "a1:t0");
    await act(async () => f.send("session-v2/item/completed", { item: toolItem }));
    expect(f.find("data-item-id", "a1")[0] === agentNode).toBe(true);
    await f.click("data-disclosure", "fileRead");
    expect(props(f.find("data-item-id", "a1:t0")[0])["data-state"]).toBe("completed");
    expect(f.text()).toContain("child file contents");
  });
