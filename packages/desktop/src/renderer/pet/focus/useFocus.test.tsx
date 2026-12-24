import { afterEach, describe, expect, test } from "bun:test";
import React, { act, Activity } from "react";
import { createRoot } from "react-dom/client";
import type {
  FocusDaysView,
  FocusEditReply,
  FocusItem,
  FocusOrganizeStatus,
  FocusOverview,
} from "@cjhyy/code-shell-pet/browser";
import { ensureMiniDom, flushMicrotasks, waitForRender } from "../../test-utils/renderHook";
ensureMiniDom();
const { ToastProvider } = await import("../../ui/ToastProvider");
const { useFocus, useFocusView } = await import("./useFocus");
type FocusData = ReturnType<typeof useFocus>;

const ITEM: FocusItem = {
  id: "11111111-1111-4111-8111-111111111111",
  title: "手机 App",
  note: "",
  closed: false,
  revision: 2,
  createdAt: 1,
  updatedAt: 1,
};
const IDLE: FocusOrganizeStatus = { state: "idle" };
const RUNNING: FocusOrganizeStatus = {
  state: "running",
  trigger: "manual",
  startedAt: 5,
  batch: 0,
  batches: 0,
};
const IPC = "Error invoking remote method 'taskInbox:intent': Error: ";

function overview(title: string): FocusOverview {
  return {
    items: [{ ...ITEM, title, lastAt: 1, sessions: 0 }],
    other: { lastAt: 0, sessions: 0 },
    ignored: [],
    status: { left: 0, skipped: 0, bytes: 0, full: false },
  };
}

function textOf(node: unknown): string {
  const current = node as { data?: string; textContent?: string; childNodes?: unknown[] };
  if (current.data !== undefined) return current.data;
  const children = (current.childNodes ?? []).map(textOf).join("");
  return children || current.textContent || "";
}

const testWindow = window as unknown as Record<string, any>;
const original = testWindow.codeshell;
afterEach(() => {
  if (original === undefined) delete testWindow.codeshell;
  else testWindow.codeshell = original;
});

function install() {
  const fake = {
    reads: [] as unknown[],
    organizes: [] as string[],
    edits: [] as unknown[],
    listeners: new Set<() => void>(),
    read: async (_query: unknown): Promise<unknown> => overview("A"),
    organize: async (_action: string): Promise<FocusOrganizeStatus> => IDLE,
    edit: async (_input: unknown): Promise<FocusEditReply> => ({ status: "saved" }),
  };
  testWindow.codeshell = {
    taskInbox: {
      focusRead: (query: unknown) => {
        fake.reads.push(query);
        return fake.read(query);
      },
      focusOrganize: (action: string) => {
        fake.organizes.push(action);
        return fake.organize(action);
      },
      focusEdit: (input: unknown) => {
        fake.edits.push(input);
        return fake.edit(input);
      },
      onFocusChanged: (listener: () => void) => {
        fake.listeners.add(listener);
        return () => fake.listeners.delete(listener);
      },
    },
  };
  return fake;
}

async function mount(active: boolean) {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  const state = { current: undefined as unknown as FocusData };
  function Probe({ visible }: { visible: boolean }) {
    state.current = useFocus(visible);
    return null;
  }
  const render = (visible: boolean) =>
    act(async () => {
      root.render(
        <ToastProvider>
          <Probe visible={visible} />
        </ToastProvider>,
      );
      await flushMicrotasks();
    });
  await render(active);
  return { container, state, render, unmount: () => act(async () => root.unmount()) };
}

/** The day reports as `useFocusView` reads them; `mode` hides the view without unmounting it. */
async function mountDays(limit: number) {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  const state = { current: { view: null as FocusDaysView | null } };
  function Probe({ pages }: { pages: number }) {
    state.current = useFocusView({ view: "days", limit: pages }, 0);
    return null;
  }
  const render = (pages: number, mode: "visible" | "hidden" = "visible") =>
    act(async () => {
      root.render(
        <Activity mode={mode}>
          <Probe pages={pages} />
        </Activity>,
      );
      await flushMicrotasks();
    });
  await render(limit);
  return { state, render, unmount: () => act(async () => root.unmount()) };
}

function page(text: string): FocusDaysView {
  return { days: [{ day: "2026-12-08", text, records: [] }], more: true };
}

