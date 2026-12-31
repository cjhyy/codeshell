import { test, expect, afterEach } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import {
  fixture,
  user,
  delta,
  tool,
  result,
  done,
  type Frame,
} from "../../../../scripts/session-items-fixture";
import { SessionMessages, type SessionMessageActions } from "./SessionMessages";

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
async function mount(
  frames: Frame[],
  options: Parameters<typeof fixture>[1] = {},
  actions?: SessionMessageActions,
) {
  ensureMiniDom();
  const f = await fixture(frames, options);
  const el = document.createElement("div"),
    root = createRoot(el);
  cleanup.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(<SessionMessages client={f.client} actions={actions} />);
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
  return {
    ...f,
    detach: () => act(() => root.render(null)),
    el,
    text: () => content(el),
    find,
    click,
  };
}

function steps(
  id: string,
  operation = "scroll",
  uiVisibility = "milestones",
  fields: object = {},
): Frame[] {
  const toolName =
    operation === "navigate"
      ? "browser_navigate"
      : ["snapshot", "vision"].includes(operation)
        ? "browser_observe"
        : "browser_act";
  const browser = { operation, milestone: false, ...fields };
  return [
    { type: "tool_use_start", toolCall: { id, toolName, uiVisibility, browser, args: {} } },
    { type: "tool_result", result: { id, toolName, browser, result: "ok" } },
  ];
}
const hand = (id: string, state = "waiting") =>
  steps(id, "request_takeover", "milestones", { takeover: { id, state, reason: "other" } });
const ids = (f: Awaited<ReturnType<typeof mount>>) =>
  f.find("data-browser-card").map((node) => props(node)["data-browser-card"]);
const shown = (f: Awaited<ReturnType<typeof mount>>) =>
  f.find("data-browser-step").map((node) => props(node)["data-browser-step"]);
test("18.1 milestones separate routine work from navigation, visual evidence and takeover", async () => {
  const f = await mount([
    user("go"),
    ...steps("read", "snapshot"),
    ...steps("move"),
    ...steps("nav", "navigate"),
    ...steps("see", "vision"),
    ...hand("give"),
  ]);
  expect(shown(f)).toEqual(["nav", "see", "give"]);
  await f.click("data-browser-toggle");
  expect(shown(f)).toEqual(["read", "move", "nav", "see", "give"]);
});
test("18.2 hidden removes every step, full preserves even a scroll", async () => {
  const f = await mount([
    user("go"),
    ...steps("nav", "navigate", "hidden"),
    ...steps("move", "scroll", "full"),
  ]);
  expect(ids(f)).toEqual(["move"]);
  expect(shown(f)).toEqual(["move"]);
});
test("18.3 failure and NO_PROGRESS survive without an outer process", async () => {
  const f = await mount([
    user("go"),
    ...steps("fine"),
    ...steps("error", "scroll", "milestones", { failed: true }),
    ...steps("stuck", "scroll", "milestones", { code: "NO_PROGRESS" }),
    done("end"),
  ]);
  expect(shown(f)).toEqual(["error", "stuck"]);
  expect(f.text()).toContain("NO_PROGRESS");
  expect(ids(f)).toEqual(["fine"]);
  expect(f.find("data-process")).toHaveLength(0);
});
test("18.55 one browser group under the first id and one final reply", async () => {
  const f = await mount([
    user("go"),
    ...steps("open", "navigate"),
    ...steps("look", "snapshot"),
    done("Found"),
  ]);
  expect(ids(f)).toEqual(["open"]);
  await f.click("data-browser-toggle");
  expect(shown(f)).toEqual(["open", "look"]);
  expect(content(f.find("data-browser-card")[0])).not.toContain("Found");
  expect(f.text().split("Found")).toHaveLength(2);
});
test("18.56 unbroken narration in order with the final answer outside", async () => {
  const f = await mount([
    user("go"),
    ...steps("open", "navigate"),
    delta("progress"),
    ...steps("look", "snapshot"),
    ...hand("give"),
    done("reply"),
  ]);
  expect(ids(f)).toEqual(["open"]);
  expect(f.text()).not.toContain("progress");
  await f.click("data-browser-toggle");
  expect(f.find("data-item-id").map((n) => props(n)["data-item-id"])).toEqual(
    f.client.current!.state.items.map((i) => i.itemId),
  );
  expect(f.text().indexOf("progress")).toBeLessThan(f.text().indexOf("reply"));
  expect(f.text().split("reply")).toHaveLength(2);
});
test("18.57 first identity stays stable through live growth and completion", async () => {
  const additions = [
    ...steps("open", "navigate"),
    delta("progress"),
    ...steps("look", "snapshot"),
    ...hand("give"),
    done("reply"),
  ];
  for (let n = 1; n <= additions.length; n++) {
    const f = await mount([user("go"), ...additions.slice(0, n)]);
    expect(ids(f)).toEqual(["open"]);
  }
});
const cases: [string, Frame[]][] = [
  ["18.58 other tool", [tool("cmd", "commandExecution"), result("cmd", "output")]],
  ["18.59 steer", [{ type: "steer_injected", text: "more" }]],
  ["18.60 wakeup", [user("wake", "wake")]],
  ["18.61 turn end", [done("stop"), { type: "session_started", runId: "next" }]],
  ["18.62 sub-agent", [{ type: "agent_start", agentId: "child", description: "child" }]],
  [
    "18.63 child reasoning",
    [{ type: "thinking_delta", agentId: "child", text: "thinking", thinking: "thought" }],
  ],
  ["18.64 next user turn", [{ ...user("new", "next"), runId: "next" }]],
];
for (const [name, boundary] of cases)
  test(name, async () => {
    const next = boundary.some((b) => b.runId === "next") ? "next" : "run";
    const prior = name.startsWith("18.63")
      ? [{ type: "agent_start" as const, agentId: "child", description: "child" }]
      : [];
    const f = await mount([
      user("go"),
      ...prior,
      ...steps("first"),
      delta("note"),
      ...boundary,
      ...steps("second").map((e) => ({ ...e, runId: next })),
    ]);
    expect(ids(f)).toEqual(["first", "second"]);
    if (name.startsWith("18.58")) expect(f.find("data-process")).toHaveLength(1);
    for (const n of f.find("data-process"))
      await act(async () => props(n).onClick({ currentTarget: n }));
    expect(f.find("data-item-id").map((n) => props(n)["data-item-id"])).toEqual(
      f.client
        .current!.state.items.filter(
          (i) => !i.parentItemId && !(i.type === "toolCall" && i.browser),
        )
        .map((i) => i.itemId),
    );
    await f.click("data-browser-toggle");
    await f.click("data-browser-toggle", undefined, 1);
    expect(f.find("data-item-id").map((n) => props(n)["data-item-id"])).toEqual(
      f.client.current!.state.items.filter((i) => !i.parentItemId).map((i) => i.itemId),
    );
  });
