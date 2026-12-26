import { expect, jest, test } from "bun:test";
import React, { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { historyBridge } from "../../scripts/history-page-fixture";
import { textOf } from "./test-utils/focusFake";
import { ensureMiniDom, flushMicrotasks } from "./test-utils/renderHook";
import { ToastProvider, useToastHistory } from "./ui/ToastProvider";
import { installDesktopSessions } from "./session-connection";
import { WorkbenchDirectoryGate } from "./WorkbenchDirectoryGate";
import { workbenchDirectory as directory } from "./workbenchDirectory";

test("a replacement port preserves the mounted draft only within the same authorized scope", async () => {
  ensureMiniDom();
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  let projects = ["p"];
  let hold: Promise<void> | undefined;
  const host = historyBridge({ rows: () => [], projects: () => projects, list: async () => hold });
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { sessionV3: host.bridge },
  });
  const owner = installDesktopSessions();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const lifecycle: string[] = [];
  function Panel() {
    useEffect(() => {
      lifecycle.push("mount");
      return () => {
        lifecycle.push("close");
      };
    }, []);
    return <div>unsent</div>;
  }
  const draft = (id: string) =>
    directory.addDraft(
      "p",
      { id, createdAt: 1, updatedAt: 1, title: id, pendingFirstRun: true },
      true,
    );
  const blocked = () => (container.children[0] as HTMLElement).getAttribute("inert") !== null;
  const selected = () => directory.project("p").activeSessionId;
  const transition = async (send: () => void) => {
    await act(async () => {
      send();
      await flushMicrotasks();
    });
  };
  try {
    await transition(() =>
      root.render(
        <WorkbenchDirectoryGate>
          <Panel />
        </WorkbenchDirectoryGate>,
      ),
    );
    expect(lifecycle).toEqual(["mount"]);
    expect(blocked()).toBe(false);
    draft("draft");
    await transition(() => host.send({ type: "disconnected" }));
    expect(lifecycle).toEqual(["mount"]);
    expect(selected()).toBe("draft");
    expect(blocked()).toBe(true);
    const pending = Promise.withResolvers<void>();
    hold = pending.promise;
    await transition(() => host.ready());
    expect(lifecycle).toEqual(["mount"]);
    expect(selected()).toBe("draft");
    expect(blocked()).toBe(true);
    await transition(() => pending.resolve());
    expect(blocked()).toBe(false);
    expect(lifecycle).toEqual(["mount"]);
    expect(selected()).toBe("draft");
    await transition(() =>
      host.send({
        type: "notice",
        notice: { method: "session-v2/accessRevoked", params: { sessionId: "draft" } },
      }),
    );
    expect(directory.project("p").sessions).toEqual([]);
    expect(selected()).toBeNull();
    draft("gone");
    projects = ["other"];
    await transition(() => host.ready());
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount"]);
    projects = ["p"];
    await transition(() => host.ready());
    draft("private");
    await transition(() => host.ready("different-host"));
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount", "close", "mount"]);
    draft("different-document");
    await transition(() => host.ready("different-host", 2));
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount", "close", "mount", "close", "mount"]);
    draft("retired");
    await transition(() => host.send({ type: "unbound" }));
    expect(directory.project("p").sessions).toEqual([]);
    expect(lifecycle).toEqual(["mount", "close", "mount", "close", "mount", "close"]);
  } finally {
    await act(async () => root.unmount());
    owner.dispose();
    directory.disconnect();
    document.body.removeChild(container);
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  }
});

