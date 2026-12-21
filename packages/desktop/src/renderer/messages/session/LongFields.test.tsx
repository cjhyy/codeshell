import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import {
  fixture,
  user,
  tool,
  result,
  done,
  type Frame,
} from "../../../../scripts/session-items-fixture";
import { SessionMessages } from "./SessionMessages";

const prefix = "行".repeat(22000);
const goals: Frame[] = [
  user("start"),
  { type: "goal_set", goalId: "g", revision: 1, objective: prefix + "goal", replaced: false },
  {
    type: "goal_progress",
    status: "not_met",
    round: 1,
    goalId: "g",
    revision: 1,
    gaps: prefix + "gap",
    openQuestion: prefix + "open",
    waitingForUser: prefix + "wait",
    waitingForUserDetail: {
      level: "consent",
      questions: [{ id: "q", question: "决定？", options: [{ label: "选项" }] }],
    },
  },
  {
    type: "context_transfer",
    sourceSessionId: "old",
    sourceEventCount: 2,
    summary: prefix + "summary",
  },
];
const clean: (() => void)[] = [];
afterEach(() => {
  for (const f of clean.splice(0)) f();
});
async function mount(frames: Frame[], read: (p: any) => unknown) {
  ensureMiniDom();
  const f = await fixture(frames, { "session-v2/items/read": read });
  const el = document.createElement("div"),
    root = createRoot(el);
  clean.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(<SessionMessages client={f.client} />);
    await f.client.open("s");
  });
  const props = (n: any) => n[Object.keys(n).find((k) => k.startsWith("__reactProps$"))!] ?? {};
  const all = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(all)];
  const text = (n: any = el): string =>
    n.childNodes?.length
      ? Array.from(n.childNodes).map(text).join("")
      : (n.nodeValue ?? n.textContent ?? "");
  const buttons = (field: string) => all(el).filter((n) => props(n)["data-range"] === field);
  const click = async (field: string) => {
    const node = buttons(field)[0];
    expect(node).toBeDefined();
    await act(async () => props(node).onClick());
  };
  return { ...f, text, buttons, click };
}
function part(field: string, text: string, offset = 0, end = true) {
  return {
    data: [],
    missing: [],
    range: {
      status: "ok",
      field,
      text,
      offset,
      totalLength: offset + Buffer.byteLength(text) + (end ? 0 : 8),
      end,
    },
  };
}
test("each progress field and transfer has independent UTF-8 navigation alongside the question structure", async () => {
  const f = await mount(goals, ({ range: { field, offset } }) =>
    part(field, offset ? "末段!!" : "雪🍎", offset, !!offset),
  );
  expect(f.text()).toContain("选项");
  for (const field of ["objective", "gaps", "openQuestion", "waitingForUser", "transferSummary"]) {
    await f.click(field);
    await f.click(field);
    expect(f.calls.at(-1)?.params.range).toMatchObject({ field, offset: 7 });
    expect(f.buttons(field)).toHaveLength(0);
  }
  expect(f.text().split("末段!!")).toHaveLength(6);
  expect(f.text().split("决定？")).toHaveLength(2);
});
test("direct and linked long answers read from their questions and preserve the user's separate original", async () => {
  const f = await mount(
    [
      user("start"),
      tool("direct", "question", { question: "同步？" }),
      result("direct", "other", { question: { status: "answered", answer: prefix + "x" } }),
      tool("later", "question", { question: "异步？" }),
      result("later", "other", { question: { status: "asked", requestId: "req" } }),
      done("waiting"),
      {
        ...user("独立原文", "input"),
        runId: "two",
        asyncAnswer: { requestId: "req", answer: prefix + "y" },
      },
    ],
    ({ itemIds }) => part("answer", "完整" + itemIds[0]),
  );
  expect(f.buttons("answer")).toHaveLength(2);
  await f.click("answer");
  await f.click("answer");
  for (const text of ["完整later", "完整direct", "独立原文", "同步？", "异步？"])
    expect(f.text().split(text)).toHaveLength(2);
});
test("range payloads do not overwrite a same-version full row, or survive a newer notice", async () => {
  const late = Promise.withResolvers<unknown>();
  let request = 0;
  const f = await mount(goals, () =>
    ++request === 1
      ? { ...part("gaps", "片段"), data: [{ ...row, openQuestion: { text: "reduced" } }] }
      : late.promise,
  );
  const view = f.client.current!;
  const row = view.state.items.find((i) => i.type === "goal" && i.event === "progress")!;
  await f.click("gaps");
  expect(view.state.items.find((i) => i.itemId === row.itemId)).toEqual(row);
  const pending = view.readRange("run", row.itemId, {
    field: "openQuestion",
    offset: 0,
    length: 100,
  });
  await act(async () => {
    f.send("session-v2/item/updated", {
      item: { ...row, updatedOrdinal: 20, gaps: { text: "新的" } },
    });
  });
  late.resolve({ ...part("openQuestion", "stale"), data: [row] });
  await expect(pending).rejects.toThrow();
  expect(f.text()).not.toContain("片段");
  expect(f.text()).toContain("新的");
});
test("a long verbatim reply offers only the original user text, even when its question lives in another turn", async () => {
  const body = prefix + "尾部";
  const f = await mount(
    [
      user("start"),
      tool("q", "question", { question: "唯一？" }),
      result("q", "other", { question: { status: "asked", requestId: "gate" } }),
      done("waiting"),
      { ...user(body, "echo"), runId: "two", asyncAnswer: { requestId: "gate", answer: body } },
    ],
    ({ range }) => part(range.field, "原文末尾"),
  );
  expect(f.buttons("answer")).toHaveLength(0);
  expect(f.buttons("text")).toHaveLength(1);
  await f.click("text");
  expect(f.calls.at(-1)?.params.itemIds).toEqual(["echo"]);
  expect(f.text().split("原文末尾")).toHaveLength(2);
});
