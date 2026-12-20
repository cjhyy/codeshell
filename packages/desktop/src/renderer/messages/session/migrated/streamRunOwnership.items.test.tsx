import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import { fixture, type Frame } from "../../../../../scripts/session-items-fixture";
import { SessionMessages } from "../SessionMessages";
import { formatTok } from "../../../chat/ContextRing";

// Migrated from `renderer/streamRunOwnership.test.ts`. The old local Stop
// marker has no v3 counterpart: the run's terminal frame is the stop, so each
// "after Stop" case is checked with the terminal before and after the late
// output. Usage comes only from the terminal (§13.2). Mapping:
// docs/todo/session-v2-step6-test-migration/streamRunOwnership.test.md.

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});
const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
const tree = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(tree)];
const textOf = (n: any): string =>
  n.childNodes?.length
    ? Array.from(n.childNodes).map(textOf).join("")
    : (n.nodeValue ?? n.textContent ?? "");

async function screen(frames: Frame[]) {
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
  for (const heading of tree(el).filter((n) => props(n)["data-process"] !== undefined))
    if (!props(heading)["aria-expanded"])
      await act(async () => {
        props(heading).onClick({ currentTarget: heading, stopPropagation() {} });
      });
  const turns = tree(el).filter((n) => props(n)["data-turn-id"] !== undefined);
  const turn = (id: string) => turns.find((n) => props(n)["data-turn-id"] === id);
  const rows = (id: string) =>
    tree(turn(id) ?? {})
      .filter((n) => props(n)["data-item-type"] !== undefined)
      .map((n) => [
        props(n)["data-item-type"],
        props(n)["data-state"],
        textOf(n),
        props(n)["data-item-id"],
      ]);
  const find = (key: string, value?: string) =>
    tree(el).filter((n) =>
      value === undefined ? props(n)[key] !== undefined : props(n)[key] === value,
    );
  return {
    ...f,
    el,
    find,
    text: () => textOf(el),
    turns: () => turns.map((n) => [props(n)["data-turn-id"], props(n)["data-turn-status"]]),
    turn,
    rows,
    usage: (id: string) =>
      tree(turn(id) ?? {})
        .filter((n) => props(n)["data-message-kind"] === "turn-usage")
        .map(textOf),
    streaming: () => tree(el).filter((n) => props(n)["data-message-state"] === "streaming"),
  };
}

const run = (name: string, frames: Frame[]): Frame[] =>
  frames.map((f) => ({ runId: "run-" + name, clientMessageId: "input-" + name, ...f }));
const start = (name: string): Frame[] =>
  run(name, [
    { type: "session_user_message", sessionId: "s", text: name },
    { type: "session_started", sessionId: "s", promptTokens: 0 },
    { type: "stream_request_start", turnNumber: 1, messageId: "assistant-" + name },
  ]);

const msg = (text: string): Frame => ({ type: "text_delta", text });
const think = (text: string): Frame => ({ type: "thinking_delta", text });
const req = (messageId: string, turnNumber = 2): Frame => ({
  type: "stream_request_start",
  turnNumber,
  messageId,
});
const whole = (messageId: string, content: string): Frame => ({
  type: "assistant_message",
  messageId,
  message: { role: "assistant", content },
});
const stop = (usage?: object): Frame => ({
  type: "turn_complete",
  reason: "aborted_streaming",
  ...(usage ? { usage } : {}),
});
const complete = (usage?: object): Frame => ({
  type: "turn_complete",
  reason: "completed",
  ...(usage ? { usage } : {}),
});
const readTool = (id: string): Frame => ({
  type: "tool_use_start",
  toolCall: { id, toolName: "Read", args: {} },
});
const readResult = (id: string, value: string): Frame => ({
  type: "tool_result",
  result: { id, toolName: "Read", result: value },
});
const usageUpdate = (fields: object): Frame => ({ type: "usage_update", ...fields });
// An in-run reply recorded by the Host for run-a (old `answer` constant).
const answer = (extra: object = {}): Frame => ({
  type: "session_user_message",
  sessionId: "s",
  runId: "run-a",
  clientMessageId: "choice",
  text: "answer",
  ...extra,
});
const marked = (id: string, text: string, extra: object = {}): Frame => ({
  type: "session_user_message",
  sessionId: "s",
  runId: "run-a",
  clientMessageId: id,
  text,
  withinRun: true,
  ...extra,
});
const goalSet: Frame = {
  type: "goal_set",
  goalId: "goal",
  revision: 6,
  objective: "Sign up",
  replaced: false,
};
const progress = (round: number, extra: object): Frame => ({
  type: "goal_progress",
  goalId: "goal",
  revision: 6,
  status: "not_met",
  round,
  ...extra,
});

