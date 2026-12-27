import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SessionsView } from "./SessionsView";
import { historyBridge, type HistorySeed as Seed } from "../../../scripts/history-page-fixture";
import { installDesktopSessions } from "../session-connection";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";

function descendants(node: Element): Element[] {
  return [node, ...Array.from(node.children).flatMap(descendants)];
}
function props(node: Element): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? (node as unknown as Record<string, any>)[key] : {};
}
function textOf(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? (node as Text).data ?? "";
  const children = Array.from(node.childNodes);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}
function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const FIRST: Seed = {
  id: "first-session",
  updatedAt: 2000,
};
const SECOND: Seed = {
  ...FIRST,
  id: "second-session",
};

describe("SessionsView editing and recovery", () => {
  let root: Root;
  let container: HTMLElement;
  let storageBefore: PropertyDescriptor | undefined;
  let codeshellBefore: PropertyDescriptor | undefined;
  let inputPrototype: object;
  let selectBefore: PropertyDescriptor | undefined;
  const selectedInputs: HTMLInputElement[] = [];
  let sessions: Seed[];
  let titles: Record<string, string>;
  let readFailure: string | null;
  let host: ReturnType<typeof historyBridge>;
  let projects: string[];
  let read: NonNullable<Parameters<typeof historyBridge>[0]["read"]>;
  const operations: string[] = [];
  let reads: number;
  const operationReviews: string[] = [];
  const renames: Array<{ id: string; title: string; result: ReturnType<typeof deferred> }> = [];
  const deletes: Array<{ id: string; result: ReturnType<typeof deferred> }> = [];

  beforeEach(() => {
    ensureMiniDom();
    inputPrototype = Object.getPrototypeOf(document.createElement("input"));
    selectBefore = Object.getOwnPropertyDescriptor(inputPrototype, "select");
    selectedInputs.length = 0;
    // MiniDOM tracks focus but omits text selection. Model this browser method
    // locally so entering an editor can also be checked without changing production code.
    Object.defineProperty(inputPrototype, "select", {
      configurable: true,
      value(this: HTMLInputElement) {
        selectedInputs.push(this);
      },
    });
    storageBefore = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    codeshellBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => null },
    });
    sessions = [FIRST, SECOND];
    titles = { [FIRST.id]: "Alpha review", [SECOND.id]: "Beta planning" };
    readFailure = null;
    projects = ["p"];
    read = () => {};
    reads = 0;
    operations.length = 0;
    operationReviews.length = 0;
    renames.length = 0;
    deletes.length = 0;
    host = historyBridge({
      projects: () => projects,
      rows: () => sessions.map((s) => ({ ...s, title: titles[s.id] || s.title })),
      read: (method, p) => read(method, p),
      list: async (p) => {
        reads++;
        expect(p.includeArchived).toBe(true);
        expect(p.limit).toBe(64);
        if (readFailure) throw Error(readFailure);
      },
      rename: async ({ sessionId: id, customTitle, operationId }) => {
        operations.push(operationId);
        const title = customTitle ?? "";
        const result = deferred();
        renames.push({ id, title, result });
        await result.promise;
        if (customTitle === null) delete titles[id];
        else titles[id] = title;
      },
    });
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        sessionV3: host.bridge,
        deleteSession: (id: string) => {
          const result = deferred();
          deletes.push({ id, result });
          return result.promise.then(() => {
            sessions = sessions.filter((session) => session.id !== id);
          });
        },
        operationResolution: {
          review: async (id: string) => {
            operationReviews.push(id);
            return { reviewToken: "fixture-review", records: [], truncated: false };
          },
        },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
    document.body.removeChild(container);
    if (selectBefore) Object.defineProperty(inputPrototype, "select", selectBefore);
    else Reflect.deleteProperty(inputPrototype, "select");
    if (storageBefore) Object.defineProperty(globalThis, "localStorage", storageBefore);
    else Reflect.deleteProperty(globalThis, "localStorage");
    if (codeshellBefore) Object.defineProperty(window, "codeshell", codeshellBefore);
    else Reflect.deleteProperty(window, "codeshell");
  });

  const nodes = () => descendants(container);
  const button = (text: string, index = 0) =>
    nodes().filter((node) => node.tagName === "BUTTON" && textOf(node) === text)[
      index
    ] as HTMLButtonElement;
  const search = () =>
    nodes().find(
      (node) => node.tagName === "INPUT" && props(node).type === "search",
    ) as HTMLInputElement;
  const editor = () =>
    nodes().find((node) => node.tagName === "INPUT" && props(node)["aria-label"] === "会话标题") as
      | HTMLInputElement
      | undefined;
  const rows = () => nodes().filter((node) => node.tagName === "LI");
  const render = async (
    onNewSession?: () => void,
    notifications: Pick<
      React.ComponentProps<typeof SessionsView>,
      "onSessionRenamed" | "onSessionDeleted" | "onOpenSession"
    > = {},
  ) => {
    await act(async () => {
      root.render(<SessionsView onNewSession={onNewSession} {...notifications} />);
      await flushMicrotasks();
    });
  };
  const click = async (node: HTMLElement) => {
    node.focus();
    await act(async () => {
      props(node).onClick({ currentTarget: node });
      await flushMicrotasks();
    });
    // Browsers move focus to body when React removes the focused button
    // (for example a retry action); MiniDOM does not implement that behavior.
    if (!document.body.contains(document.activeElement)) document.body.focus();
  };
  const change = async (node: Element, value: string) => {
    await act(async () => {
      props(node).onChange({ target: { value } });
      await flushMicrotasks();
    });
  };
  const key = async (value: string, composing = false, keyCode = 0) => {
    await act(async () => {
      props(editor()!).onKeyDown({
        key: value,
        nativeEvent: { isComposing: composing },
        keyCode,
        preventDefault() {},
        stopPropagation() {},
      });
      await flushMicrotasks();
    });
  };
  const finish = async (result: ReturnType<typeof deferred>, failure?: string) => {
    await act(async () => {
      if (failure) result.reject(new Error(failure));
      else result.resolve();
      await flushMicrotasks();
    });
  };

  test("searches titles and IDs, distinguishes no results, and clears back to the field", async () => {
    await render();
    expect(textOf(container)).toContain("会话管理");
    expect(button("新会话")).toBeUndefined();
    expect(rows()).toHaveLength(2);
    await change(search(), " BETA ");
    expect(rows()).toHaveLength(1);
    expect(textOf(rows()[0])).toContain(SECOND.id);
    await change(search(), "first-session");
    expect(textOf(rows()[0])).toContain("Alpha review");
    await change(search(), "missing");
    expect(rows()).toHaveLength(0);
    expect(textOf(container)).toContain("暂无匹配的会话");
    await click(button("清空搜索"));
    expect(props(search()).value).toBe("");
    expect(document.activeElement === search()).toBe(true);
    expect(rows()).toHaveLength(2);
    expect(reads).toBe(1);
  });

  test("ordinary sessions expose external-write review only after that session's explicit request", async () => {
    await render();
    expect(operationReviews).toEqual([]);
    expect(rows().map((row) => props(row)["data-session-id"])).toEqual([FIRST.id, SECOND.id]);
    await click(button("外部写入人工处理", 1));
    expect(operationReviews).toEqual([SECOND.id]);
    expect(textOf(rows()[0])).not.toContain("没有需要人工处理的已发送写入。");
    expect(textOf(rows()[1])).toContain("没有需要人工处理的已发送写入。");
  });

  test("shows and searches durable session titles before any UI-side rename exists", async () => {
    sessions = [
      { ...FIRST, title: "持久化会话标题" },
      { ...SECOND, title: "Original title" },
    ];
    titles = { [SECOND.id]: "Renamed title" };
    await render();
    expect(textOf(rows()[0])).toContain("持久化会话标题");
    expect(textOf(rows()[1])).toContain("Renamed title");
    await change(search(), "持久化");
    expect(rows()).toHaveLength(1);
    await click(button("重命名"));
    expect(props(editor()!).value).toBe("持久化会话标题");
  });

  test("focuses editing, preserves drafts on blur and IME keys, and cancels without a write", async () => {
    await render();
    await click(button("重命名"));
    expect(document.activeElement === editor()).toBe(true);
    expect(selectedInputs.at(-1) === editor()).toBe(true);
    await change(editor()!, "未保存的草稿");
    button("保存").focus();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(renames).toHaveLength(0);
    expect(props(editor()!).value).toBe("未保存的草稿");
    editor()!.focus();
    await key("Enter", true);
    await key("Escape", true);
    await key("Enter", false, 229);
    expect(renames).toHaveLength(0);
    expect(editor()).toBeDefined();
    await key("Escape");
    expect(editor()).toBeUndefined();
    expect(document.activeElement === button("重命名")).toBe(true);
    await click(button("重命名"));
    expect(props(editor()!).value).toBe("Alpha review");
    await click(button("取消"));
    expect(renames).toHaveLength(0);
    expect(document.activeElement === button("重命名")).toBe(true);
  });

  test("clearing a renamed title restores the durable title immediately and after refresh", async () => {
    sessions = [{ ...FIRST, title: "Durable title" }];
    const notifications: Array<[string, string]> = [];
    await render(undefined, { onSessionRenamed: (id, title) => notifications.push([id, title]) });
    await click(button("重命名"));
    await change(editor()!, "");
    await key("Enter");
    expect(renames[0].title).toBe("");
    await finish(renames[0].result);
    expect(titles[FIRST.id]).toBeUndefined();
    expect(textOf(rows()[0])).toContain("Durable title");
    expect(notifications).toEqual([[FIRST.id, "Durable title"]]);
    await click(button("刷新"));
    expect(textOf(rows()[0])).toContain("Durable title");
  });

  test("deduplicates pending Enter saves and preserves a failed draft for a successful retry", async () => {
    const notifications: Array<[string, string]> = [];
    await render(undefined, { onSessionRenamed: (id, title) => notifications.push([id, title]) });
    await click(button("重命名"));
    await change(editor()!, "  Updated review  ");
    await key("Enter");
    await key("Enter");
    expect(renames).toHaveLength(1);
    expect(renames[0].id).toBe(FIRST.id);
    expect(renames[0].title).toBe("Updated review");
    expect(notifications).toEqual([]);
    expect(props(editor()!).readOnly).toBe(true);
    await finish(renames[0].result, "disk is read-only");
    expect(props(editor()!).value).toBe("  Updated review  ");
    expect(props(editor()!)["aria-invalid"]).toBe(true);
    expect(textOf(container)).toContain("标题未保存，草稿已保留：disk is read-only");
    expect(notifications).toEqual([]);
    expect(document.activeElement === editor()).toBe(true);
    await click(button("保存"));
    expect(renames).toHaveLength(2);
    expect(operations[0]).toBeTruthy();
    expect(operations[1]).toBe(operations[0]);
    await finish(renames[1].result);
    expect(editor()).toBeUndefined();
    expect(textOf(rows()[0])).toContain("Updated review");
    expect(notifications).toEqual([[FIRST.id, "Updated review"]]);
    expect(document.activeElement === button("重命名")).toBe(true);
  });

  test("returns to search when the renamed row no longer matches the filter", async () => {
    await render();
    await change(search(), "Alpha");
    await click(button("重命名"));
    await change(editor()!, "Renamed session");
    await key("Enter");
    await finish(renames[0].result);
    expect(rows()).toHaveLength(0);
    expect(document.activeElement === search()).toBe(true);
  });

  test("a completed save does not steal focus from another control", async () => {
    await render(() => undefined);
    await click(button("重命名"));
    await change(editor()!, "New title");
    await key("Enter");
    const destination = button("新会话");
    destination.focus();
    await finish(renames[0].result);
    expect(document.activeElement === destination).toBe(true);
  });

  test("shows delete failures, retries the same ID once, and focuses search after removal", async () => {
    const notifications: string[] = [];
    await render(undefined, { onSessionDeleted: (id) => notifications.push(id) });
    const remove = button("删除");
    await click(remove);
    expect(deletes).toHaveLength(0);
    expect(document.activeElement === button("取消")).toBe(true);
    await click(button("确认删除"));
    await click(button("确认删除"));
    expect(deletes).toHaveLength(1);
    expect(notifications).toEqual([]);
    await finish(deletes[0].result, "file is locked");
    expect(rows()).toHaveLength(2);
    expect(notifications).toEqual([]);
    expect(textOf(container)).toContain("删除失败：file is locked");
    await click(button("重试"));
    expect(deletes).toHaveLength(2);
    expect(deletes[1].id).toBe(FIRST.id);
    await finish(deletes[1].result);
    expect(rows()).toHaveLength(1);
    expect(notifications).toEqual([FIRST.id]);
    expect(textOf(rows()[0])).toContain(SECOND.id);
    expect(document.activeElement === search()).toBe(true);
  });

  test("a busy directory subscription during registration refreshes the same loaded scope", async () => {
    sessions = [];
    await render();
    expect(rows()).toHaveLength(0);
    sessions = [FIRST];
    let subscriptions = 0;
    read = (method) => {
      if (method === "session-v2/sessions/subscribeDirectory" && ++subscriptions === 1)
        throw Object.assign(Error("busy"), { code: -32012 });
    };
    await click(button("刷新"));
    expect(subscriptions).toBe(2);
    expect(rows()).toHaveLength(1);
    expect(textOf(rows()[0])).toContain("Alpha review");
    expect(textOf(container)).not.toContain("会话记录暂时无法读取");
  });

  test("retries initial and refresh read failures while preserving a loaded list", async () => {
    readFailure = "offline";
    await render();
    expect(textOf(container)).toContain("无法读取会话: offline");
    expect(textOf(container)).not.toContain("还没有会话记录");
    readFailure = null;
    await click(button("重试"));
    expect(rows()).toHaveLength(2);
    readFailure = "temporarily unavailable";
    await click(button("刷新"));
    expect(rows()).toHaveLength(2);
    expect(textOf(container)).toContain("temporarily unavailable");
    readFailure = null;
    await click(button("重试"));
    expect(textOf(container)).not.toContain("temporarily unavailable");
    expect(reads).toBe(4);
  });

  test.each(["rename", "delete"] as const)(
    "notifies the host when a pending %s succeeds after leaving the page",
    async (operation) => {
      const notifications: unknown[] = [];
      await render(undefined, {
        onSessionRenamed: (id, title) => notifications.push({ id, title }),
        onSessionDeleted: (id) => notifications.push({ id }),
      });
      if (operation === "rename") {
        await click(button("重命名"));
        await change(editor()!, "Synced title");
        await key("Enter");
      } else {
        await click(button("删除"));
        await click(button("确认删除"));
      }
      await act(async () => root.render(null));
      expect(notifications).toEqual([]);
      await finish(operation === "rename" ? renames[0].result : deletes[0].result);
      expect(notifications).toEqual([
        operation === "rename" ? { id: FIRST.id, title: "Synced title" } : { id: FIRST.id },
      ]);
    },
  );

  test("requires confirmation and restores the original delete control when cancelled", async () => {
    await render();
    const remove = button("删除");
    await click(remove);
    expect(textOf(container)).toContain("此操作无法撤销");
    expect(deletes).toHaveLength(0);
    await click(button("取消"));
    expect(button("确认删除")).toBeUndefined();
    expect(document.activeElement === remove).toBe(true);
    expect(deletes).toHaveLength(0);
  });

  test("opens the selected ID once, reports failure, and permits retry", async () => {
    const opens: Array<{ id: string; result: ReturnType<typeof deferred> }> = [];
    await render(undefined, {
      onOpenSession: (id) => {
        const result = deferred();
        opens.push({ id, result });
        return result.promise;
      },
    });
    await click(button("打开会话"));
    await click(button("正在打开…"));
    expect(opens.map((request) => request.id)).toEqual([FIRST.id]);
    await finish(opens[0].result, "workspace unavailable");
    expect(textOf(rows()[0])).toContain("无法打开会话：workspace unavailable");
    await click(button("打开会话"));
    await finish(opens[1].result);
    expect(textOf(container)).not.toContain("workspace unavailable");
  });

  test("a failed second directory page retains both Host titles until retry", async () => {
    sessions = [
      { ...FIRST, title: "Durable title" },
      SECOND,
      ...Array.from({ length: 64 }, (_, i) => ({ id: "z" + i, updatedAt: 0 })),
    ];
    delete titles[FIRST.id];
    await render();
    expect(reads).toBe(2);
    expect(textOf(rows()[0])).toContain("Durable title");
    titles[FIRST.id] = "Alpha review";
    read = (method, p) => {
      if (method === "session-v2/sessions/list" && p.cursor) throw Error("second page unavailable");
    };
    await click(button("刷新"));
    expect(rows()).toHaveLength(50);
    expect(textOf(rows()[0])).toContain("Durable title");
    expect(textOf(rows()[1])).toContain("Beta planning");
    expect(textOf(container)).toContain("second page unavailable");
    read = () => {};
    await click(button("重试"));
    expect(textOf(rows()[0])).toContain("Alpha review");
    expect(textOf(container)).not.toContain("second page unavailable");
  });

  test("searches an archived last project and actual unassigned grant, ignoring nested rows", async () => {
    projects = ["p", "session-v2:unassigned", "last"];
    sessions = [
      FIRST,
      { ...SECOND, projectId: projects[1] },
      { id: "archived", updatedAt: 3000, projectId: "last", archivedAt: 4000 },
      { id: "nested", updatedAt: 6000, parentSessionId: FIRST.id },
    ];
    await render();
    expect(reads).toBe(3);
    expect(rows()).toHaveLength(3);
    expect(textOf(rows()[0])).toContain("archived");
    await change(search(), "Beta");
    expect(textOf(rows()[0])).toContain(SECOND.id);
  });

  test("revocation fences a late rename, and only a later list brings the row back", async () => {
    const changed: string[] = [];
    await render(undefined, { onSessionRenamed: (id) => changed.push(id) });
    await click(button("重命名"));
    await change(editor()!, "Late");
    await key("Enter");
    await act(async () =>
      host.send({
        type: "notice",
        notice: { method: "session-v2/accessRevoked", params: { sessionId: FIRST.id } },
      }),
    );
    expect(editor()).toBeUndefined();
    await finish(renames[0].result);
    expect(rows()).toHaveLength(1);
    expect(textOf(container)).not.toContain("Late");
    await click(button("刷新"));
    expect(rows()).toHaveLength(2);
    expect(changed).toEqual([]);
  });

  test("sorts and paginates the full result set, and resets pagination for multiword search", async () => {
    sessions = Array.from({ length: 121 }, (_, index) => ({
      ...FIRST,
      id: `session-${String(index).padStart(3, "0")}`,
      updatedAt: index,
      title: index === 120 ? "Alpha project review" : `Session ${index}`,
    }));
    titles = {};
    await render();
    expect(rows()).toHaveLength(50);
    expect(textOf(rows()[0])).toContain("session-120");
    await click(button("下一页"));
    expect(rows()).toHaveLength(50);
    expect(textOf(rows()[0])).toContain("session-070");
    await click(button("下一页"));
    expect(rows()).toHaveLength(21);
    expect(textOf(container)).toContain("第 3 / 3 页");
    await change(search(), "review alpha");
    expect(rows()).toHaveLength(1);
    expect(textOf(rows()[0])).toContain("session-120");
    await change(search(), "");
    const sortControl = nodes().find((node) => node.tagName === "SELECT")!;
    await change(sortControl, "oldest");
    expect(textOf(rows()[0])).toContain("session-000");
  });

  test("renders invalid historical dates without crashing the page", async () => {
    sessions = [{ ...FIRST, updatedAt: Number.MAX_SAFE_INTEGER }];
    await render();
    expect(rows()).toHaveLength(1);
    expect(textOf(container)).toContain("更新时间未知");
  });

  test("reads a historical transcript without opening a workspace and preserves it on refresh failure", async () => {
    const reads: unknown[] = [];
    let fail = false;
    read = (method, p) => {
      if (method === "session-v2/sessions/open") reads.push([p.sessionId, p.initialTurnsPage]);
      if (method === "session-v2/turns/list") reads.push([p.sessionId, p.cursor, p.sortDirection]);
      if (fail && method === "session-v2/sessions/changes") throw Error("historical read failed");
    };
    let opened = false;
    await render(undefined, {
      onOpenSession: () => {
        opened = true;
      },
    });
    await click(button("查看记录"));
    await act(async () => {
      await import("./SessionHistoryDetail");
      await flushMicrotasks();
      // React.lazy settles its own promise chain after the module does; on a busy
      // CI runner that can take a few macrotasks. Wait (bounded) for its first read.
      for (let tick = 0; tick < 50 && reads.length === 0; tick++)
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(reads).toEqual([[FIRST.id, { itemsView: "full", limit: 10 }]]);
    expect(opened).toBe(false);
    expect(textOf(container)).toContain("只读历史记录");
    expect(textOf(container)).toContain("Historical transcript from original storage");
    await click(button("更早的消息"));
    expect(reads[1]).toEqual([FIRST.id, "older", "desc"]);
    expect(textOf(container)).toContain("Earlier answer");
    fail = true;
    await click(button("刷新"));
    expect(textOf(container)).toContain("无法加载消息");
    expect(textOf(container)).toContain("Earlier answer");
    fail = false;
    await click(button("重试"));
    expect(textOf(container)).not.toContain("无法加载消息");
    expect(textOf(container)).toContain("Historical transcript from original storage");
    await click(button("返回会话历史"));
    expect(rows()).toHaveLength(2);
    expect(document.activeElement).toBe(search());
  });

  test("falls back to read-only history when the retained session cannot be resumed", async () => {
    sessions = [{ ...FIRST, archivedAt: 3000 }];
    await render(undefined, { onOpenSession: async () => false });
    await click(button("打开会话"));
    await act(async () => {
      await import("./SessionHistoryDetail");
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("只读历史记录");
    expect(textOf(container)).toContain("Historical transcript from original storage");
  });

  test("viewing, leaving and reopening while a read is pending never changes the workbench", async () => {
    const owner = installDesktopSessions();
    try {
      await owner.ready();
      const active = await owner.client.open(FIRST.id);
      const hold = deferred();
      read = (m, p) => {
        if (m === "session-v2/sessions/open" && p.sessionId === FIRST.id) return hold.promise;
      };
      await render();
      await click(button("查看记录"));
      await click(button("返回会话历史"));
      await click(button("查看记录", 1));
      expect(textOf(container)).toContain("Beta planning");
      expect(textOf(container)).toContain("Current answer");
      await finish(hold);
      expect(textOf(container)).not.toContain("Alpha review");
      expect(owner.client.current).toBe(active);
      await act(async () =>
        host.send({
          type: "notice",
          notice: { method: "session-v2/accessRevoked", params: { sessionId: SECOND.id } },
        }),
      );
      expect(textOf(container)).not.toContain("Current answer");
      expect(textOf(container)).not.toContain("Beta planning");
      expect(owner.client.current).toBe(active);
    } finally {
      owner.dispose();
    }
  });

  test("returns to the last populated page after deleting the final row on a page", async () => {
    sessions = Array.from({ length: 101 }, (_, index) => ({
      ...FIRST,
      id: `history-${index}`,
      updatedAt: index,
    }));
    titles = {};
    await render();
    await click(button("下一页"));
    await click(button("下一页"));
    expect(rows()).toHaveLength(1);
    expect(textOf(container)).toContain("第 3 / 3 页");
    await click(button("删除"));
    await click(button("确认删除"));
    await finish(deletes[0].result);
    expect(rows()).toHaveLength(50);
    expect(textOf(container)).toContain("第 2 / 2 页");
    expect(document.activeElement === search()).toBe(true);
  });
  test("loading, no projects, unavailable authority and legacy-only preload stay distinct", async () => {
    const hold = deferred();
    projects = [];
    read = (method) => (method === "session-v2/projects/list" ? hold.promise : undefined);
    await render();
    expect(textOf(container)).not.toContain("还没有会话记录");
    await finish(hold);
    expect(textOf(container)).toContain("还没有会话记录");
    expect(reads).toBe(0);
    projects = ["p"];
    read = (method) => {
      if (method === "session-v2/sessions/list")
        throw Object.assign(Error("busy"), { code: -32012 });
    };
    await click(button("刷新"));
    expect(textOf(container)).toContain("会话记录暂时无法读取");
    expect(textOf(container)).not.toContain("还没有会话记录");
    read = () => {};
    await click(button("重试"));
    expect(rows()).toHaveLength(2);
    await act(async () => root.render(null));
    let old = 0;
    Object.assign(window.codeshell, {
      sessionV3: undefined,
      listSessions: () => old++,
      listSessionTitles: () => old++,
    });
    await render();
    expect(textOf(container)).toContain("会话记录暂时无法读取");
    expect(old).toBe(0);
  });

  test("global notices update membership and a reconnect rediscovers all projects without stale history", async () => {
    await render();
    const extra = { id: "extra", title: "Posted", updatedAt: 4000 };
    await act(async () =>
      host.send({
        type: "notice",
        notice: {
          method: "session-v2/session/upserted",
          epoch: "e",
          params: { subscriptionId: "dir1", n: 1, directoryVersion: 2, session: host.row(extra) },
        },
      }),
    );
    expect(textOf(rows()[0])).toContain("Posted");
    await act(async () =>
      host.send({
        type: "notice",
        notice: {
          method: "session-v2/session/removed",
          epoch: "e",
          params: {
            subscriptionId: "dir1",
            n: 2,
            directoryVersion: 3,
            hostId: "host",
            sessionId: "extra",
          },
        },
      }),
    );
    expect(rows()).toHaveLength(2);
    await click(button("查看记录"));
    expect(textOf(container)).toContain("Current answer");
    const hold = deferred();
    read = (m) => (m === "session-v2/sessions/changes" ? hold.promise : undefined);
    await click(button("刷新"));
    await act(async () => host.send({ type: "disconnected" }));
    expect(textOf(container)).not.toContain("Current answer");
    expect(textOf(container)).not.toContain("Alpha review");
    projects = ["other"];
    sessions = [{ ...extra, projectId: "other" }];
    await act(async () => {
      host.ready("other-host");
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("Posted");
    await finish(hold);
    expect(textOf(container)).not.toContain("Current answer");
    expect(textOf(container)).not.toContain("Alpha review");
    expect(reads).toBe(2);
  });

  test("a changed draft gets a new identity and a late global notification cannot regress a committed title", async () => {
    await render();
    await click(button("重命名"));
    await change(editor()!, "one");
    await key("Enter");
    await finish(renames[0].result, "unknown");
    await change(editor()!, "two");
    await key("Enter");
    expect(operations[1]).not.toBe(operations[0]);
    await finish(renames[1].result);
    await act(async () =>
      host.send({
        type: "notice",
        notice: {
          method: "session-v2/session/upserted",
          epoch: "e",
          params: {
            subscriptionId: "dir1",
            n: 1,
            directoryVersion: 90,
            session: host.row({ ...FIRST, title: "one" }),
          },
        },
      }),
    );
    expect(textOf(rows()[0])).toContain("two");
    expect(textOf(rows()[0])).not.toContain("one");
    expect(reads).toBe(2);
  });

  test("a removal during a filtered edit unlocks the page and late completion cannot close a new editor", async () => {
    await render();
    await change(search(), "Alpha");
    await click(button("重命名"));
    await change(editor()!, "one");
    await key("Enter");
    await act(async () =>
      host.send({
        type: "notice",
        notice: {
          method: "session-v2/session/removed",
          epoch: "e",
          params: {
            subscriptionId: "dir1",
            n: 1,
            directoryVersion: 2,
            hostId: "host",
            sessionId: FIRST.id,
          },
        },
      }),
    );
    expect(props(search()).disabled).toBe(false);
    await change(search(), "");
    await click(button("重命名"));
    expect(props(editor()!).value).toBe("Beta planning");
    expect(props(editor()!).readOnly).toBe(false);
    await finish(renames[0].result);
    expect(props(editor()!).value).toBe("Beta planning");
  });

  test("a directory title change cannot hide the active filtered editor", async () => {
    await render();
    await change(search(), "Alpha");
    await click(button("重命名"));
    await change(editor()!, "unsaved");
    await act(async () =>
      host.send({
        type: "notice",
        notice: {
          method: "session-v2/session/upserted",
          epoch: "e",
          params: {
            subscriptionId: "dir1",
            n: 1,
            directoryVersion: 2,
            session: host.row({ ...FIRST, title: "other" }),
          },
        },
      }),
    );
    expect(props(editor()!).value).toBe("unsaved");
    await key("Escape");
    expect(rows()).toHaveLength(0);
    expect(document.activeElement).toBe(search());
  });
});
