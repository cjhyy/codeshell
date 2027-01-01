// Scenarios moved from renderer/types.test.ts (old applyStreamEvent fold).
// Each test feeds the equivalent raw stream frames through the real journal
// redaction, item fold and SessionClient, then checks the rendered chat.
// The mapping of every old test lives in
// docs/todo/session-v2-step6-test-migration/types.test.md.
import { test, expect, afterEach } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import {
  fixture,
  user,
  delta,
  tool,
  result,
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
  /** Rendered items in DOM order as [type, id, state]. */
  const rows = () =>
    find("data-item-type").map((x) => [
      props(x)["data-item-type"],
      props(x)["data-item-id"],
      props(x)["data-state"],
    ]);
  const item = (id: string) => {
    const node = find("data-item-id", id)[0];
    if (!node) throw Error("No item " + id + " in " + content(el));
    return { node, text: content(node), state: props(node)["data-state"] as string };
  };
  return { ...f, el, text: () => content(el), find, click, rows, item };
}

const agent = (agentId = "A"): Frame => ({
  type: "agent_start",
  agentId,
  name: "Sub",
  description: "doing work",
});
const child = (event: Frame, agentId = "A"): Frame => ({ ...event, agentId });
const thinking = (text: string): Frame => ({ type: "thinking_delta", text });
const request = (messageId?: string): Frame => ({
  type: "stream_request_start",
  turnNumber: 1,
  ...(messageId ? { messageId } : {}),
});
const undo = (messageId: string): Frame => ({ type: "tombstone", messageId });
const reply = (text: string, messageId?: string): Frame => ({
  type: "assistant_message",
  ...(messageId ? { messageId } : {}),
  message: { role: "assistant", content: text },
});
const named = (id: string, toolName: string, presentation: string, args: object = {}): Frame => ({
  type: "tool_use_start",
  toolCall: { id, toolName, presentation, args },
});
const settle = (id: string, toolName: string, text: string): Frame => ({
  type: "tool_result",
  result: { id, toolName, result: text },
});
const reasoningStates = (f: Awaited<ReturnType<typeof mount>>) =>
  f.rows().flatMap(([type, , state]) => (type === "reasoning" ? [state] : []));

// ── steer / stop ─────────────────────────────────────────────────────

test("a steer adds one labelled user bubble inside the running turn without ending it", async () => {
  const f = await mount([
    user("开始"),
    request("r"),
    delta("正在看首页"),
    { type: "steer_injected", text: "顺便也看看收藏页" },
  ]);
  expect(f.find("data-turn-id")).toHaveLength(1);
  expect(f.find("data-turn-status", "inProgress")).toHaveLength(1);
  const users = f.find("data-item-type", "userMessage");
  expect(users).toHaveLength(2);
  expect(content(users[1])).toContain("插话");
  expect(content(users[1])).toContain("顺便也看看收藏页");
  // The pre-steer text is still shown; the steer only adds a bubble after it.
  expect(f.text().indexOf("正在看首页")).toBeLessThan(f.text().indexOf("顺便也看看收藏页"));
});

test("a repeated stop shows one terminal row with reason and elapsed, and the next turn streams", async () => {
  const stop = done("", { reason: "aborted_streaming", durationMs: 18_000 });
  const f = await mount([
    user("first"),
    request("a"),
    delta("draft"),
    stop,
    { ...stop, durationMs: 20_000 },
    ...[user("second", "next"), request("b"), delta("fresh")].map((e) => ({
      ...e,
      runId: "second",
    })),
  ]);
  expect(f.find("data-terminal")).toHaveLength(1);
  const footer = content(f.find("data-terminal", "interrupted")[0]);
  expect(footer).toContain("已停止");
  expect(footer).toContain("18s");
  const [first, second] = f.find("data-turn-id");
  expect(props(first)["data-turn-status"]).toBe("interrupted");
  expect(all(first).some((n) => props(n)["data-message-state"] === "streaming")).toBe(false);
  expect(props(second)["data-turn-status"]).toBe("inProgress");
  expect(all(second).filter((n) => props(n)["data-message-state"] === "streaming")).toHaveLength(1);
  expect(content(second)).toContain("fresh");
});

// ── goal markers ─────────────────────────────────────────────────────

test("an approaching-limit marker shows the remaining turns", async () => {
  const f = await mount([
    user("input"),
    { type: "goal_progress", status: "approaching_limit", round: 0, turnsRemaining: 2 },
  ]);
  expect(f.find("data-item-type", "goal")).toHaveLength(1);
  expect(f.text()).toContain("目标接近轮次上限 · 还剩 2 轮");
});

