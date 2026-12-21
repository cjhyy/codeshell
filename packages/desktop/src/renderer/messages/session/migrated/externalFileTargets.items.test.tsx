// Scenarios moved from messages/externalFileTargets.test.tsx (old reducer
// files_changed card and its open/review targets) to the v3 read path: raw
// frames -> item-fold -> session client -> SessionMessages.
// Mapping: docs/todo/session-v2-step6-test-migration/externalFileTargets.test.md
import { test, expect, afterEach } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom } from "../../../test-utils/renderHook";
import {
  fixture,
  project,
  user,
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
  const review: any[] = [];
  const opened: unknown[] = [];
  const onOpen = (event: Event) => opened.push((event as CustomEvent).detail);
  window.addEventListener("codeshell:open-file", onOpen);
  cleanup.push(() => {
    window.removeEventListener("codeshell:open-file", onOpen);
    act(() => root.unmount());
    f.client.dispose();
  });
  await act(async () => {
    root.render(
      <SessionMessages client={f.client} actions={{ onReview: (args) => review.push(args) }} />,
    );
    await f.client.open("s");
  });
  const find = (key: string, value?: string) =>
    all(el).filter((x) =>
      value === undefined ? props(x)[key] !== undefined : props(x)[key] === value,
    );
  const click = async (node: any) => {
    await act(async () => {
      props(node).onClick({ currentTarget: node, stopPropagation() {}, metaKey: true });
    });
  };
  const items = () => f.client.current!.state.visibleItems;
  return { ...f, el, text: () => content(el), find, click, review, opened, items };
}

function complete(cwd: string, files = ["src/a.ts"], extra: object = {}): Frame {
  return {
    type: "background_agent_completed",
    agentId: `external:${cwd}`,
    description: "DriveAgent(codex): edit",
    status: "completed",
    workKind: "cc",
    finalText: "done",
    cwd,
    changedFiles: files,
    originClientMessageId: "request",
    enqueuedAt: 1,
    ...extra,
  };
}
function edit(path: string, agentId?: string): Frame[] {
  const id = `edit:${path}`;
  return [
    {
      type: "tool_use_start",
      toolCall: {
        id,
        toolName: "Edit",
        presentation: "fileChange",
        args: { file_path: path, old_string: "before", new_string: "after" },
      },
    },
    { type: "tool_result", result: { id, toolName: "Edit", result: "ok" } },
  ].map((frame) => (agentId ? { ...frame, agentId } : frame)) as Frame[];
}
const workCards = (f: Awaited<ReturnType<typeof mount>>) =>
  f.items().filter((i) => i.type === "fileChange" && i.scope === "work");

test("DIFFERS: two external roots with the same relative file stay two rows, but without their root", async () => {
  const f = await mount([
    user("edit"),
    complete("/owned/worktree-one"),
    complete("/owned/worktree-two"),
  ]);
  // Two separate task-change cards, one per completion, as before.
  expect(f.find("data-file", "src/a.ts")).toHaveLength(2);
  expect(workCards(f).map((i) => i.type === "fileChange" && i.workId)).toEqual([
    "external:/owned/worktree-one",
    "external:/owned/worktree-two",
  ]);
  // Old: rows were "/owned/worktree-one/src/a.ts" etc. New: relative path only.
  expect(f.text()).not.toContain("/owned/worktree-one/src/a.ts");
  for (const button of f.find("data-review-path")) await f.click(button);
  expect(f.review.map((r) => [r.path, r.item.workId])).toEqual([
    ["src/a.ts", "external:/owned/worktree-one"],
    ["src/a.ts", "external:/owned/worktree-two"],
  ]);
  // No direct file links exist; nothing opens a file outside the review action.
  expect(f.find("href")).toHaveLength(0);
  expect(f.opened).toEqual([]);
});

test("DIFFERS: a parent relative edit is not attributed to an external cwd, and neither row shows a root", async () => {
  const f = await mount([user("edit"), ...edit("src/a.ts"), complete("/owned/child"), done("")]);
  const changes = f.items().filter((i) => i.type === "fileChange");
  expect(changes.map((i) => i.type === "fileChange" && [i.itemId, i.scope])).toEqual([
    ["edit:src/a.ts", "tool"],
    ["run:fileChange:work:external:/owned/child", "work"],
  ]);
  expect(f.find("data-file", "src/a.ts")).toHaveLength(1);
  expect(f.text()).not.toContain("/owned/child/src/a.ts");
});