describe("useFocus", () => {
  test("reads when shown, again on each change notice, and never while hidden", async () => {
    const fake = install();
    const view = await mount(false);
    try {
      expect(fake.reads).toEqual([]);
      expect(fake.listeners.size).toBe(0);
      await view.render(true);
      await waitForRender("the overview", () => view.state.current.overview !== null);
      expect(fake.reads).toEqual([{ view: "overview" }]);
      expect(fake.organizes).toEqual(["status"]);
      expect(view.state.current.version).toBe(0);
      fake.read = async () => overview("B");
      await act(async () => {
        for (const listener of fake.listeners) listener();
        await flushMicrotasks();
      });
      await waitForRender(
        "the second read",
        () => view.state.current.overview?.items[0]?.title === "B",
      );
      expect(view.state.current.version).toBe(1);
      await view.render(false);
      expect(fake.listeners.size).toBe(0);
      expect(fake.reads).toHaveLength(2);
    } finally {
      await view.unmount();
    }
  });

  test("a slow read cannot replace a newer one", async () => {
    const fake = install();
    let resolveFirst: (value: FocusOverview) => void = () => undefined;
    fake.read = () => new Promise<FocusOverview>((resolve) => (resolveFirst = resolve));
    const view = await mount(true);
    try {
      fake.read = async () => overview("B");
      await act(async () => {
        for (const listener of fake.listeners) listener();
        await flushMicrotasks();
      });
      await waitForRender(
        "the newer read",
        () => view.state.current.overview?.items[0]?.title === "B",
      );
      await act(async () => {
        resolveFirst(overview("A"));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(view.state.current.overview?.items[0]?.title).toBe("B");
    } finally {
      await view.unmount();
    }
  });

  test("a read that comes back after the view was hidden is dropped", async () => {
    const fake = install();
    let resolveFirst: (value: FocusOverview) => void = () => undefined;
    fake.read = () => new Promise<FocusOverview>((resolve) => (resolveFirst = resolve));
    const view = await mount(true);
    try {
      await view.render(false);
      await act(async () => {
        resolveFirst(overview("A"));
        await flushMicrotasks();
      });
      expect(view.state.current.overview).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("a page read that comes back late, after the next page was asked for, is dropped", async () => {
    const fake = install();
    const pending: Array<(view: FocusDaysView) => void> = [];
    fake.read = () => new Promise((resolve) => pending.push(resolve));
    const view = await mountDays(14);
    try {
      // 加载更早的: the same view asks for more days.
      await view.render(28);
      expect(fake.reads).toEqual([
        { view: "days", limit: 14 },
        { view: "days", limit: 28 },
      ]);
      await act(async () => {
        pending[1]!(page("28 天的报告"));
        await flushMicrotasks();
      });
      expect(view.state.current.view?.days[0]?.text).toBe("28 天的报告");
      await act(async () => {
        pending[0]!(page("14 天的报告"));
        await flushMicrotasks();
      });
      expect(view.state.current.view?.days[0]?.text).toBe("28 天的报告");
    } finally {
      await view.unmount();
    }
  });

  test("a page read that comes back while its view is hidden is dropped", async () => {
    const fake = install();
    let resolveFirst: (view: FocusDaysView) => void = () => undefined;
    fake.read = () => new Promise((resolve) => (resolveFirst = resolve));
    const view = await mountDays(14);
    try {
      await view.render(14, "hidden");
      await act(async () => {
        resolveFirst(page("藏起来之后才到的"));
        await flushMicrotasks();
      });
      expect(view.state.current.view).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("organizing starts or joins a run; a failure to start is said in the window's language", async () => {
    const fake = install();
    let started = false;
    fake.organize = async (action) => {
      if (action === "start") started = true;
      return started ? RUNNING : IDLE;
    };
    const view = await mount(true);
    try {
      await waitForRender("the overview", () => view.state.current.overview !== null);
      await act(async () => view.state.current.organizeNow());
      expect(fake.organizes).toEqual(["status", "start", "status"]);
      expect(view.state.current.organize).toEqual(RUNNING);
      fake.organize = async () => {
        throw new Error(`${IPC}Focus operation is unavailable`);
      };
      await act(async () => view.state.current.organizeNow());
      expect(textOf(view.container)).toContain("没能开始整理，请再试一次");
      expect(textOf(view.container)).not.toContain("Focus operation is unavailable");
    } finally {
      await view.unmount();
    }
  });

  test("starting a run while the first read is out still brings the Focuses", async () => {
    const fake = install();
    let resolveFirst: (value: FocusOverview) => void = () => undefined;
    fake.read = () => new Promise<FocusOverview>((resolve) => (resolveFirst = resolve));
    let started = false;
    fake.organize = async (action) => {
      if (action === "start") started = true;
      return started ? RUNNING : IDLE;
    };
    const view = await mount(true);
    try {
      fake.read = async () => overview("B");
      await act(async () => view.state.current.organizeNow());
      await act(async () => {
        resolveFirst(overview("A"));
        await flushMicrotasks();
      });
      await waitForRender("the overview", () => view.state.current.overview !== null);
      expect(view.state.current.overview?.items[0]?.title).toBe("B");
      // The first read's idle status does not hide the run.
      expect(view.state.current.organize).toEqual(RUNNING);
    } finally {
      await view.unmount();
    }
  });

  test("an edit says whether it was saved, met a newer version, or was not saved", async () => {
    const fake = install();
    const view = await mount(true);
    try {
      await waitForRender("the overview", () => view.state.current.overview !== null);
      fake.edit = async () => ({ status: "saved", item: ITEM });
      let result: unknown;
      await act(async () => {
        result = await view.state.current.edit({ op: "create", title: "手机 App" });
      });
      expect(result).toEqual({ status: "saved", item: ITEM });
      expect(fake.edits).toEqual([{ op: "create", title: "手机 App" }]);

      fake.edit = async () => ({ status: "stale", item: ITEM });
      await act(async () => {
        result = await view.state.current.edit({
          op: "rename",
          item: ITEM.id,
          expectedRevision: 1,
          title: "新名字",
        });
      });
      expect(result).toEqual({ status: "stale" });
      expect(view.state.current.version).toBe(1);
      await waitForRender("the reread", () => fake.reads.length === 2);
      expect(textOf(view.container)).toContain("这个 Focus 刚被改过，已显示最新内容，请再试一次");

      fake.edit = async () => ({ status: "refused", reason: "full" });
      await act(async () => {
        result = await view.state.current.edit({ op: "create", title: "又一个" });
      });
      expect(result).toEqual({ status: "failed" });
      expect(textOf(view.container)).toContain("进行中的 Focus 已有 100 个，请先结束或合并一些");

      fake.edit = async () => {
        throw new Error(`${IPC}Invalid Focus edit`);
      };
      await act(async () => {
        result = await view.state.current.edit({ op: "create", title: "x" });
      });
      expect(result).toEqual({ status: "failed" });
      expect(textOf(view.container)).toContain("没能保存，请再试一次");
      expect(textOf(view.container)).not.toContain("Invalid Focus edit");
    } finally {
      await view.unmount();
    }
  });

  test("the item a saved or stale edit brings back is shown before the next read", async () => {
    const fake = install();
    const view = await mount(true);
    try {
      await waitForRender("the overview", () => view.state.current.overview !== null);
      // Reads from here on never come back: only the edits' own replies can show anything.
      fake.read = () => new Promise(() => undefined);
      const edit = (reply: FocusEditReply) =>
        act(async () => {
          fake.edit = async () => reply;
          await view.state.current.edit({
            op: "note",
            item: ITEM.id,
            expectedRevision: 2,
            note: "",
          });
        });
      const shown = () => view.state.current.overview?.items[0];
      await edit({
        status: "saved",
        item: { ...ITEM, title: "A", note: "存下的笔记", revision: 3 },
      });
      expect(shown()).toMatchObject({ title: "A", note: "存下的笔记", revision: 3, sessions: 0 });
      await edit({ status: "stale", item: { ...ITEM, title: "别处改的名字", revision: 5 } });
      expect(shown()).toMatchObject({ title: "别处改的名字", note: "", revision: 5 });
      // An older version never replaces a newer one.
      await edit({ status: "saved", item: { ...ITEM, title: "旧的", revision: 4 } });
      expect(shown()).toMatchObject({ title: "别处改的名字", revision: 5 });
    } finally {
      await view.unmount();
    }
  });

  test("a window without the Focus calls reads nothing and saves nothing", async () => {
    testWindow.codeshell = { taskInbox: { list: async () => ({ items: [] }) } };
    const view = await mount(true);
    try {
      expect(view.state.current.available).toBe(false);
      expect(view.state.current.overview).toBeNull();
      expect(await view.state.current.edit({ op: "create", title: "x" })).toEqual({
        status: "failed",
      });
      await view.state.current.organizeNow();
      expect(view.state.current.organize).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});