test.each(["met", "exhausted"] as const)(
  "%s prunes the same goal's approaching-limit marker",
  async (status) => {
    const mark = (s: string, round: number): Frame => ({
      type: "goal_progress",
      goalId: "g",
      revision: 1,
      status: s,
      round,
      turnsRemaining: 2,
    });
    const f = await mount([user("input"), mark("approaching_limit", 0), mark(status, 5)]);
    expect(f.text()).not.toContain("目标接近");
    expect(f.text()).toContain(status === "met" ? "目标已达成" : "已达上限");
  },
);

test("not_met keeps the stop-block approaching-limit marker alongside its own round", async () => {
  const f = await mount([
    user("input"),
    {
      type: "goal_progress",
      goalId: "g",
      revision: 1,
      status: "approaching_limit",
      round: 0,
      stopBlocksRemaining: 2,
      nearest: "stopBlocks",
    },
    { type: "goal_progress", goalId: "g", revision: 1, status: "not_met", round: 1, gaps: "还差" },
  ]);
  expect(f.text().split("目标接近续跑上限")).toHaveLength(2);
  expect(f.text()).toContain("还剩 2 次");
  expect(f.text()).toContain("目标未达成 · 第 1 轮");
  expect(f.text()).toContain("还差");
});

test("each goal_progress event is one marker, so not_met markers count the re-prompt rounds", async () => {
  const f = await mount([
    user("input"),
    { type: "goal_progress", status: "not_met", round: 1, gaps: "缺测试" },
    { type: "goal_progress", status: "not_met", round: 2, gaps: "缺类型" },
    { type: "goal_progress", status: "met", round: 3 },
  ]);
  expect(f.find("data-item-type", "goal")).toHaveLength(3);
  expect(f.text().split("目标未达成")).toHaveLength(3);
  expect(f.text()).toContain("目标已达成 · 共 3 轮");
  for (const gap of ["缺测试", "缺类型"]) expect(f.text()).toContain(gap);
});

// ── tool cards ───────────────────────────────────────────────────────

test("external-runtime command cards stay interleaved with the live text segments", async () => {
  const command = (id: string, cmd: string): Frame =>
    named(id, "commandExecution", "commandExecution", { command: cmd });
  const f = await mount([
    user("检查"),
    request("assistant-first"),
    delta("先检查文件。"),
    command("command-1", "rg foo"),
    settle("command-1", "commandExecution", "found"),
    delta("再检查调用方。"),
    command("command-2", "rg bar"),
    settle("command-2", "commandExecution", "found"),
    delta("结论。"),
    done(""),
  ]);
  // Every segment is visible; the commands between them fold.
  expect(f.text()).toMatch(/先检查文件。.*执行 1 条命令.*再检查调用方。.*执行 1 条命令.*结论。/s);
  await f.click("data-process");
  await f.click("data-process", undefined, 1);
  expect(f.rows().map(([type]) => type)).toEqual([
    "userMessage",
    "agentMessage",
    "commandExecution",
    "agentMessage",
    "commandExecution",
    "agentMessage",
  ]);
  expect(f.rows().every(([, , state]) => state === "completed")).toBe(true);
  expect(f.find("data-message-state", "streaming")).toHaveLength(0);
  const text = f.text();
  expect(text.indexOf("先检查文件。")).toBeLessThan(text.indexOf("rg foo"));
  expect(text.indexOf("rg foo")).toBeLessThan(text.indexOf("再检查调用方。"));
  expect(text.indexOf("再检查调用方。")).toBeLessThan(text.indexOf("rg bar"));
  expect(text.indexOf("rg bar")).toBeLessThan(text.indexOf("结论。"));
});

test("a completed turn marks a tool whose result never arrived as unfinished, not running", async () => {
  const f = await mount([
    user("read"),
    request(),
    named("orphan", "Read", "fileRead", { file: "x" }),
    done("", { durationMs: 1000 }),
  ]);
  await f.click("data-process");
  const orphan = f.item("orphan");
  expect(orphan.state).toBe("failed");
  expect(orphan.text).toContain("未完成");
});

