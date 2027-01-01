// Scenarios moved from messages/turnTiming.test.ts (old reducer clocks and
// process duration) to the v3 read path: raw frames -> item-fold -> session
// client -> SessionMessages. Mapping: docs/todo/session-v2-step6-test-migration/turnTiming.test.md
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
  const state = (id: string) => props(find("data-item-id", id)[0])["data-state"];
  return { ...f, el, text: () => content(el), find, click, state };
}
const at = (frame: Frame, timestamp?: number): Frame =>
  timestamp === undefined ? frame : { ...frame, timestamp };
const read = (timestamp?: number) =>
  at(
    {
      type: "tool_use_start",
      toolCall: { id: "read", toolName: "Read", presentation: "fileRead", args: {} },
    },
    timestamp,
  );
const readDone = (timestamp?: number) =>
  at({ type: "tool_result", result: { id: "read", toolName: "Read", result: "ok" } }, timestamp);
const request = (timestamp?: number) =>
  at({ type: "stream_request_start", turnNumber: 1 }, timestamp);
const label = (f: Awaited<ReturnType<typeof mount>>) => content(f.find("data-turn-id")[0]);
const steps = async (f: Awaited<ReturnType<typeof mount>>) => {
  for (const node of f.find("data-process"))
    if (!props(node)["aria-expanded"])
      await act(async () => props(node).onClick({ currentTarget: node }));
};

// Deliver a later journal state through live notifications, as the Host would.
async function deliver(f: Awaited<ReturnType<typeof mount>>, frames: Frame[]) {
  const { items, ...turn } = project(frames).open.turns[0]!;
  await act(async () => {
    for (const item of items!) f.send("session-v2/item/completed", { item });
    f.send("session-v2/turn/completed", { turn });
  });
}

test("a result with a missing historical tool start does not invent decades of execution", async () => {
  const f = await mount([user("inspect"), read(), readDone(1_700_000_000_000)]);
  await steps(f);
  const card = content(f.find("data-item-id", "read")[0]);
  expect(f.state("read")).toBe("completed");
  expect(card).toContain("已完成");
  expect(card).not.toMatch(/\d+d/);
  expect(card).not.toMatch(/\d+h/);
});

test("DIFFERS: Stop has no local seal; the run stays live until the Host terminal frame, then freezes", async () => {
  const frames: Frame[] = [
    at(user("inspect"), 100_000),
    request(101_000),
    at(delta("Checking."), 102_000),
    read(103_000),
  ];
  const f = await mount(frames);
  await steps(f);
  // Old: appendTurnEndMessage sealed locally before the worker acknowledged.
  // New: nothing in the renderer fabricates a terminal state.
  expect(props(f.find("data-turn-id", "run")[0])["data-turn-status"]).toBe("inProgress");
  expect(f.state("read")).toBe("inProgress");
  await deliver(f, [
    ...frames,
    done("", { reason: "aborted_tools", durationMs: 5_000, completedAt: 105_000 }),
  ]);
  expect(props(f.find("data-turn-id", "run")[0])["data-turn-status"]).toBe("interrupted");
  expect(f.state("read")).not.toBe("inProgress");
  expect(f.find("data-message-state", "streaming")).toHaveLength(0);
  expect(content(f.find("data-terminal", "interrupted")[0])).toContain("5s");
});

test("a failure seals only its current turn and leaves background agents running", async () => {
  const f = await mount([
    at(user("inspect"), 100_000),
    read(101_000),
    { type: "agent_start", agentId: "background", name: "bg", description: "work" },
    { type: "agent_backgrounded", agentId: "background" },
    { type: "error", error: "connection lost" },
    done("", { reason: "model_error", durationMs: 8_000 }),
  ]);
  expect(props(f.find("data-turn-id", "run")[0])["data-turn-status"]).toBe("failed");
  await f.click("data-process");
  expect(f.state("read")).not.toBe("inProgress");
  expect(f.state("background")).toBe("inProgress");
  expect(f.text()).toContain("connection lost");
  expect(content(f.find("data-terminal", "failed")[0])).toContain("8s");
});

test("journal replay uses the source event times", async () => {
  const f = await mount([
    at(user("inspect"), 100_000),
    request(101_000),
    read(105_000),
    readDone(108_000),
    at(done(""), 112_000),
  ]);
  expect(label(f)).toContain("本轮用时 12s");
});

test("legacy missing tool stamps do not turn into an epoch-sized duration", async () => {
  const f = await mount([
    at(user("inspect"), 1_700_000_000_000),
    read(0),
    readDone(0),
    at(delta("done"), 1_700_000_008_000),
    at(done("done"), 1_700_000_008_000),
  ]);
  expect(label(f)).toContain("本轮用时 8s");
});

test("unknown historical duration does not claim 0 seconds", async () => {
  const f = await mount([user("inspect"), read(), readDone(), done("")]);
  expect(label(f)).not.toContain("本轮用时");
});

test("legacy zero user and assistant stamps do not measure from 1970", async () => {
  const f = await mount([
    at(user("inspect"), 0),
    at(delta("checking"), 0),
    read(1_700_000_000_000),
    readDone(1_700_000_003_000),
    done(""),
  ]);
  expect(label(f)).toContain("本轮用时 3s");
});

test("an id-less steer keeps the authoritative completion on the original run", async () => {
  const f = await mount([
    at(user("inspect"), 100_000),
    { type: "session_started", sessionId: "s", promptTokens: 0, startedAt: 100_000 },
    request(101_000),
    read(102_000),
    at({ type: "steer_injected", text: "keep going" }, 103_000),
    at(done("", { durationMs: 8_123, completedAt: 108_000 }), 108_000),
  ]);
  expect(f.find("data-turn-id")).toHaveLength(1);
  expect(props(f.find("data-turn-id", "run")[0])["data-turn-status"]).toBe("completed");
  expect(label(f)).toContain("本轮用时 8s");
  expect(f.text().split("keep going")).toHaveLength(2);
});
