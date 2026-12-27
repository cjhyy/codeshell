import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createPendingNoticesApi } from "../../preload/pending-notices-api";
import { ensureMiniDom, flushMicrotasks, renderHook } from "../test-utils/renderHook";
import { takeoverKey, usePendingNotices } from "./usePendingNotices";

ensureMiniDom();

/** The real preload API over a fake ipcRenderer, so the reader and the bridge are tested together. */
function fakeMain() {
  const listeners = new Map<string, Set<() => void>>();
  const state = {
    rows: [] as unknown,
    panels: [] as unknown,
    fail: false,
    reads: 0,
    revealed: [] as unknown[],
  };
  const ipcRenderer = {
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === "panel-confirmations:reveal") {
        state.revealed.push(args);
        return true;
      }
      state.reads++;
      if (state.fail) throw new Error("refused");
      if (channel === "browser-runtime:pending-takeovers") return state.rows;
      if (channel === "panel-confirmations:list") return state.panels;
      throw new Error(channel);
    },
    on(channel: string, listener: () => void) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(listener);
      return ipcRenderer;
    },
    removeListener(channel: string, listener: () => void) {
      listeners.get(channel)?.delete(listener);
      return ipcRenderer;
    },
  };
  const emit = async (channel: string) => {
    await act(async () => {
      for (const listener of listeners.get(channel) ?? []) listener();
      await flushMicrotasks();
    });
  };
  return { state, emit, listeners, api: createPendingNoticesApi(ipcRenderer as never) };
}

let bridgeBefore: PropertyDescriptor | undefined;
let main: ReturnType<typeof fakeMain>;
beforeEach(() => {
  ensureMiniDom();
  main = fakeMain();
  bridgeBefore = Object.getOwnPropertyDescriptor(window, "codeshell");
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { pendingNotices: main.api },
  });
});
afterEach(() => {
  if (bridgeBefore) Object.defineProperty(window, "codeshell", bridgeBefore);
  else Reflect.deleteProperty(window, "codeshell");
});

const A = { sessionId: "engine-a", id: "11111111-1111-4111-8111-111111111111", reason: "login" };
const B = { sessionId: "engine-b", id: A.id, reason: "verification" };

describe("usePendingNotices", () => {
  test("reads on open and again when Main says something changed", async () => {
    main.state.rows = [A];
    const hook = await renderHook(() => usePendingNotices());
    expect(hook.result.current.takeovers).toEqual([A]);
    main.state.rows = [A, B];
    await main.emit("browser-runtime:takeovers-changed");
    expect(hook.result.current.takeovers).toEqual([A, B]);
    // The same id in two sessions is two requests.
    expect(new Set(hook.result.current.keys).size).toBe(2);
    expect(hook.result.current.keys).toEqual([takeoverKey(A as never), takeoverKey(B as never)]);
    main.state.rows = [];
    await main.emit("browser-runtime:takeovers-changed");
    expect(hook.result.current.takeovers).toEqual([]);
    await hook.unmount();
  });

  test("reads again when the window regains focus, e.g. after another window took a session", async () => {
    main.state.rows = [A];
    const hook = await renderHook(() => usePendingNotices());
    main.state.rows = [];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await flushMicrotasks();
    });
    expect(hook.result.current.takeovers).toEqual([]);
    await hook.unmount();
  });

  test("a refused read lists nothing rather than a stale entry", async () => {
    main.state.rows = [A];
    const hook = await renderHook(() => usePendingNotices());
    main.state.fail = true;
    await main.emit("browser-runtime:takeovers-changed");
    expect(hook.result.current.takeovers).toEqual([]);
    await hook.unmount();
  });

  test("only well-formed rows are kept, and nothing beyond session, id and reason", async () => {
    main.state.rows = [
      { ...A, url: "https://accounts.example.test/", title: "Sign in" },
      { sessionId: "engine-c", id: "x", reason: "steal" },
      null,
      "row",
    ];
    const hook = await renderHook(() => usePendingNotices());
    expect(hook.result.current.takeovers).toEqual([A]);
    await hook.unmount();
  });

  test("Panel confirmations are read, re-read on their own signal, and keyed apart from handoffs", async () => {
    const panel = {
      id: "33333333-3333-4333-8333-333333333333",
      kind: "saved-login",
      appTitle: "Mimi Download",
      sessionId: "engine-a",
      presented: false,
    };
    main.state.rows = [A];
    main.state.panels = [panel];
    const hook = await renderHook(() => usePendingNotices());
    expect(hook.result.current.panelConfirmations).toEqual([panel]);
    expect(hook.result.current.keys).toHaveLength(2);
    main.state.panels = [{ ...panel, presented: true }];
    await main.emit("panel-confirmations:changed");
    expect(hook.result.current.panelConfirmations[0]!.presented).toBe(true);
    main.state.panels = [];
    await main.emit("panel-confirmations:changed");
    expect(hook.result.current.panelConfirmations).toEqual([]);
    expect(hook.result.current.takeovers).toEqual([A]);
    await hook.unmount();
  });

  test("a Panel row keeps nothing of the login or the file, and opening it only asks Main by id", async () => {
    main.state.panels = [
      {
        id: "p1",
        kind: "saved-login",
        appTitle: "Mimi",
        account: "Bilibili 登录",
        site: "bilibili.com",
        cookie: "SESSDATA=secret",
        presented: false,
      },
      { id: "p2", kind: "approve-everything", appTitle: "Bad" },
      { id: "p3", kind: "open-file", appTitle: "Docs", path: "/repo/setup.sh", presented: false },
    ];
    const hook = await renderHook(() => usePendingNotices());
    expect(hook.result.current.panelConfirmations).toEqual([
      { id: "p1", kind: "saved-login", appTitle: "Mimi", presented: false },
      { id: "p3", kind: "open-file", appTitle: "Docs", presented: false },
    ]);
    await act(async () => {
      hook.result.current.revealPanelConfirmation("p1");
      await flushMicrotasks();
    });
    expect(main.state.revealed).toEqual([["p1"]]);
    await hook.unmount();
  });

  test("closing stops listening", async () => {
    const hook = await renderHook(() => usePendingNotices());
    await hook.unmount();
    expect(main.listeners.get("browser-runtime:takeovers-changed")?.size ?? 0).toBe(0);
    expect(main.listeners.get("panel-confirmations:changed")?.size ?? 0).toBe(0);
    const reads = main.state.reads;
    window.dispatchEvent(new Event("focus"));
    expect(main.state.reads).toBe(reads);
  });
});