test("a turn ended by prompt_too_long folds its tool cards under one terminal header", async () => {
  const f = await mount([
    user("input"),
    delta("partial"),
    tool("lost"),
    done("", { reason: "prompt_too_long", durationMs: 5000 }),
  ]);
  expect(f.text()).toContain("partial");
  expect(f.find("data-item-id", "lost")).toHaveLength(0);
  await f.click("data-process");
  expect(f.find("data-item-id", "lost")).toHaveLength(1);
  expect(f.find("data-terminal")).toHaveLength(1);
});

test("a turn snapshot shows the edited file with its added and removed line counts", async () => {
  const f = await mount([
    user("edit a.ts"),
    named("t1", "Edit", "fileChange", { file_path: "a.ts", old_string: "x", new_string: "y\nz" }),
    settle("t1", "Edit", "ok"),
    {
      type: "turn_diff",
      turnId: "run",
      cwd: "workspace",
      complete: true,
      omissions: [],
      files: [
        {
          path: "a.ts",
          status: "modified",
          added: 2,
          removed: 1,
          diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-x\n+y\n+z",
        },
      ],
    },
    done("edited"),
  ]);
  const card = f.find("data-item-type", "fileChange").find((n) => content(n).includes("本轮改动"));
  expect(card).toBeDefined();
  const file = all(card).find((n) => props(n)["data-file"] === "a.ts");
  expect(content(file)).toContain("+2");
  expect(content(file)).toContain("−1");
});

// ── sub-agents ───────────────────────────────────────────────────────

test("child events stay on their own cards after the parent starts a tool", async () => {
  const f = await mount([
    user("main"),
    agent("A"),
    request(),
    agent("B"),
    agent("C"),
    named("parent-tool", "Bash", "commandExecution", {}),
    child(delta("first child"), "A"),
    child(delta("second child"), "B"),
    child(delta("third child"), "C"),
    child(named("child-tool", "Read", "fileRead", {}), "B"),
    {
      type: "tool_use_args_delta",
      agentId: "B",
      toolCallId: "child-tool",
      args: { file: "child.ts" },
    },
    child(settle("child-tool", "Read", "child file contents"), "B"),
    { type: "agent_end", agentId: "B" },
    delta("parent continues"),
  ]);
  expect(f.find("data-item-type", "subAgent")).toHaveLength(3);
  expect(f.item("B").state).toBe("completed");
  expect(f.item("A").state).toBe("inProgress");
  expect(f.item("C").state).toBe("inProgress");
  for (const id of ["A", "B", "C"])
    await f.click("data-disclosure", "subAgent", ["A", "B", "C"].indexOf(id));
  expect(f.item("A").text).toContain("first child");
  expect(f.item("A").text).not.toContain("second child");
  expect(f.item("C").text).toContain("third child");
  expect(f.find("data-item-id", "C:child-tool")).toHaveLength(0);
  const nested = f.item("B:child-tool");
  expect(nested.state).toBe("completed");
  await act(async () => {
    const d = all(nested.node).find((n) => props(n)["data-disclosure"] === "fileRead");
    props(d).onClick({ currentTarget: d, stopPropagation() {} });
  });
  expect(f.item("B:child-tool").text).toContain("child.ts");
  expect(f.item("B:child-tool").text).toContain("child file contents");
  expect(f.item("B").text).toContain("second child");
  // The parent's reply is a top-level message, not on any card.
  const top = f.find("data-item-type", "agentMessage").filter((n) => !props(n)["data-parent-id"]);
  expect(top.map(content).join("")).toContain("parent continues");
  for (const id of ["A", "B", "C"]) expect(f.item(id).text).not.toContain("parent continues");
});

test("a child error stays on the child card while the parent reasoning and reply keep streaming", async () => {
  const f = await mount([
    user("main"),
    request(),
    delta("parent"),
    thinking("working"),
    agent("A"),
    child({ type: "error", error: "child failed" }),
    thinking(" still"),
    delta(" continues"),
    { type: "agent_end", agentId: "A", error: "child failed" },
  ]);
  // One reasoning row for the parent, closed by the answer text that followed.
  expect(reasoningStates(f)).toEqual(["completed"]);
  const heading = all(f.el).find((x) => props(x).className === "cs-thinking-heading");
  await act(async () => props(heading).onClick());
  expect(f.text()).toContain("working still");
  const top = f.find("data-item-type", "agentMessage").filter((n) => !props(n)["data-parent-id"]);
  expect(top.map(content).join("")).toContain("parent continues");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
  expect(f.item("A").state).toBe("failed");
  expect(f.item("A").text).toContain("child failed");
  // No top-level error notice for the child's failure.
  expect(
    f.find("data-item-type", "notice").filter((n) => !props(n)["data-parent-id"]),
  ).toHaveLength(0);
});

