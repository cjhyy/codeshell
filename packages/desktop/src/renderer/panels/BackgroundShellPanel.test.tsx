import { afterEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BackgroundWorkInfo } from "../../preload/types";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { BackgroundShellPanel } from "./BackgroundShellPanel";

let root: Root | null = null;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await flushMicrotasks();
  });
  root = null;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function shell(id: string, owner = "session"): BackgroundWorkInfo {
  return {
    kind: "shell",
    shell: {
      shellId: id,
      sessionId: owner,
      command: `command-${id}`,
      cwd: "/repo",
      status: "exited",
      startedAt: 1,
      exitCode: 0,
      signal: null,
    },
    sourceSession: { sessionId: owner, shortId: owner, current: true },
  };
}

function props(node: any): Record<string, any> {
  const key = Object.keys(node ?? {}).find((key) => key.startsWith("__reactProps$"));
  return key ? node[key] : {};
}

function nodes(node: any, tag: string): any[] {
  return [
    ...(node.tagName === tag ? [node] : []),
    ...(node.childNodes ?? []).flatMap((child: any) => nodes(child, tag)),
  ];
}

function text(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? "";
  return node.childNodes?.length ? node.childNodes.map(text).join("") : (node.textContent ?? "");
}

function api(overrides: Record<string, unknown>) {
  ensureMiniDom();
  Object.assign(window, {
    codeshell: {
      listBackgroundWork: async () => ({ items: [shell("a"), shell("b")] }),
      ...overrides,
    },
  });
}

async function render(sessionId: string | null = "session", active = true) {
  await act(async () => {
    root?.render(<BackgroundShellPanel sessionId={sessionId} active={active} />);
    await flushMicrotasks();
  });
}

async function mount(sessionId: string | null = "session", active = true) {
  const container = document.createElement("div");
  root = createRoot(container);
  await render(sessionId, active);
  return container;
}

async function clickShell(container: any, id: string) {
  const button = nodes(container, "BUTTON").find((node) => props(node).title === `command-${id}`);
  expect(button).toBeDefined();
  await act(async () => {
    props(button).onClick();
    await flushMicrotasks();
  });
}

async function filesChanged() {
  await act(async () => {
    window.dispatchEvent(new Event("codeshell:files-changed"));
    await flushMicrotasks();
  });
}

