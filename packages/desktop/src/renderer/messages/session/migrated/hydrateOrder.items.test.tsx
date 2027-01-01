// Scenarios moved from automation/hydrateOrder.test.ts (old disk-vs-live
// bucket merge) to the v3 read path, where history and live updates share one
// id-keyed store. Mapping: docs/todo/session-v2-step6-test-migration/hydrateOrder.test.md
import { test, expect, afterEach } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import {
  fixture,
  project,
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
  return { ...f, el, text: () => content(el), find };
}
const run = (frames: Frame[], runId: string) => frames.map((f) => ({ ...f, runId }));
const history: Frame[] = [
  user("old question", "old"),
  delta("好的，我已处理。"),
  done("好的，我已处理。"),
  ...run([user("later question", "later"), delta("later answer"), done("later answer")], "later"),
];
const itemsOf = (frames: Frame[]) => project(frames).open.turns.flatMap((t) => t.items ?? []);

test("never truncates earlier history because a new reply starts with the same text", async () => {
  const live = run([user("next", "next"), { type: "stream_request_start", turnNumber: 1 }], "live");
  const f = await mount([...history, ...live, { ...delta("好的"), runId: "live" }]);
  expect(f.find("data-turn-id").map((n) => props(n)["data-turn-id"])).toEqual([
    "run",
    "later",
    "live",
  ]);
  for (const s of ["old question", "好的，我已处理。", "later question", "later answer"])
    expect(f.text()).toContain(s);
  const reply = f.find("data-turn-id", "live")[0];
  expect(content(reply)).toContain("好的");
  expect(content(reply)).not.toContain("我已处理");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
});

test("a stable tool id shows once when a live notice arrives before the repeated tool", async () => {
  const frames: Frame[] = [user("question"), tool("call-1", "fileRead", { path: "a" })];
  const f = await mount(frames);
  const heading = f.find("data-process")[0];
  await act(async () => props(heading).onClick({ currentTarget: heading }));
  const node = f.find("data-item-id", "call-1")[0];
  const next = itemsOf([
    ...frames,
    { type: "error", error: "live notice" },
    result("call-1", "contents"),
  ]);
  await act(async () => {
    for (const item of next.filter((i) => i.itemId !== "request"))
      f.send("session-v2/item/updated", { item });
  });
  expect(f.find("data-item-id", "call-1")).toHaveLength(1);
  expect(f.find("data-item-id", "call-1")[0] === node).toBe(true);
  expect(f.text()).toContain("live notice");
  expect(props(f.find("data-item-type")[0])["data-item-type"]).toBe("userMessage");
});

test("a streaming reply stays one addressable item as its text continues", async () => {
  const frames: Frame[] = [
    user("question"),
    { type: "stream_request_start", turnNumber: 1 },
    delta("hello"),
  ];
  const f = await mount(frames);
  const reply = itemsOf(frames).find((i) => i.type === "agentMessage")!;
  // The Host streams the continuation as an offset-addressed delta on the same item.
  await act(async () =>
    f.send("session-v2/item/agentMessage/delta", {
      turnId: reply.turnId,
      itemId: reply.itemId,
      offset: 5,
      delta: " world",
    }),
  );
  // The streaming renderer rate-limits repaints; let its timer settle.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
  const replies = f.find("data-item-type", "agentMessage");
  expect(replies).toHaveLength(1);
  expect(content(replies[0])).toContain("hello world");
  expect(f.text().split("hello")).toHaveLength(2);
});