test("interleaved deltas of two agents keep their texts separate", async () => {
  const f = await mount([
    user("main"),
    request(),
    agent("A"),
    agent("B"),
    child(delta("aaa"), "A"),
    child(delta("bbb"), "B"),
    child(delta("AAA"), "A"),
  ]);
  await f.click("data-disclosure", "subAgent");
  await f.click("data-disclosure", "subAgent", 1);
  expect(f.item("A").text).toContain("aaaAAA");
  expect(f.item("A").text).not.toContain("bbb");
  expect(f.item("B").text).toContain("bbb");
  expect(f.item("B").text).not.toContain("AAA");
});

test("a clean turn end settles a still-running foreground agent and keeps its text", async () => {
  const f = await mount([
    user("main"),
    request(),
    agent("A"),
    child(delta("partial")),
    done("", { durationMs: 1000 }),
  ]);
  expect(f.item("A").state).toBe("completed");
  await f.click("data-disclosure", "subAgent");
  expect(f.item("A").text).toContain("partial");
  expect(f.find("data-message-state", "streaming")).toHaveLength(0);
});

test("a backgrounded agent stays running after a clean turn end", async () => {
  const f = await mount([
    user("main"),
    request(),
    agent("A"),
    { type: "agent_backgrounded", agentId: "A", name: "Sub", description: "doing work" },
    done(""),
  ]);
  expect(f.item("A").state).toBe("inProgress");
  expect(f.item("A").text).toContain("后台运行");
});

test("after an orphaned agent and a clean end, the next turn's text streams into its own reply", async () => {
  const f = await mount([
    user("first"),
    request(),
    agent("A"),
    child(delta("partial")),
    done(""),
    ...[user("second", "next"), request(), delta("main")].map((e) => ({ ...e, runId: "second" })),
  ]);
  const second = f.find("data-turn-id", "second")[0];
  expect(content(second)).toContain("main");
  expect(content(second)).not.toContain("partial");
  expect(all(second).filter((n) => props(n)["data-message-state"] === "streaming")).toHaveLength(1);
  expect(content(f.find("data-turn-id", "run")[0])).not.toContain("main");
});

test("ten thousand child deltas stay on the card and leave the parent reply alone", async () => {
  const frames: Frame[] = [user("main"), request(), delta("parent text"), agent("A")];
  for (let i = 0; i < 10_000; i++) frames.push(child(delta("x")));
  const f = await mount(frames);
  const top = f.find("data-item-type", "agentMessage").filter((n) => !props(n)["data-parent-id"]);
  expect(top).toHaveLength(1);
  expect(content(top[0])).toContain("parent text");
  expect(content(top[0])).not.toContain("xx");
  await f.click("data-disclosure", "subAgent");
  expect(f.item("A").text).toContain("x".repeat(10_000));
});

test("agent_end without text keeps the streamed child text as its result", async () => {
  const f = await mount([
    user("main"),
    request(),
    agent("A"),
    child(delta("tail")),
    { type: "agent_end", agentId: "A" },
  ]);
  expect(f.item("A").state).toBe("completed");
  await f.click("data-disclosure", "subAgent");
  expect(f.item("A").text).toContain("tail");
});

test("a second agent_end cannot turn a timed-out agent into a success", async () => {
  const f = await mount([
    user("main"),
    request(),
    agent("A"),
    { type: "agent_end", agentId: "A", error: "Sub-agent timed out after 300000ms" },
    { type: "agent_end", agentId: "A", text: "partial output" },
  ]);
  expect(f.item("A").state).toBe("failed");
  expect(f.item("A").text).toContain("Sub-agent timed out after 300000ms");
  await f.click("data-disclosure", "subAgent");
  expect(f.item("A").text).not.toContain("partial output");
});

test("main deltas accumulate into one streaming reply", async () => {
  const f = await mount([user("main"), request(), delta("abc"), delta("def")]);
  expect(f.find("data-item-type", "agentMessage")).toHaveLength(1);
  expect(f.text()).toContain("abcdef");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
});