describe("BackgroundShellPanel request ownership", () => {
  test("keeps subagent status fresh without exposing transcript navigation", async () => {
    let child: Extract<BackgroundWorkInfo, { kind: "subagent" }> = {
      kind: "subagent",
      agentId: "background-child",
      description: "Read the background document",
      agentType: "explorer",
      status: "running",
      startedAt: 1,
      sourceSession: { sessionId: "original-parent", shortId: "original", current: false },
    };
    const requests: unknown[] = [];
    api({
      listBackgroundWork: async (sessionId: string, options: unknown) => {
        requests.push({ sessionId, options });
        return { items: [child] };
      },
    });
    const container = await mount("viewed-parent");
    const row = () => nodes(container, "LI").find((node) => text(node).includes(child.description));
    expect(text(row())).toContain("original");
    expect(text(row())).toContain("explorer");
    expect(text(row())).toMatch(/运行中|running/i);
    expect(nodes(row(), "BUTTON")).toHaveLength(0);
    expect(nodes(row(), "A")).toHaveLength(0);
    expect(requests).toEqual([{ sessionId: "viewed-parent", options: { scope: "all" } }]);

    child = { ...child, status: "completed", finishedAt: 2 };
    await filesChanged();
    expect(text(row())).toMatch(/已完成|completed/i);
    expect(nodes(row(), "BUTTON")).toHaveLength(0);
  });

  test("a late output from the previous shell cannot replace the selected shell", async () => {
    const a = deferred<{ header: string; text: string }>();
    const b = deferred<{ header: string; text: string }>();
    api({
      backgroundShellOutput: (_owner: string, id: string) => (id === "a" ? a.promise : b.promise),
    });
    const container = await mount();
    await clickShell(container, "a");
    await clickShell(container, "b");
    await act(async () => {
      b.resolve({ header: "B", text: "output-b" });
      await flushMicrotasks();
    });
    await act(async () => {
      a.resolve({ header: "A", text: "output-a" });
      await flushMicrotasks();
    });
    expect(text(container)).toContain("output-b");
    expect(text(container)).not.toContain("output-a");
  });

  test("an obsolete output failure cannot stop the current shell's loading state", async () => {
    const a = deferred<{ header: string; text: string }>();
    const b = deferred<{ header: string; text: string }>();
    api({
      backgroundShellOutput: (_owner: string, id: string) => (id === "a" ? a.promise : b.promise),
    });
    const container = await mount();
    await clickShell(container, "a");
    await clickShell(container, "b");
    await act(async () => {
      a.reject(new Error("old shell gone"));
      await flushMicrotasks();
    });
    expect(text(container)).not.toContain("old shell gone");
    expect(nodes(container, "PRE")).toHaveLength(0);
    await act(async () => {
      b.resolve({ header: "", text: "current output" });
      await flushMicrotasks();
    });
    expect(text(container)).toContain("current output");
  });

  test("a late list failure from another session cannot erase the current work", async () => {
    const first = deferred<{ items: BackgroundWorkInfo[] }>();
    api({
      listBackgroundWork: (id: string) =>
        id === "first" ? first.promise : Promise.resolve({ items: [shell("current", id)] }),
    });
    const container = await mount("first");
    await render("next");
    await act(async () => {
      first.reject(new Error("old worker stopped"));
      await flushMicrotasks();
    });
    expect(text(container)).toContain("command-current");
    expect(text(container)).not.toContain("old worker stopped");
  });

  test("a vanished shell invalidates its pending output even if it later reappears", async () => {
    let visible = true;
    const old = deferred<{ header: string; text: string }>();
    let reads = 0;
    api({
      listBackgroundWork: async () => ({ items: visible ? [shell("a")] : [] }),
      backgroundShellOutput: () =>
        ++reads === 1 ? old.promise : Promise.resolve({ header: "", text: "new shell output" }),
    });
    const container = await mount();
    await clickShell(container, "a");
    visible = false;
    await filesChanged();
    visible = true;
    await filesChanged();
    await clickShell(container, "a");
    await act(async () => {
      old.resolve({ header: "", text: "reaped shell output" });
      await flushMicrotasks();
    });
    expect(text(container)).toContain("new shell output");
    expect(text(container)).not.toContain("reaped shell output");
  });

  test("a kept-mounted hidden panel defers reads and refreshes when shown", async () => {
    let reads = 0;
    api({
      listBackgroundWork: async () => {
        reads += 1;
        return { items: [] };
      },
    });
    await mount("session", false);
    await filesChanged();
    expect(reads).toBe(0);
    await render("session", true);
    expect(reads).toBe(1);
    await render("session", false);
    await filesChanged();
    expect(reads).toBe(1);
  });
});

test("a command left running by an earlier process can be stopped", async () => {
  const row = shell("left") as Extract<BackgroundWorkInfo, { kind: "shell" }>;
  row.shell = { ...row.shell, status: "orphaned", exitCode: null };
  const stopped: string[][] = [];
  api({
    listBackgroundWork: async () => ({ items: [row] }),
    killBackgroundShell: async (...target: string[]) => {
      stopped.push(target);
      row.shell = { ...row.shell, status: "killed" };
    },
  });
  const container = await mount();
  const stop = () => nodes(container, "BUTTON").find((node) => props(node).title === "停止");
  expect(text(container)).toContain("上次遗留");
  await act(async () => {
    props(stop()).onClick();
    await flushMicrotasks();
  });
  expect(stopped).toEqual([["session", "left"]]);
  expect(stop()).toBeUndefined();
});

test("a Shell review belongs to the current owner and is deduplicated by execution, never by shell id", async () => {
  const row = shell("same") as Extract<BackgroundWorkInfo, { kind: "shell" }>;
  row.shell.shellDelivery = { workRef: "first", startedAt: 1 };
  const other = shell("same", "other") as typeof row;
  other.shell.shellDelivery = { workRef: "foreign", startedAt: 1 };
  const stale = shell("stale") as typeof row;
  stale.shell.shellDelivery = { workRef: "wrong", startedAt: 2 };
  api({
    listBackgroundWork: async (sessionId: string) => ({
      items: [row, other, stale],
      shellDeliveries:
        sessionId === "session"
          ? [
              { shellId: "same", ...row.shell.shellDelivery },
              { shellId: "same", workRef: "second", startedAt: 2 },
            ]
          : [],
    }),
  });
  const container = await mount();
  const buttons = () => nodes(container, "BUTTON").filter((n) => text(n) === "完整任务改动");
  expect(buttons()).toHaveLength(2);
  await render("third");
  expect(buttons()).toHaveLength(0);
});