test("a window whose first reads fail lists its Sessions as soon as the Host answers", async () => {
  ensureMiniDom();
  jest.useFakeTimers();
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  let failing: string | undefined = "initialize";
  const host = historyBridge({
    rows: () => [{ id: "kept", updatedAt: 1 }],
    read(method) {
      if (method === failing) throw Object.assign(Error("not ready"), { code: -32012 });
    },
  });
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { sessionV3: host.bridge },
  });
  const owner = installDesktopSessions();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const lifecycle: string[] = [];
  function Panel() {
    useEffect(() => {
      lifecycle.push("mount");
      return () => {
        lifecycle.push("close");
      };
    }, []);
    return <div>unsent</div>;
  }
  const step = (run: () => void) =>
    act(async () => {
      run();
      for (let i = 0; i < 10; i++) await flushMicrotasks();
    });
  const wait = () => step(() => jest.advanceTimersByTime(5_000));
  const failed = () => textOf(container).includes("原有记录已保留");
  const listed = () => directory.project("p").sessions.map((session) => session.id);
  try {
    await step(() =>
      root.render(
        <WorkbenchDirectoryGate>
          <Panel />
        </WorkbenchDirectoryGate>,
      ),
    );
    expect(failed()).toBe(true);
    await wait();
    expect(failed()).toBe(true);
    failing = "session-v2/sessions/list";
    await wait();
    expect(failed()).toBe(true);
    expect(lifecycle).toEqual([]);
    failing = undefined;
    await wait();
    expect(failed()).toBe(false);
    expect(listed()).toEqual(["kept"]);
    expect(lifecycle).toEqual(["mount"]);

    // The Host restarts, and is not ready at once this time either.
    for (const method of ["initialize", "session-v2/sessions/list"]) {
      failing = method;
      await step(() => host.send({ type: "disconnected" }));
      await step(() => host.ready());
      expect(failed()).toBe(true);
      failing = undefined;
      await wait();
      expect(failed()).toBe(false);
    }
    expect(listed()).toEqual(["kept"]);
    expect(lifecycle).toEqual(["mount"]);
  } finally {
    await act(async () => root.unmount());
    owner.dispose();
    directory.disconnect();
    document.body.removeChild(container);
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
    jest.useRealTimers();
  }
});

test("the window says that Sessions come back, and keeps the names of those that did not", async () => {
  ensureMiniDom();
  const before = Object.getOwnPropertyDescriptor(window, "codeshell");
  const host = historyBridge({ rows: () => [] });
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { sessionV3: host.bridge },
  });
  const owner = installDesktopSessions();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let details: (string | undefined)[] = [];
  function History() {
    details = useToastHistory()!.history.map((entry) => entry.detail);
    return null;
  }
  const step = (run: () => void) =>
    act(async () => {
      run();
      for (let i = 0; i < 10; i++) await flushMicrotasks();
    });
  const progress = { restored: 1, refused: [], legacy: 0, replaced: true, first: true, more: true };
  try {
    // The port is ready before the page is.
    host.send({ type: "restored", progress });
    await step(() =>
      root.render(
        <ToastProvider>
          <WorkbenchDirectoryGate>
            <History />
          </WorkbenchDirectoryGate>
        </ToastProvider>,
      ),
    );
    expect(textOf(container)).toContain("正在恢复会话列表…");
    await step(() =>
      host.send({
        type: "restored",
        progress: {
          ...progress,
          restored: 3,
          legacy: 2,
          more: false,
          refused: [
            { sessionId: "copied", reason: "moved" },
            { sessionId: "torn", reason: "unreadable" },
          ],
        },
      }),
    );
    expect(textOf(container)).toContain("已恢复 3 个会话，2 个没有恢复。");
    for (const part of ["原文件已移到隔离文件夹保留", "copied: ", "torn: ", "另有 2 个旧版会话"])
      expect(details.join()).toContain(part);
    // Without a damaged file there is none to keep, but the same choices are gone.
    await step(() =>
      host.send({ type: "restored", progress: { ...progress, replaced: false, more: false } }),
    );
    expect(textOf(container)).toContain("已恢复 1 个会话。");
    expect(details).toContain("自定义标题、置顶、模型和权限选择、排队的消息可能需要重新设置。");
  } finally {
    await act(async () => root.unmount());
    owner.dispose();
    directory.disconnect();
    document.body.removeChild(container);
    if (before) Object.defineProperty(window, "codeshell", before);
    else Reflect.deleteProperty(window, "codeshell");
  }
});