/** Rendered rows of one turn as `type:text`, UI chrome of the reply removed. */
async function feed(frames: Frame[], id = "run-a", keep = (type: string) => type !== "goal") {
  return lines(await screen(frames), id, keep);
}
/** Rendered order; collapsed reasoning and tool bodies are read from the rendered item's row. */
function lines(s: Screen, id = "run-a", keep = (type: string) => type !== "goal") {
  const items = s.client.current!.state.visibleItems as any[];
  return s
    .rows(id)
    .filter(([type]) => keep(type))
    .map(([type, , text, itemId]) => {
      const item = items.find((i) => i.itemId === itemId);
      if (type === "reasoning") return type + ":" + item.text.text;
      if (type === "toolCall")
        return type + ":" + item.toolCallId + "=" + (item.result?.text ?? "");
      return type + ":" + clean(text);
    });
}
type Screen = Awaited<ReturnType<typeof screen>>;
function clean(text: string) {
  let out = text;
  if (out.startsWith("CodeShell")) out = out.slice("CodeShell".length);
  if (out.endsWith("复制")) out = out.slice(0, -"复制".length);
  return out;
}
const tok = (n: number) => formatTok(n);
const orders = [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const;

describe("stream run ownership", () => {
  test("the footer uses whole-run snapshots across model steps without adding them twice", async () => {
    const s = await screen([
      ...start("a"),
      ...run("a", [
        usageUpdate({ promptTokens: 1000, singleTurnPromptTokens: 1000 }),
        usageUpdate({ promptTokens: 300, singleTurnPromptTokens: 1300 }),
        req("assistant-a-step-2"),
        usageUpdate({ promptTokens: 2000, singleTurnPromptTokens: 3300 }),
        usageUpdate({ promptTokens: 2100 }),
        usageUpdate({ promptTokens: 53_300, cumulativePromptTokens: 53_300 }),
        complete({ promptTokens: 3400, cacheReadTokens: 2550, cacheCreationTokens: 120 }),
      ]),
      ...start("b"),
      ...run("b", [
        usageUpdate({ promptTokens: 42, singleTurnPromptTokens: 42 }),
        complete({ promptTokens: 42, cacheReadTokens: 10 }),
      ]),
    ]);
    const [a] = s.usage("run-a");
    expect(s.usage("run-a")).toHaveLength(1);
    for (const n of [3400, 2550, 120]) expect(a).toContain(tok(n));
    expect(a).not.toContain(tok(53_300));
    expect(s.usage("run-b")).toHaveLength(1);
    expect(s.usage("run-b")[0]).toContain(tok(42));
    expect(s.usage("run-b")[0]).toContain(tok(10));
    expect(s.usage("run-b")[0]).not.toContain("缓存写入");
  });

  test("Stop after injected guidance still updates the original run's usage", async () => {
    const s = await screen([
      ...start("a"),
      ...run("a", [
        usageUpdate({ promptTokens: 100, singleTurnPromptTokens: 100 }),
        { type: "steer_injected", id: "steer", text: "guidance", clientMessageId: undefined },
        stop({ promptTokens: 120 }),
      ]),
    ]);
    expect(s.turns()).toEqual([["run-a", "interrupted"]]);
    expect(s.rows("run-a").map(([t, , x]) => t + ":" + x)).toEqual([
      "userMessage:a",
      "userMessage:插话guidance",
    ]);
    expect(s.usage("run-a")).toHaveLength(1);
    expect(s.usage("run-a")[0]).toContain(tok(120));
  });

  for (const terminalFirst of [false, true])
    test(`stop then immediate resend keeps old usage before the new user, including late updates (terminal first ${terminalFirst})`, async () => {
      const ended = stop({ promptTokens: 108_800, cacheReadTokens: 99_800 });
      const frames = [
        ...start("a"),
        ...run("a", [msg("old partial"), ...(terminalFirst ? [ended] : [])]),
        ...start("b"),
        ...run("a", [msg(" tail"), msg(" retained"), ...(terminalFirst ? [] : [ended])]),
      ];
      let s = await screen(frames);
      expect(s.turns()).toEqual([
        ["run-a", "interrupted"],
        ["run-b", "inProgress"],
      ]);
      expect(await feed(frames)).toEqual([
        "userMessage:a",
        "agentMessage:old partial tail retained",
      ]);
      expect(s.usage("run-a")).toHaveLength(1);
      expect(s.usage("run-a")[0]).toContain(tok(108_800));
      expect(s.usage("run-b")).toEqual([]);
      s = await screen([
        ...frames,
        ...run("b", [usageUpdate({ promptTokens: 42, singleTurnPromptTokens: 42 })]),
        // A late usage reading of the old run cannot move its settled row.
        ...run("a", [usageUpdate({ promptTokens: 108_900, singleTurnPromptTokens: 108_900 })]),
        ...run("b", [complete({ promptTokens: 42, cacheReadTokens: 10 })]),
      ]);
      expect(s.usage("run-a")).toHaveLength(1);
      expect(s.usage("run-a")[0]).toContain(tok(108_800));
      expect(s.usage("run-b")).toHaveLength(1);
      expect(s.usage("run-b")[0]).toContain(tok(42));
    });

  test("late old completion does not finalize the new assistant, tool, thinking or foreground agent", async () => {
    const opened = [
      readTool("new-tool"),
      req("new-assistant"),
      think("new reasoning"),
      { type: "agent_start", agentId: "new-agent", description: "new work" } as Frame,
    ];
    const late = run("a", [complete(), { type: "error", error: "late old failure" }]);
    let s = await screen([...start("a"), ...start("b"), ...run("b", opened), ...late]);
    expect(s.turns()).toEqual([
      ["run-a", "completed"],
      ["run-b", "inProgress"],
    ]);
    expect(s.rows("run-b").map(([type, state]) => type + ":" + state)).toEqual([
      "userMessage:completed",
      "toolCall:inProgress",
      "reasoning:inProgress",
      "subAgent:inProgress",
    ]);
    expect(textOf(s.turn("run-a"))).toContain("late old failure");
    expect(textOf(s.turn("run-b"))).not.toContain("late old failure");
    // The new reply opened before the old terminal keeps streaming.
    s = await screen([
      ...start("a"),
      ...start("b"),
      ...run("b", [...opened, msg("new reply")]),
      ...late,
    ]);
    expect(s.rows("run-b").find(([type]) => type === "agentMessage")?.[1]).toBe("inProgress");
    expect(s.streaming()).toHaveLength(1);
    expect(textOf(s.streaming()[0])).toContain("new reply");
  });

  test("a new zero-usage run cannot inherit the previous run's spend", async () => {
    const s = await screen([
      ...start("a"),
      ...run("a", [
        usageUpdate({ promptTokens: 500, singleTurnPromptTokens: 500 }),
        complete({ promptTokens: 500 }),
      ]),
      ...start("b"),
      ...run("b", [stop()]),
    ]);
    expect(s.usage("run-a")).toHaveLength(1);
    expect(s.usage("run-a")[0]).toContain(tok(500));
    expect(s.usage("run-b")).toEqual([]);
  });

  test("matching client identity cannot make an older run finalize a newer run on the same user", async () => {
    const s = await screen([
      ...start("a"),
      {
        type: "session_started",
        sessionId: "s",
        promptTokens: 0,
        runId: "continuation",
        clientMessageId: "input-a",
      },
      { ...msg("continued"), runId: "continuation" },
      ...run("a", [complete()]),
    ]);
    expect(s.turns()).toEqual([
      ["run-a", "completed"],
      ["continuation", "inProgress"],
    ]);
    expect(s.streaming()).toHaveLength(1);
    expect(textOf(s.turn("continuation"))).toContain("continued");
  });
});

describe("a Goal answer given while its run is still going", () => {
  const askedMidRun = (withinRun: boolean | undefined): Frame[] => [
    ...start("a"),
    ...run("a", [
      goalSet,
      progress(47, { openQuestion: "Authorize Box?" }),
      {
        type: "session_user_message",
        sessionId: "s",
        text: "同意",
        clientMessageId: "answer-1",
        ...(withinRun === undefined ? {} : { withinRun }),
      },
      req("assistant-a-2"),
      msg("Checked Box."),
      progress(49, { waitingForUser: "Fill the Box email?" }),
      complete(),
    ]),
  ];

  for (const withinRun of [true, undefined])
    test(`the next question and round reach the Goal (withinRun ${withinRun})`, async () => {
      const s = await screen(askedMidRun(withinRun));
      expect(s.turns()).toEqual([["run-a", "completed"]]);
      const goals = s.rows("run-a").filter(([type]) => type === "goal");
      expect(goals.at(-1)![2]).toContain("49");
      expect(goals.at(-1)![2]).toContain("Fill the Box email?");
      expect(goals.at(-1)![2]).not.toContain("Authorize Box?");
    });

  test("the answer stays inside its run, before the run's later output", async () => {
    const rows = await feed(askedMidRun(true));
    expect(rows).toEqual([
      "userMessage:a",
      "userMessage:本轮答复同意",
      "agentMessage:Checked Box.",
    ]);
  });
});

describe("answers within a running Goal", () => {
  for (const named of [true, false])
    test(`the same stream continues below the answer (client id ${named})`, async () => {
      const frames = (rest: Frame[]) =>
        rest.map((f) => ({
          runId: "run-a",
          ...(named ? { clientMessageId: "input-a" } : {}),
          ...f,
        }));
      const all = [
        {
          type: "session_user_message",
          sessionId: "s",
          runId: "run-a",
          clientMessageId: "input-a",
          text: "a",
        },
        ...frames([
          { type: "session_started", sessionId: "s", promptTokens: 0 },
          { type: "stream_request_start", turnNumber: 1 },
          msg("before"),
          think("old"),
          usageUpdate({ promptTokens: 42, singleTurnPromptTokens: 42 }),
        ]),
        answer(),
        ...frames([think("next"), msg("after")]),
        answer(),
        ...frames([
          msg("!"),
          readTool("t"),
          readResult("t", "read"),
          msg("result"),
          complete({ promptTokens: 42 }),
        ]),
      ] as Frame[];
      const s = await screen(all);
      expect(s.turns()).toEqual([["run-a", "completed"]]);
      expect(lines(s)).toEqual([
        "userMessage:a",
        "agentMessage:before",
        "reasoning:old",
        "userMessage:answer",
        "reasoning:next",
        "agentMessage:after!",
        "toolCall:t=read",
        "agentMessage:result",
      ]);
      expect(s.usage("run-a")).toHaveLength(1);
      expect(s.usage("run-a")[0]).toContain(tok(42));
      expect(s.streaming()).toHaveLength(0);
    });

  // Old "Stop" was a local marker. In v3 the only stop is the run's terminal,
  // which can arrive before (terminal first) or after the late output.

  for (const [resend, terminalFirst] of orders)
    test(`the first text after an answer can arrive after Stop (resend ${resend}, terminal first ${terminalFirst})`, async () => {
      const frames = [
        ...start("a"),
        ...run("a", [msg("question")]),
        answer(),
        ...run("a", terminalFirst ? [stop()] : []),
        ...(resend ? start("b") : []),
        ...run("a", [msg("late"), msg(" reply"), ...(terminalFirst ? [] : [stop()])]),
      ];
      const s = await screen(frames);
      expect(lines(s)).toEqual([
        "userMessage:a",
        "agentMessage:question",
        "userMessage:answer",
        "agentMessage:late reply",
      ]);
      expect(s.turns()).toEqual([
        ["run-a", "interrupted"],
        ...(resend ? [["run-b", "inProgress"]] : []),
      ]);
      expect(s.find("data-terminal", "interrupted")).toHaveLength(1);
    });

  for (const [late, terminalFirst] of orders)
    test(`a tool splits late Goal text before Stop (late tool ${late}, terminal first ${terminalFirst})`, async () => {
      const frames = [
        ...start("a"),
        ...run("a", [msg("question")]),
        answer(),
        ...run("a", [msg("checking"), ...(late ? [] : [readTool("old-tool")])]),
        ...run("a", terminalFirst ? [stop()] : []),
        ...start("b"),
        ...run("a", [
          ...(late ? [readTool("old-tool")] : []),
          readResult("old-tool", "read"),
          ...(late ? [think("check"), think("ed")] : []),
          msg("late"),
          msg(" reply"),
          ...(terminalFirst ? [] : [stop()]),
        ]),
        ...run("b", [msg("new")]),
      ];
      const s = await screen(frames);
      expect(lines(s)).toEqual([
        "userMessage:a",
        "agentMessage:question",
        "userMessage:answer",
        "agentMessage:checking",
        "toolCall:old-tool=read",
        ...(late ? ["reasoning:checked"] : []),
        "agentMessage:late reply",
      ]);
      expect(s.rows("run-a").find(([type]) => type === "toolCall")?.[1]).toBe("completed");
      expect(s.turns()).toEqual([
        ["run-a", "interrupted"],
        ["run-b", "inProgress"],
      ]);
      expect(lines(s, "run-b")).toEqual(["userMessage:b", "agentMessage:new"]);
      expect(s.streaming()).toHaveLength(1);
    });

  for (const [resend, terminalFirst] of orders)
    test(`a delayed native request and its canonical answer stay sealed before Stop (resend ${resend}, terminal first ${terminalFirst})`, async () => {
      const s = await screen([
        ...start("a"),
        ...run("a", [msg("question")]),
        answer(),
        ...run("a", terminalFirst ? [stop()] : []),
        ...(resend ? [...start("b"), ...run("b", [msg("new")])] : []),
        ...run("a", [
          req("reply-a"),
          think("checking"),
          msg("partial"),
          whole("reply-a", "canonical"),
          ...(terminalFirst ? [] : [stop()]),
        ]),
      ]);
      expect(lines(s)).toEqual([
        "userMessage:a",
        "agentMessage:question",
        "userMessage:answer",
        "reasoning:checking",
        "agentMessage:canonical",
      ]);
      expect(s.text()).not.toContain("partial");
      expect(s.streaming()).toHaveLength(resend ? 1 : 0);
    });

  for (const resend of [false, true])
    test(`a replayed step after the stopped run's terminal stays sealed (resend ${resend})`, async () => {
      const s = await screen([
        ...start("a"),
        answer(),
        ...run("a", [stop()]),
        ...(resend ? [...start("b"), ...run("b", [msg("new")])] : []),
        ...run("a", [
          req("late"),
          msg("draft"),
          whole("late", "canonical"),
          whole("late", "canonical"),
        ]),
      ]);
      expect(lines(s)).toEqual(["userMessage:a", "userMessage:answer", "agentMessage:canonical"]);
      expect(s.text()).not.toContain("draft");
      expect(s.turns()).toEqual([
        ["run-a", "interrupted"],
        ...(resend ? [["run-b", "inProgress"]] : []),
      ]);
      expect(s.streaming()).toHaveLength(resend ? 1 : 0);
    });

  test("the terminal between a sealed request and its delta retains the canonical slot", async () => {
    const s = await screen([
      ...start("a"),
      ...run("a", [msg("draft"), stop(), msg(" tail"), whole("assistant-a", "final")]),
    ]);
    expect(lines(s)).toEqual(["userMessage:a", "agentMessage:final"]);
    expect(s.turns()).toEqual([["run-a", "interrupted"]]);
    expect(s.streaming()).toHaveLength(0);
  });

  for (const terminalFirst of [false, true])
    test(`a late final-only answer after a fallback tombstone stays above Stop (terminal first ${terminalFirst})`, async () => {
      const s = await screen([
        ...start("a"),
        answer(),
        ...run("a", [
          req("r"),
          { type: "tombstone", messageId: "r" },
          ...(terminalFirst ? [stop()] : []),
          whole("r", "final"),
          ...(terminalFirst ? [] : [stop()]),
        ]),
      ]);
      expect(lines(s)).toEqual(["userMessage:a", "userMessage:answer", "agentMessage:final"]);
      expect(s.find("data-terminal", "interrupted")).toHaveLength(1);
    });

  test("old echoes, hidden input and late output cannot take the next turn", async () => {
    const s = await screen([
      ...start("a"),
      answer(),
      ...run("a", [msg("first")]),
      answer({ clientMessageId: "hidden", authority: "policy", text: "private" }),
      answer({ clientMessageId: "input-a", text: "a" }),
      ...start("b"),
      answer(),
      ...run("a", [msg(" tail"), stop()]),
      ...run("b", [msg("new")]),
    ]);
    expect(lines(s)).toEqual(["userMessage:a", "userMessage:answer", "agentMessage:first tail"]);
    expect(lines(s, "run-b")).toEqual(["userMessage:b", "agentMessage:new"]);
    expect(s.text()).not.toContain("private");
    expect(s.streaming()).toHaveLength(1);
  });
});

describe("delivery across the run boundary", () => {
  test("a tool opened before an in-run reply can settle after Stop and resend", async () => {
    const s = await screen([
      ...start("a"),
      ...run("a", [readTool("read")]),
      { type: "session_user_message", runId: "run-a", clientMessageId: "choice", text: "answer" },
      ...start("b"),
      ...run("a", [readResult("read", "value"), stop()]),
      ...run("b", [msg("new")]),
    ]);
    expect(lines(s)).toEqual(["userMessage:a", "toolCall:read=value", "userMessage:answer"]);
    expect(s.rows("run-a").find(([type]) => type === "toolCall")?.[1]).toBe("completed");
    expect(s.turns()).toEqual([
      ["run-a", "interrupted"],
      ["run-b", "inProgress"],
    ]);
    expect(s.streaming()).toHaveLength(1);
  });
});

describe("a marked Goal answer on one continuing stream", () => {
  const asked: Frame[] = [
    ...start("a"),
    ...run("a", [
      goalSet,
      msg("question"),
      usageUpdate({ promptTokens: 42, singleTurnPromptTokens: 42 }),
      progress(3, { openQuestion: "Authorize?" }),
    ]),
  ];
  const yes = marked("yes", "同意");

  test("later output of the same stream lands below the answer and the run keeps its anchor", async () => {
    const s = await screen([
      ...asked,
      yes,
      ...run("a", [
        think("next"),
        msg("after"),
        readTool("t"),
        readResult("t", "read"),
        msg("done"),
        progress(4, { waitingForUser: "Email?" }),
        complete({ promptTokens: 42 }),
      ]),
    ]);
    expect(lines(s)).toEqual([
      "userMessage:a",
      "agentMessage:question",
      "userMessage:本轮答复同意",
      "reasoning:next",
      "agentMessage:after",
      "toolCall:t=read",
      "agentMessage:done",
    ]);
    expect(s.turns()).toEqual([["run-a", "completed"]]);
    // One turn: one usage row, after the run's output.
    expect(s.usage("run-a")).toHaveLength(1);
    expect(s.usage("run-a")[0]).toContain(tok(42));
    const goals = s.rows("run-a").filter(([type]) => type === "goal");
    expect(goals.at(-1)![2]).toContain("Email?");
  });

  test("a repeated or hidden delivery neither duplicates the answer nor closes another segment", async () => {
    const s = await screen([
      ...asked,
      yes,
      ...run("a", [msg("af")]),
      yes,
      marked("hidden", "private", { injected: true }),
      marked("policy", "private", { authority: "policy" }),
      ...run("a", [msg("ter")]),
    ]);
    expect(lines(s)).toEqual([
      "userMessage:a",
      "agentMessage:question",
      "userMessage:本轮答复同意",
      "agentMessage:after",
    ]);
    expect(s.text()).not.toContain("private");
  });

  for (const [resend, terminalFirst] of orders)
    test(`late text, reasoning and a tool after Stop stay below the answer (resend ${resend}, terminal first ${terminalFirst})`, async () => {
      const s = await screen([
        ...asked,
        yes,
        ...run("a", terminalFirst ? [stop()] : []),
        ...(resend ? [...start("b"), ...run("b", [msg("new")])] : []),
        ...run("a", [
          think("check"),
          msg("late"),
          msg(" reply"),
          readTool("old-tool"),
          readResult("old-tool", "read"),
          ...(terminalFirst ? [] : [stop()]),
        ]),
      ]);
      expect(lines(s)).toEqual([
        "userMessage:a",
        "agentMessage:question",
        "userMessage:本轮答复同意",
        "reasoning:check",
        "agentMessage:late reply",
        "toolCall:old-tool=read",
      ]);
      expect(s.rows("run-a").find(([type]) => type === "toolCall")?.[1]).toBe("completed");
      expect(s.turns()).toEqual([
        ["run-a", "interrupted"],
        ...(resend ? [["run-b", "inProgress"]] : []),
      ]);
      if (resend) expect(lines(s, "run-b")).toEqual(["userMessage:b", "agentMessage:new"]);
      expect(s.streaming()).toHaveLength(resend ? 1 : 0);
    });

  test("a marked answer after an unmarked one keeps the moved anchor and the first owner", async () => {
    const s = await screen([
      ...asked,
      {
        type: "session_user_message",
        sessionId: "s",
        runId: "run-a",
        clientMessageId: "plain",
        text: "plain answer",
      },
      ...run("a", [msg("second question"), progress(5, { openQuestion: "Again?" })]),
      yes,
      ...run("a", [msg("tail"), complete({ promptTokens: 42 })]),
    ]);
    expect(lines(s)).toEqual([
      "userMessage:a",
      "agentMessage:question",
      "userMessage:plain answer",
      "agentMessage:second question",
      "userMessage:本轮答复同意",
      "agentMessage:tail",
    ]);
    expect(s.turns()).toEqual([["run-a", "completed"]]);
    expect(s.usage("run-a")).toHaveLength(1);
    expect(s.usage("run-a")[0]).toContain(tok(42));
    // The usage row closes the turn, after its last output.
    const article = s.turn("run-a");
    const all = tree(article);
    const usageAt = all.findIndex((n) => props(n)["data-message-kind"] === "turn-usage");
    const tailAt = all.findIndex(
      (n) => props(n)["data-item-type"] === "agentMessage" && textOf(n).includes("tail"),
    );
    expect(usageAt).toBeGreaterThan(tailAt);
  });

  test("a marked answer for a run that already stopped does not reopen it", async () => {
    const s = await screen([
      ...asked,
      ...run("a", [stop()]),
      ...start("b"),
      ...run("b", [msg("new")]),
      yes,
      ...run("b", [msg(" reply")]),
    ]);
    expect(lines(s, "run-b")).toEqual(["userMessage:b", "agentMessage:new reply"]);
    expect(s.streaming()).toHaveLength(1);
    expect(textOf(s.streaming()[0])).toContain("new reply");
    expect(s.turns()).toEqual([
      ["run-a", "interrupted"],
      ["run-b", "inProgress"],
    ]);
  });
});
