import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../test-utils/renderHook";
import {
  fixture,
  project,
  user,
  done,
  delta,
  tool,
  result,
  type Frame,
} from "../../../../scripts/session-items-fixture";
import { SessionMessages } from "./SessionMessages";
const cwd = "/sample/repo",
  path = cwd + "/src/a.ts";
const patch = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -398,5 +398,5 @@",
  " context398",
  " context399",
  "-A",
  "+C",
  " context401",
  " context402",
  "",
].join("\n");
const file = { path, diff: patch, added: 1, removed: 1, status: "modified" };
const source = {
  kind: "git",
  scope: "turn-files",
  worktree: cwd,
  repository: "/sample/root",
  branch: "topic",
  commit: "b".repeat(40),
};
const diff = (extra: object = {}): Frame => ({
  type: "turn_diff",
  cwd,
  turnId: "run",
  files: [file],
  trackedPaths: [path],
  toolCallIds: ["edit1", "edit2"],
  capturedAt: 10,
  captureSource: source,
  complete: true,
  omissions: [],
  ...extra,
});
const edit = (id: string, old_string: string, new_string: string) => [
  tool(id, "fileChange", { file_path: path, old_string, new_string }),
  result(id, "receipt"),
];
const start = [user("更新文件"), ...edit("edit1", "A", "B"), ...edit("edit2", "B", "C")];
const clean: (() => void)[] = [];
afterEach(() => {
  for (const f of clean.splice(0)) f();
});
async function mount(frames: Frame[], options: Parameters<typeof fixture>[1] = {}) {
  ensureMiniDom();
  const f = await fixture(frames, options);
  const el = document.createElement("div"),
    root = createRoot(el);
  const review: unknown[] = [];
  clean.push(() => {
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(
      <SessionMessages client={f.client} actions={{ onReview: (args) => review.push(args) }} />,
    );
    await f.client.open("s");
  });
  const props = (n: any) => n[Object.keys(n).find((key) => key.startsWith("__reactProps$"))!] ?? {};
  const all = (n: any): any[] => [n, ...Array.from(n.childNodes ?? []).flatMap(all)];
  const text = (n: any = el): string =>
    n.childNodes?.length
      ? Array.from(n.childNodes).map(text).join("")
      : (n.nodeValue ?? n.textContent ?? "");
  const find = (key: string, v?: string) =>
    all(el).filter((n) => (v === undefined ? props(n)[key] !== undefined : props(n)[key] === v));
  async function click(key: string, value?: string, index = 0) {
    const node = find(key, value)[index];
    expect(node).toBeDefined();
    await act(async () => props(node).onClick({ currentTarget: node }));
  }
  return { ...f, review, text, click, find, props };
}
test("two edits show one recorded net patch at actual line 400, with tracked scope and the original review address", async () => {
  const f = await mount([...start, diff()]);
  expect(f.find("data-file", path)).toHaveLength(1);
  expect(f.find("data-disclosure", "diff")).toHaveLength(1);
  await f.click("data-disclosure", "diff");
  expect(f.text()).toContain("400");
  expect(f.text()).toContain("context401");
  await f.click("data-disclosure", "capture");
  expect(f.text()).toContain("topic");
  expect(f.text()).toContain(source.repository);
  expect(f.text()).toContain("edit1");
  expect(f.text()).toContain("edit2");
  await f.click("data-review-path", path);
  expect(f.review).toMatchObject([
    {
      hostId: "host",
      projectId: "p",
      sessionId: "s",
      path,
      item: { turnId: "run", itemId: "run:fileChange:turn", captureSource: source },
    },
  ]);
});
test("injected run restores the first file, delayed snapshots, unknown and child events leave the new turn intact", async () => {
  const next = {
    ...diff({ turnId: "two", files: [{ ...file, path: cwd + "/b" }], trackedPaths: [cwd + "/b"] }),
    runId: "two",
  };
  const f = await mount([
    ...start,
    diff(),
    { type: "steer_injected", text: "补充", id: "extra" },
    done("ok"),
    { type: "session_started", sessionId: "s", promptTokens: 0, runId: "more" },
    diff({ runId: "more", capturedAt: 40, files: [] }),
    { ...user("第二轮", "request2"), runId: "two" },
    next,
    { ...delta("继续输出"), runId: "two" },
    diff({ runId: "two", capturedAt: 30, timestamp: 90 }),
    diff({ turnId: "missing", runId: "two", files: [] }),
    diff({ agentId: "child", runId: "two", turnId: "two", files: [] }),
  ]);
  expect(f.find("data-file")).toHaveLength(1);
  expect(f.find("data-file", cwd + "/b")).toHaveLength(1);
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
  expect(f.text()).toContain("继续输出");
  expect(f.text()).toContain("补充");
  expect(f.text()).not.toContain("context401");
});
for (const files of [[], [file]])
  test(
    "omission remains visible beside " + files.length + " patches with no invented open target",
    async () => {
      const missing = cwd + "/lost.ts";
      const f = await mount([
        ...start,
        diff({
          files,
          complete: false,
          trackedPaths: [path, missing],
          omissions: [{ path: missing, reason: "capture limit" }],
        }),
        done("ok"),
      ]);
      expect(f.text()).toContain(missing);
      expect(f.text()).toContain("capture limit");
      expect(f.find("data-review-path", missing)).toHaveLength(0);
      expect(f.find("data-disclosure", "diff")).toHaveLength(files.length);
      expect(f.find("data-review-path")).toHaveLength(files.length);
    },
  );