test("18.65 one handoff per card even across narration", async () => {
  const f = await mount([
    user("go"),
    ...steps("open"),
    ...hand("one"),
    ...hand("two"),
    delta("again"),
    ...hand("three"),
  ]);
  expect(ids(f)).toEqual(["open", "two", "three"]);
  for (let i = 0; i < 3; i++) await f.click("data-browser-toggle", undefined, i);
  expect(
    f
      .find("data-browser-card")
      .map((node) =>
        all(node).flatMap((n) => (props(n)["data-item-id"] ? [props(n)["data-item-id"]] : [])),
      ),
  ).toEqual([["open", "one"], ["two"], ["three"]]);
  expect(f.text().split("again")).toHaveLength(2);
  for (const node of f.find("data-browser-card"))
    expect(all(node).filter((n) => props(n)["data-handoff"])).toHaveLength(1);
});
test("18.66 follow-up after return stops at the wake message", async () => {
  const f = await mount([
    user("go"),
    ...steps("open"),
    ...hand("one", "returned"),
    delta("ok"),
    ...steps("after"),
    user("wake", "wake"),
    ...steps("resumed"),
  ]);
  expect(ids(f)).toEqual(["open", "resumed"]);
  expect(f.find("data-handoff", "returned")).toHaveLength(1);
  await f.click("data-browser-toggle");
  expect(shown(f)).toEqual(["open", "one", "after"]);
  expect(content(f.find("data-browser-card")[0])).toContain("ok");
});
test("26.18 host visibility survives an unmarked result", async () => {
  const f = await mount([
    user("go"),
    ...steps("private", "scroll", "hidden"),
    ...steps("kept", "scroll", "full"),
  ]);
  expect(f.client.current!.state.items.some((i) => i.itemId === "private")).toBe(false);
  expect(f.client.current!.state.items.find((i) => i.itemId === "kept")).toMatchObject({
    status: "completed",
    uiVisibility: "full",
  });
});
