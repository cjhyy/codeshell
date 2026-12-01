import { afterEach, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BrowserRuntimeHandoffStatus } from "../../preload/types";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { ToastProvider, useToastHistory } from "../ui/ToastProvider";
import { BrowserPanel } from "./BrowserPanel";

function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}

function elements(node: any, tag: string): any[] {
  return [
    ...(node.tagName === tag ? [node] : []),
    ...(node.childNodes ?? []).flatMap((child: any) => elements(child, tag)),
  ];
}

function textOf(node: any): string {
  return (node.nodeValue ?? node.textContent ?? "") + (node.childNodes ?? []).map(textOf).join("");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

let root: Root;
let container: HTMLElement;
let sessionId: string;
let partition: string;
let bucketPrefix: string;
let visible: boolean;
let statuses: Map<string, BrowserRuntimeHandoffStatus>;
let grants: Array<{ sessionId: string; guestId: number; lifetime?: string }>;
let revokes: string[];
let popupCount: number;
let toastCount: number;
let openTab: (payload: { url: string; bucket?: string }) => void;
let grantResult: ReturnType<typeof deferred<BrowserRuntimeHandoffStatus>> | null;
let statusResult: ReturnType<typeof deferred<BrowserRuntimeHandoffStatus>> | null;
const originalSetInterval = globalThis.setInterval;
const originalClearInterval = globalThis.clearInterval;
const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
const intervals = new Map<number, () => void>();
const intervalDelays = new Map<number, number | undefined>();
const evictionTimers = new Map<number, () => void>();
let timerId = 100_000;

function ToastObserver() {
  toastCount = useToastHistory()?.history.length ?? 0;
  return null;
}

async function render() {
  await act(async () => {
    root.render(
      <ToastProvider>
        <ToastObserver />
        <BrowserPanel
          cwd="/repo"
          engineSessionId={sessionId}
          bucket={`${bucketPrefix}::${sessionId}`}
          partition={partition}
          initialUrl="https://example.test/a"
          visible={visible}
        />
      </ToastProvider>,
    );
    await flushMicrotasks();
  });
}

function button(label: string) {
  return elements(container, "BUTTON").find(
    (node) => props(node)["aria-label"] === label || textOf(node) === label,
  );
}

async function click(node: any) {
  expect(node).toBeDefined();
  await act(async () => {
    props(node).onClick();
    await flushMicrotasks();
  });
}

async function ready(index: number, id: number, title: string) {
  const view = elements(container, "WEBVIEW")[index];
  Object.assign(view, {
    canGoBack: () => false,
    canGoForward: () => false,
    getWebContentsId: () => id,
  });
  await act(async () => {
    view.dispatchEvent(new Event("dom-ready"));
    view.dispatchEvent(Object.assign(new Event("page-title-updated"), { title }));
    await flushMicrotasks();
  });
  return view;
}

beforeEach(async () => {
  ensureMiniDom();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem() {} },
  });
  sessionId = "session-a";
  partition = "persist:browser:p:project";
  bucketPrefix = "project";
  visible = true;
  statuses = new Map();
  grants = [];
  revokes = [];
  popupCount = toastCount = 0;
  grantResult = statusResult = null;
  intervals.clear();
  evictionTimers.clear();
  globalThis.setInterval = ((callback: () => void, delay?: number) => {
    const id = ++timerId;
    intervals.set(id, callback);
    intervalDelays.set(id, delay);
    return id;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id: number) => {
    intervals.delete(id);
  }) as typeof clearInterval;
  globalThis.setTimeout = ((callback: () => void, delay?: number, ...args: unknown[]) => {
    if (delay !== 300_000) return originalSetTimeout(callback, delay, ...args);
    const id = ++timerId;
    evictionTimers.set(id, callback);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    if (!evictionTimers.delete(id as unknown as number)) originalClearTimeout(id);
  }) as typeof clearTimeout;
  Object.assign(window, {
    confirm: () => {
      popupCount++;
      return true;
    },
    alert: () => {
      popupCount++;
    },
    codeshell: {
      probeLocalhostPorts: async () => [],
      registerBrowserSessionBucket() {},
      registerBrowserGuest() {},
      onBrowserOpenTab(callback: typeof openTab) {
        openTab = callback;
        return () => {};
      },
      getBuiltInBrowserRuntimeHandoff: async (id: string) =>
        statusResult?.promise ?? statuses.get(id) ?? { sessionId: id, granted: false },
      getChromeBrowserRuntimeStatus: async () => {
        throw new Error("unavailable Chrome");
      },
      grantBuiltInBrowserToRuntime: async (input: (typeof grants)[number]) => {
        grants.push(input);
        if (grantResult) return grantResult.promise;
        const status = {
          sessionId: input.sessionId,
          guestId: input.guestId,
          granted: true,
          title: `Page ${input.guestId}`,
          url: `https://example.test/${input.guestId}`,
        };
        statuses.set(input.sessionId, status);
        return status;
      },
      revokeBuiltInBrowserFromRuntime: async (id: string) => {
        revokes.push(id);
        const status = { sessionId: id, granted: false };
        statuses.set(id, status);
        return status;
      },
    },
  });
  container = document.createElement("div") as unknown as HTMLElement;
  root = createRoot(container);
  await render();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flushMicrotasks();
  });
  globalThis.setInterval = originalSetInterval;
  globalThis.clearInterval = originalClearInterval;
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
});

async function refreshStatus() {
  await act(async () => {
    intervals.forEach((callback) => callback());
    await flushMicrotasks();
  });
}

test("the host-selected tab stays identified when the user switches, and Stop releases it", async () => {
  await ready(0, 42, "A");
  statuses.set("session-a", {
    sessionId: "session-a",
    guestId: 42,
    granted: true,
    title: "Page A",
  });
  await refreshStatus();
  expect(button("用于当前对话")).toBeUndefined();
  expect(textOf(container)).toContain("Page A");
  await act(async () => {
    openTab({ url: "https://example.test/b", bucket: "project::session-a" });
    await flushMicrotasks();
  });
  await ready(1, 43, "B");
  expect(textOf(container)).toContain("当前对话使用：Page A");
  await click(button("停止使用"));
  expect(revokes).toEqual(["session-a"]);
  expect(button("停止使用")).toBeUndefined();
  expect(grants).toEqual([]);
  expect(popupCount).toBe(0);
  expect(toastCount).toBe(0);
});

test("a late host status cannot mark another session's tab in use", async () => {
  statusResult = deferred();
  await refreshStatus();
  sessionId = "session-b";
  const old = statusResult;
  statusResult = null;
  await render();
  await act(async () => {
    old.resolve({ sessionId: "session-a", guestId: 42, granted: true, title: "Stale grant" });
    await flushMicrotasks();
  });
  expect(button("停止使用")).toBeUndefined();
  expect(textOf(container)).not.toContain("Stale grant");
});

test("a hidden panel keeps checking its grant at a slower interval", async () => {
  await ready(0, 42, "A");
  const live = () => [...intervals.keys()].map((id) => intervalDelays.get(id));
  expect(live().length).toBeGreaterThan(0);
  expect(live().every((delay) => delay === 2_000)).toBe(true);
  visible = false;
  await render();
  expect(live().length).toBeGreaterThan(0);
  expect(live().every((delay) => delay === 15_000)).toBe(true);
});

test("the panel hides the Chrome extension pairing entry", () => {
  expect(button("连接已登录的 Chrome 标签")).toBeUndefined();
});