test("a top-level turn end seals every unfinished reply segment", async () => {
  const f = await mount([
    user("main"),
    request("a1"),
    delta("first"),
    tool("t"),
    result("t", "ok"),
    request("a2"),
    delta("second"),
    done(""),
  ]);
  await f.click("data-process");
  expect(f.find("data-item-type", "agentMessage")).toHaveLength(2);
  expect(f.find("data-message-state", "streaming")).toHaveLength(0);
  expect(f.find("data-message-state", "done")).toHaveLength(2);
  expect(f.find("data-turn-status", "completed")).toHaveLength(1);
});

// ── fallback / tombstones ────────────────────────────────────────────

test("a whole message for a tombstoned request replaces the revoked partial text", async () => {
  const f = await mount([
    user("main"),
    request("m1"),
    delta("partial"),
    undo("m1"),
    reply("final", "m1"),
  ]);
  expect(f.text()).not.toContain("partial");
  expect(f.text().split("final")).toHaveLength(2);
  expect(f.find("data-message-state", "done")).toHaveLength(1);
});

test("a child's whole message never writes into the main streaming reply", async () => {
  const f = await mount([
    user("main"),
    request("m3"),
    delta("main partial"),
    { ...reply("child final", "m3"), agentId: "A" },
  ]);
  const top = f.find("data-item-type", "agentMessage").filter((n) => !props(n)["data-parent-id"]);
  expect(top).toHaveLength(1);
  expect(content(top[0])).toContain("main partial");
  expect(content(top[0])).not.toContain("child final");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
});

test("a fallback tombstone clears its reasoning and text but keeps a child card started meanwhile", async () => {
  const f = await mount([
    user("main"),
    request("failed-model"),
    thinking("failed reasoning"),
    delta("failed partial"),
    { type: "agent_start", agentId: "child-after-thinking", description: "child" },
    undo("failed-model"),
    request("failed-model"),
    thinking("complete replacement reasoning"),
    delta("replacement answer"),
    reply("replacement answer", "failed-model"),
  ]);
  expect(f.find("data-item-type", "reasoning")).toHaveLength(1);
  const heading = all(f.el).find((x) => props(x).className === "cs-thinking-heading");
  await act(async () => props(heading).onClick());
  expect(f.text()).toContain("complete replacement reasoning");
  expect(f.text()).not.toContain("failed reasoning");
  expect(f.text()).not.toContain("failed partial");
  expect(f.find("data-item-type", "agentMessage")).toHaveLength(1);
  expect(f.text().split("replacement answer")).toHaveLength(2);
  expect(f.find("data-item-id", "child-after-thinking")).toHaveLength(1);
});

test("tombstoning an older request keeps the current request's live reasoning", async () => {
  const f = await mount([
    user("main"),
    request("old"),
    delta("old answer"),
    request("current"),
    thinking("current reasoning"),
    undo("old"),
  ]);
  expect(reasoningStates(f)).toEqual(["inProgress"]);
  expect(f.text()).toContain("正在思考");
  expect(f.text()).toContain("old answer");
});

test("a tombstone after a tool-first request removes the reasoning and keeps the tool card", async () => {
  const f = await mount([
    user("main"),
    request("tool-first"),
    thinking("failed tool-first reasoning"),
    named("read-tool", "Read", "fileRead", {}),
    undo("tool-first"),
  ]);
  await f.click("data-process");
  expect(f.find("data-item-type", "reasoning")).toHaveLength(0);
  expect(f.find("data-item-id", "read-tool")).toHaveLength(1);
  expect(f.find("data-message-state", "streaming")).toHaveLength(0);
});

test("a child's replacement shows before agent_end, then the terminal text stays after a late tombstone", async () => {
  const f = await mount([
    user("main"),
    agent("A"),
    child(request("same-request")),
    child(delta("failed partial")),
    child(undo("same-request")),
    child(request("same-request")),
    child(delta("replacement")),
    child(reply("replacement", "same-request")),
    { type: "agent_end", agentId: "A", text: "canonical final" },
    child(undo("same-request")),
  ]);
  expect(f.item("A").state).toBe("completed");
  await f.click("data-disclosure", "subAgent");
  const card = f.item("A").text;
  expect(card).toContain("canonical final");
  expect(card).toContain("replacement");
  expect(card).not.toContain("failed partial");
});

test("a background child's tombstone after the parent completes revokes only its current request", async () => {
  const f = await mount([
    user("main"),
    request(),
    agent("A"),
    { type: "agent_backgrounded", agentId: "A" },
    child(delta("completed prefix\n")),
    child({ type: "stream_request_start", turnNumber: 2, messageId: "failed" }),
    child(delta("revoked partial")),
    done(""),
    child(undo("failed")),
  ]);
  expect(f.item("A").state).toBe("inProgress");
  expect(f.item("A").text).toContain("后台运行");
  await f.click("data-disclosure", "subAgent");
  expect(f.item("A").text).toContain("completed prefix");
  expect(f.item("A").text).not.toContain("revoked partial");
});

