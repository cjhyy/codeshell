import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../src/test-utils/renderHook.js";
import { OneShotTaskPanel } from "./OneShotTaskPanel.js";

type Element = React.ReactElement<Record<string, any>>;
function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement(node)) return [];
  return [node as Element, ...elements((node as Element).props.children)];
}
function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (React.isValidElement(node)) return text((node as Element).props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}
const labelled = (tree: React.ReactNode, label: string) =>
  elements(tree).find((item) => item.props["aria-label"] === label);
const buttons = (tree: React.ReactNode, label: string) =>
  elements(tree).filter((item) => item.type === "button" && text(item) === label);
async function action(run: () => unknown) {
  await act(async () => {
    run();
    await flushMicrotasks();
  });
}

const ids = ["00000000-0000-4000-8000-00000000000a", "00000000-0000-4000-8000-00000000000b"];
const result = (value: object) => JSON.stringify({ type: "result", ...value }) + "\n";

const originalFetch = globalThis.fetch;
const originalUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalUrl.create;
  URL.revokeObjectURL = originalUrl.revoke;
});

/** Each task's GET can be held so a later selection or close races an earlier reply. */
async function fixture(journals: Array<string | undefined>, states = ["succeeded", "failed"]) {
  ensureMiniDom();
  const held = new Map<string, () => void>();
  const hold = new Set<string>();
  const tasks = journals.map((journal, index) => ({
    id: ids[index]!,
    state: states[index] ?? "succeeded",
    startedAt: 1_000 + index,
    ...(journal === undefined ? {} : { journal }),
  }));
  globalThis.fetch = (async (url) => {
    const path = String(url);
    if (path === "/api/v1/one-shot-tasks")
      return Response.json({ tasks: tasks.map(({ journal: _journal, ...task }) => task) });
    const task = tasks.find((item) => path === `/api/v1/one-shot-tasks/${item.id}`);
    if (!task) return Response.json({ error: "missing" }, { status: 404 });
    if (hold.has(task.id)) await new Promise<void>((resolve) => held.set(task.id, resolve));
    return Response.json({ task });
  }) as typeof fetch;
  const downloads: string[] = [];
  URL.createObjectURL = ((blob: Blob) => {
    void blob.text().then((value) => downloads.push(value));
    return "blob:fixture";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = () => {};
  // The mini DOM has no anchor click; record the download name the panel sets instead.
  const names: string[] = [];
  const createElement = document.createElement.bind(document);
  document.createElement = ((tag: string) => {
    const element = createElement(tag) as HTMLAnchorElement;
    if (tag === "a") element.click = () => names.push(element.download);
    return element;
  }) as typeof document.createElement;
  cleanups.push(async () => {
    document.createElement = createElement as typeof document.createElement;
  });
  let tree!: React.ReactNode;
  function Panel() {
    tree = OneShotTaskPanel();
    return tree;
  }
  const root = createRoot(document.createElement("div"));
  cleanups.push(() => action(() => root.unmount()));
  await action(() => root.render(<Panel />));
  const toggle = (open: boolean) =>
    action(() =>
      elements(tree)
        .find((item) => item.type === "details")!
        .props.onToggle({ currentTarget: { open } }),
    );
  await toggle(true);
  return {
    get tree() {
      return tree;
    },
    toggle,
    downloads,
    names,
    hold: (index: number) => hold.add(ids[index]!),
    release: (index: number) => action(() => held.get(ids[index]!)?.()),
    view: (index: number) => action(() => buttons(tree, "查看任务日志")[index]!.props.onClick()),
  };
}

test("submits the task as JSON", async () => {
  const panel = await fixture([]);
  const original = globalThis.fetch;
  let sent: RequestInit | undefined;
  globalThis.fetch = (async (url, init) => {
    if (init?.method === "POST") {
      sent = init;
      return Response.json({});
    }
    return original(url, init);
  }) as typeof fetch;
  await action(() =>
    elements(panel.tree)
      .find((item) => item.type === "textarea")!
      .props.onChange({ target: { value: "inspect" } }),
  );
  await action(() =>
    elements(panel.tree)
      .find((item) => item.type === "form")!
      .props.onSubmit({ preventDefault() {} }),
  );
  expect(new Headers(sent?.headers).get("content-type")).toBe("application/json");
  expect(JSON.parse(String(sent?.body))).toMatchObject({ prompt: "inspect" });
});

test("a structured result shows its text, branch and ordered tool steps independently", async () => {
  const panel = await fixture([
    result({
      text: "已修改两处",
      branch: { commit: "a".repeat(40), branch: "codeshell/tasks/x" },
      journal: [
        { tool: "Read", outcome: "completed" },
        { tool: "Edit", outcome: "error" },
        { tool: "Edit", outcome: "completed" },
      ],
      attachment: { name: "output.txt", text: "附件正文" },
    }),
  ]);
  await panel.view(0);
  expect(text(labelled(panel.tree, "任务正文")!)).toBe("已修改两处");
  const steps = labelled(panel.tree, "操作记录")!;
  expect(
    elements(steps.props.children)
      .filter((item) => item.type === "li")
      .map(text),
  ).toEqual(["Read · 完成", "Edit · 失败", "Edit · 完成"]);
  expect(text(elements(panel.tree).find((item) => item.type === "code")!)).toBe(
    "codeshell/tasks/x",
  );
  // The attachment is offered for download and never mixed into the body.
  expect(text(labelled(panel.tree, "任务正文")!)).not.toContain("附件正文");
  await action(() => buttons(panel.tree, "下载附件")[0]!.props.onClick());
  await action(() => {});
  expect(panel.downloads).toEqual(["附件正文"]);
  expect(panel.names).toEqual(["output.txt"]);
});

test("an empty result body never falls back to raw JSON or the attachment", async () => {
  const panel = await fixture([
    result({ text: "", journal: [], attachment: { name: "output.txt", text: "仅附件" } }),
  ]);
  await panel.view(0);
  const body = text(labelled(panel.tree, "任务正文")!);
  expect(body).toBe("没有正文");
  expect(body).not.toContain("{");
  expect(body).not.toContain("仅附件");
  expect(labelled(panel.tree, "操作记录")).toBeUndefined();
  expect(buttons(panel.tree, "下载附件")).toHaveLength(1);
});

test("failed runs, legacy text and malformed steps render as inert text", async () => {
  const panel = await fixture([
    "legacy plain output",
    result({
      text: "<img src=x onerror=alert(1)>",
      reason: "max_turns",
      journal: [
        { tool: "Read", outcome: "completed" },
        { tool: { toString: "x" }, outcome: "completed" },
        { tool: "Bash", outcome: "<script>" },
        "Write",
        { tool: "x".repeat(200), outcome: "completed" },
      ],
      attachment: { name: "../../etc/passwd", text: "nope" },
    }),
  ]);
  await panel.view(0);
  expect(text(labelled(panel.tree, "任务日志")!)).toBe("legacy plain output");
  expect(labelled(panel.tree, "任务正文")).toBeUndefined();
  await panel.view(1);
  expect(text(labelled(panel.tree, "任务正文")!)).toBe("<img src=x onerror=alert(1)>");
  const steps = labelled(panel.tree, "操作记录")!;
  expect(
    elements(steps.props.children)
      .filter((item) => item.type === "li")
      .map(text),
  ).toEqual(["Read · 完成"]);
  expect(buttons(panel.tree, "下载附件")).toHaveLength(0);
  expect(elements(panel.tree).some((item) => "dangerouslySetInnerHTML" in item.props)).toBe(false);
});

test("a task without any journal says so", async () => {
  const panel = await fixture([undefined]);
  await panel.view(0);
  expect(text(labelled(panel.tree, "任务日志")!)).toBe("没有可用的任务日志");
});

test("switching tasks or closing the panel never lets an older reply replace the view", async () => {
  const panel = await fixture([result({ text: "甲的结果" }), result({ text: "乙的结果" })]);
  await panel.view(0);
  expect(text(labelled(panel.tree, "任务正文")!)).toBe("甲的结果");
  // Selecting B hides A at once; A's view is not shown as if it were B.
  panel.hold(1);
  await panel.view(1);
  expect(labelled(panel.tree, "任务正文")).toBeUndefined();
  await panel.release(1);
  expect(text(labelled(panel.tree, "任务正文")!)).toBe("乙的结果");
  // A reply that arrives after the panel closed is discarded.
  panel.hold(0);
  await panel.view(0);
  await panel.toggle(false);
  await panel.release(0);
  await panel.toggle(true);
  expect(labelled(panel.tree, "任务正文")).toBeUndefined();
  expect(labelled(panel.tree, "任务日志")).toBeUndefined();
});