test("file continuation and diff replies are pinned to the displayed revision without replacing the row", async () => {
  const frames = [user("input"), diff()];
  const f = await mount(frames);
  const view = f.client.current!;
  const row = () => view.state.visibleItems.find((i) => i.type === "fileChange")!;
  const first = row(),
    { turnId, itemId, updatedOrdinal } = first;
  const filePage = { offset: 2, updatedOrdinal },
    options = { turnId, itemIds: [itemId], filePage };
  const slice = {
    ...first,
    files: undefined,
    trackedPaths: undefined,
    toolCallIds: ["edit1", "edit2"],
    fileWindow: { offset: 2, total: 4 },
  };
  const reply = (item: object) => ({ data: [item], missing: [] });
  f.handlers["session-v2/items/read"] = () => reply(slice);
  expect((await view.readItems(options)).data[0]).toMatchObject({ fileWindow: slice.fileWindow });
  expect(row()).toBe(first);
  for (const fileWindow of [
    { offset: 1, total: 4 },
    { offset: 2, total: 3 },
  ]) {
    f.handlers["session-v2/items/read"] = () => reply({ ...slice, fileWindow });
    await expect(view.readItems(options)).rejects.toThrow();
  }
  const block = Promise.withResolvers<void>();
  f.handlers["session-v2/items/read"] = async (p) => {
    await block.promise;
    return p.filePage
      ? reply(slice)
      : {
          ...reply(first),
          range: { status: "ok", field: "diff", offset: 0, text: "old", totalLength: 3, end: true },
        };
  };
  const read = view.readItems(options),
    detail = view.readRange(turnId, itemId, { field: "diff", path, offset: 0, length: 64 });
  const newer = project([
    ...frames,
    diff({ capturedAt: 50, files: [] }),
  ]).open.turns[0]!.items!.find((i) => i.type === "fileChange");
  await act(async () => f.send("session-v2/item/updated", { item: newer }));
  block.resolve();
  expect((await Promise.allSettled([read, detail])).map((r) => r.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(row()).toMatchObject({ files: [], capturedAt: 50 });
});
test("review uses original path identities for two same-basename files, never an omission or missing patch", async () => {
  const second = cwd + "/test/a.ts",
    lost = cwd + "/other/a.ts";
  const f = await mount([
    user("input"),
    diff({
      complete: false,
      files: [file, { ...file, path: second, diff: patch.replaceAll("src/a.ts", "test/a.ts") }],
      trackedPaths: [path, second, lost],
      omissions: [{ path: lost, reason: "not captured" }],
    }),
  ]);
  expect(f.find("data-review-path")).toHaveLength(2);
  await f.click("data-review-path", second);
  await f.click("data-review-path", path);
  const item = f.client.current!.state.visibleItems.find((i) => i.type === "fileChange");
  expect(f.review).toMatchObject([
    { path: second, item },
    { path, item },
  ]);
  expect(f.text()).toContain("覆盖不完整");
  expect(f.text()).toContain(cwd);
  expect(f.find("data-review-path", lost)).toHaveLength(0);
});
test("a complete reversal after two writes hides the net patch during streaming and after completion", async () => {
  const changed = [
    user("输入"),
    ...edit("edit1", "A", "B"),
    diff(),
    ...edit("edit2", "B", "A"),
    diff({ files: [], capturedAt: 20 }),
  ];
  for (const frames of [changed, [...changed, done("完成")]]) {
    const f = await mount(frames);
    expect(f.find("data-disclosure", "diff")).toHaveLength(0);
    expect(f.find("data-review-path")).toHaveLength(0);
    expect(f.text()).not.toContain("本轮改动");
    expect(
      f.client.current!.state.visibleItems.filter(
        (i) => i.type === "fileChange" && i.scope === "turn",
      ),
    ).toMatchObject([{ files: [], capturedAt: 20 }]);
  }
});
test("completed turn retains the original-to-final patch at the correct insertion line and no intermediate edit preview", async () => {
  const f = await mount([...start, diff(), done("完成")]);
  expect(f.find("data-disclosure", "diff")).toHaveLength(1);
  await f.click("data-disclosure", "diff");
  expect(f.text()).toContain("+400");
  expect(f.text()).toContain("-A+C");
  expect(f.text()).not.toContain("+B");
});
test("delivery of a refreshed capture never extends the finished work or reuses its stale review callback", async () => {
  const frames = [
    { ...user("input"), timestamp: 1000 },
    diff({ timestamp: 2000 }),
    done("完成", { timestamp: 3000 }),
  ];
  const f = await mount(frames);
  const oldButton = f.find("data-review-path", path)[0];
  const activate = f.props(oldButton).onClick;
  const item = project([
    ...frames,
    diff({ capturedAt: 5000, timestamp: 125000 }),
  ]).open.turns[0]!.items!.find((i) => i.type === "fileChange");
  const original = f.text();
  await act(async () => f.send("session-v2/item/updated", { item }));
  expect(f.text()).toBe(original);
  activate();
  expect(f.review).toHaveLength(0);
  await f.click("data-review-path", path);
  expect(f.review).toMatchObject([{ item: { capturedAt: 5000 } }]);
});
test("a replayed capture keeps its own clock and scope alongside later child operations and older untracked tools", async () => {
  const capture = diff({ toolCallIds: ["edit1"], capturedAt: 10, timestamp: 10 });
  const frames = [
    user("input"),
    ...edit("old", "before", "after"),
    ...edit("edit1", "A", "B"),
    capture,
    { type: "agent_start" as const, agentId: "child", description: "child" },
    ...edit("child-edit", "B", "C").map((event, i) => ({
      ...event,
      agentId: "child",
      timestamp: 20 + 10 * i,
    })),
    { ...capture, timestamp: 100 },
  ];
  const f = await mount(frames);
  await f.click("data-disclosure", "capture");
  expect(f.text()).toContain("1970-01-01T00:00:00.010Z");
  expect(f.text()).not.toContain("1970-01-01T00:00:00.100Z");
  expect(f.find("data-disclosure", "diff")).toHaveLength(1);
  const view = f.client.current!;
  const snapshot = () =>
    view.state.visibleItems.filter((i) => i.type === "fileChange" && i.scope === "turn");
  expect(snapshot()).toMatchObject([{ toolCallIds: ["edit1"], capturedAt: 10 }]);
  expect(
    view.state.visibleItems.some(
      (i) => i.type === "fileChange" && i.scope === "tool" && i.toolCallId === "old",
    ),
  ).toBe(true);
  await f.click("data-disclosure", "subAgent");
  expect(f.find("data-item-id", "child:child-edit")).toHaveLength(1);
  const refreshed = project([...frames, diff({ capturedAt: 40 })]).open.turns[0]!.items!.find(
    (i) => i.type === "fileChange" && i.scope === "turn",
  );
  await act(async () => f.send("session-v2/item/updated", { item: refreshed }));
  expect(snapshot()).toMatchObject([{ capturedAt: 40 }]);
  expect(f.find("data-item-id", "child:child-edit")).toHaveLength(1);
  expect(f.find("data-disclosure", "diff")).toHaveLength(1);
});
test("clearing the first card after the next turn starts keeps the next DOM node, disclosure and streaming reply", async () => {
  const next = cwd + "/next/a.ts";
  const frames = [
    user("one"),
    diff(),
    done("first done"),
    { ...user("two", "next"), runId: "next" },
    diff({ turnId: "next", runId: "next", files: [{ ...file, path: next }], trackedPaths: [next] }),
    { ...delta("still streaming"), runId: "next" },
  ];
  const f = await mount(frames);
  const second = f.find("data-file", next)[0];
  expect(f.find("data-file")).toHaveLength(2);
  await f.click("data-disclosure", "diff", 1);
  const refresh = diff({ runId: "next", capturedAt: undefined, timestamp: 40, files: [] });
  const delayed = diff({ runId: "next", capturedAt: undefined, timestamp: 20 });
  const item = project([...frames, refresh, delayed])
    .open.turns.flatMap((t) => t.items ?? [])
    .find((i) => i.type === "fileChange" && i.turnId === "run");
  await act(async () => f.send("session-v2/item/updated", { item }));
  expect(f.find("data-file")).toHaveLength(1);
  expect(f.find("data-file", next)[0]).toBe(second);
  expect(f.text()).toContain("context401");
  expect(f.text()).toContain("still streaming");
  expect(f.find("data-message-state", "streaming")).toHaveLength(1);
});