test("unknown, older and foreign tombstones and id-less request starts never discard child text", async () => {
  const f = await mount([
    user("main"),
    agent("A"),
    child({ type: "stream_request_start", turnNumber: 2, messageId: "current" }),
    child(delta("current text")),
    child(undo("older")),
    child(undo("current"), "unknown"),
    child({ type: "stream_request_start", turnNumber: 3 }),
    child(delta(" legacy")),
    child(undo("current")),
  ]);
  await f.click("data-disclosure", "subAgent");
  expect(f.item("A").text).toContain("current text");
  expect(f.item("A").text).toContain("legacy");
});

// ── background completions ───────────────────────────────────────────

test.each([
  [
    {
      name: "video generation",
      description: "Video generated: /p/.code-shell/generated_videos/1.mp4",
      status: "completed",
      finalText: "Video saved to /p/.code-shell/generated_videos/1.mp4",
    },
    "completed",
    ["video generation", "Video saved to /p/.code-shell/generated_videos/1.mp4"],
  ],
  [
    {
      name: "video generation",
      description: "Video generation failed",
      status: "failed",
      error: "content policy",
    },
    "failed",
    ["content policy"],
  ],
  [
    {
      name: "DriveAgent",
      description: "DriveAgent(codex): long edit",
      status: "cancelled",
      error: "DriveAgent job cc-1 cancelled by DriveAgentJobs.",
    },
    "failed",
    ["DriveAgent", "已停止"],
  ],
] as const)(
  "a background completion without workKind shows its outcome on one card %#",
  async (fields, state, labels) => {
    const f = await mount([
      user("input"),
      { type: "background_agent_completed", agentId: "work-1", enqueuedAt: 1, ...fields },
    ]);
    expect(f.find("data-item-type", "subAgent")).toHaveLength(1);
    expect(f.item("work-1").state).toBe(state);
    for (const label of labels) expect(f.text()).toContain(label);
    if (fields.status === "cancelled") expect(f.text()).not.toContain("失败");
  },
);

// ── usage ────────────────────────────────────────────────────────────

test.each([
  [{ promptTokens: 120_000, cacheReadTokens: 90_000, cacheCreationTokens: 10_000 }, 1],
  [undefined, 0],
] as const)(
  "a completed turn reports its token usage only when it consumed some",
  async (usage, n) => {
    const f = await mount([user("input"), done("reply", usage ? { usage } : {})]);
    expect(f.find("data-message-kind", "turn-usage")).toHaveLength(n);
  },
);

// ── thinking rows ────────────────────────────────────────────────────

test("an earlier request's reasoning is sealed by the next request and stays sealed", async () => {
  const frames = [
    user("main"),
    request(),
    thinking("step one"),
    named("t1", "Bash", "commandExecution", {}),
    settle("t1", "Bash", "ok"),
    request(),
    thinking("step two"),
  ];
  const mid = await mount(frames);
  await mid.click("data-process");
  expect(reasoningStates(mid)).toEqual(["completed", "inProgress"]);
  const end = await mount([...frames, done("")]);
  await end.click("data-process");
  expect(reasoningStates(end)).toEqual(["completed", "completed"]);
});

test.each(["text", "tool"] as const)("%s after reasoning ends that reasoning", async (next) => {
  const f = await mount([
    user("main"),
    request(),
    thinking("plan"),
    next === "text" ? delta("answer") : named("t1", "Bash", "commandExecution", {}),
  ]);
  if (next === "tool") await f.click("data-process");
  expect(reasoningStates(f)).toEqual(["completed"]);
});

test("reasoning resumed after a tool without a new request opens a new live row after the tool", async () => {
  const f = await mount([
    user("main"),
    request(),
    thinking("first"),
    named("t1", "Bash", "commandExecution", {}),
    settle("t1", "Bash", "ok"),
    thinking("second"),
  ]);
  await f.click("data-process");
  expect(f.rows().map(([type, , state]) => type + ":" + state)).toEqual([
    "userMessage:completed",
    "reasoning:completed",
    "commandExecution:completed",
    "reasoning:inProgress",
  ]);
});