for (const markerFirst of [false, true])
  test(`DIFFERS: an absolute tool edit and the external completion of the same file are not merged (markerFirst=${markerFirst})`, async () => {
    const tool = edit("/owned/child/src/a.ts");
    const marker = complete("/owned/child");
    const f = await mount([
      user("edit"),
      ...(markerFirst ? [marker, ...tool] : [...tool, marker]),
      done(""),
    ]);
    // Old: one row "/owned/child/src/a.ts" with count 2 and one patch.
    // New: the tool item and the task card stay separate items.
    const changes = f.items().filter((i) => i.type === "fileChange");
    expect(changes.map((i) => i.type === "fileChange" && i.scope).sort()).toEqual(["tool", "work"]);
    expect(f.find("data-file", "src/a.ts")).toHaveLength(1);
  });

for (const [cwd, name] of [
  ["C:\\owned\\child", " 文件名 .ts "],
  ["\\\\server\\share\\child", " 文件名 .ts "],
  ["/owned/child", " 文件名 .ts "],
])
  test(`DIFFERS: completion keeps filename spaces but not the native root: ${cwd}`, async () => {
    const f = await mount([user("edit"), complete(cwd!, [name!])]);
    expect(f.find("data-file").map((n) => props(n)["data-file"])).toEqual([name]);
    await f.click(f.find("data-review-path")[0]);
    expect(f.review.map((r) => r.path)).toEqual([name]);
    expect(f.text()).not.toContain(cwd!);
  });

test("two absolute tool edits of same-relative files keep their own path identities", async () => {
  const f = await mount([
    user("edit"),
    ...edit("/owned/one/src/a.ts"),
    ...edit("/owned/two/src/a.ts"),
    done(""),
  ]);
  const tools = f.items().filter((i) => i.type === "fileChange" && i.scope === "tool");
  expect(tools.map((i) => i.itemId)).toEqual([
    "edit:/owned/one/src/a.ts",
    "edit:/owned/two/src/a.ts",
  ]);
  await f.click(f.find("data-process")[0]);
  for (const node of f.find("data-disclosure", "fileChange")) await f.click(node);
  const text = f.text();
  expect(text.indexOf("/owned/one/src/a.ts")).toBeGreaterThan(-1);
  expect(text.indexOf("/owned/two/src/a.ts")).toBeGreaterThan(text.indexOf("/owned/one/src/a.ts"));
});

test("DIFFERS: edits by two writers of one external file stay per-writer, with no merged preview", async () => {
  const path = "/owned/child/src/a.ts";
  const frames: Frame[] = [
    user("edit"),
    { type: "agent_start", agentId: "first", description: "edit the shared file" },
    ...edit(path, "first"),
    { type: "agent_end", agentId: "first", text: "", status: "completed" },
    { type: "agent_start", agentId: "second", description: "edit the shared file" },
    ...edit(path, "second"),
    { type: "agent_end", agentId: "second", text: "", status: "completed" },
    complete("/owned/child"),
    done(""),
  ];
  const f = await mount(frames);
  const top = f.items().filter((i) => i.type === "fileChange");
  expect(top.map((i) => i.type === "fileChange" && i.scope)).toEqual(["work"]);
  // Each writer's edit is a child item of its own agent; nothing combines them.
  const { children } = project(frames);
  for (const agent of ["first", "second"])
    expect(
      children("run", agent)
        .filter((i) => i.type === "fileChange")
        .map((i) => i.itemId),
    ).toEqual([agent + ":edit:" + path]);
  await f.click(f.find("data-process")[0]);
  for (const node of f.find("data-disclosure", "subAgent")) await f.click(node);
  expect(f.find("data-item-id", "first:edit:" + path)).toHaveLength(1);
  expect(f.find("data-item-id", "second:edit:" + path)).toHaveLength(1);
});

test("DIFFERS: completion provenance (missing / linked worktree) is not carried into the item", async () => {
  const provenance = {
    schemaVersion: 1,
    cli: "claude",
    observedAt: 123,
    capture: "completion",
    files: [
      {
        path: "src/a.ts",
        absolutePath: "/owned/one/src/a.ts",
        presence: "missing",
        versionStatus: "unsupported",
      },
    ],
  };
  const f = await mount([
    user("edit"),
    complete("/owned/one", ["src/a.ts"], { changedFilesProvenance: provenance }),
  ]);
  const [card] = workCards(f);
  expect(JSON.stringify(card)).not.toContain("missing");
  expect(JSON.stringify(card)).not.toContain("claude");
  expect(f.text()).not.toContain("完成时已不存在");
  expect(f.text()).not.toContain("子任务目录");
  expect(f.text()).not.toContain("linked 工作树");
  expect(f.find("data-file", "src/a.ts")).toHaveLength(1);
});
