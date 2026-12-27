import { setAccountUILanguage } from "../src/lib/uiLanguage.js";
import { afterEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ManagedPanel } from "../../server/src/panels/types.js";
import { ensureMiniDom, flushMicrotasks } from "../src/test-utils/renderHook.js";
import { setApiWorkspace, setApiProject } from "./api-context.js";
import { PanelHost } from "./PanelHost.js";
import { PanelAudioDialog, type PanelAudioRequest } from "./PanelAudioDialog.js";
import { PanelVideoDialog, type PanelVideoRequest } from "./PanelVideoDialog.js";
import { PanelDirectoryPicker, type PanelDirectoryRequest } from "./PanelDirectoryPicker.js";

type Element = React.ReactElement<Record<string, any>>;
function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement(node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}
function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (React.isValidElement(node)) return text((node as Element).props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}
function button(tree: React.ReactNode, label: string): Element {
  const found = elements(tree).find((item) => item.type === "button" && text(item) === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
async function click(element: Element) {
  expect(element.props.disabled).not.toBe(true);
  await act(async () => {
    element.props.onClick();
    await flushMicrotasks();
  });
}
const projectA = "12345678-1234-1234-1234-1234567890ab";
const projectB = "12345678-1234-1234-1234-1234567890cd";
const instanceId = "synthetic-instance-1234567890";
const prepared = {
  instanceId,
  src: "/api/v1/panel-assets/synthetic-asset-1234567890123456/ui/index.html",
  expiresAt: Date.now() + 60 * 60 * 1000,
  context: {
    appId: "test-panel",
    sessionId: "test-session-123",
    apiVersion: 1,
    host: "hub",
    busy: false,
  },
  limitations: ["视频处理需要桌面客户端。"],
};
const panel: ManagedPanel = {
  id: "test-panel",
  title: { default: "Synthetic panel" },
  version: "1.0.0",
  entry: "ui/index.html",
  icon: "panel",
  singleton: true,
  permissions: ["context.session", "agent.submitPrompt", "external.open", "storage"],
  revision: "local-revision",
  bound: true,
  enabled: true,
  globalDisabled: false,
  updatable: true,
  source: { kind: "git", label: "synthetic/panels" },
  compatibility: { supported: true, reasons: prepared.limitations },
};
interface Request {
  url: URL;
  method: string;
  body?: any;
  signal?: AbortSignal | null;
}
const originalFetch = globalThis.fetch;
const unmounts: Array<() => Promise<void>> = [];
const videoRestores: Array<() => void> = [];
const confirmationRestores: Array<() => void> = [];
const timerRestores: Array<() => void> = [];
function manualTimers() {
  setSystemTime(prepared.expiresAt - 60 * 60_000);
  let id = 0;
  const scheduled = new Map<number, { at: number; delay: number; callback: () => void }>();
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
    delay = 0,
  ) => {
    scheduled.set(++id, { at: Date.now() + delay, delay, callback });
    return id;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(((timer: number) => {
    scheduled.delete(timer);
  }) as typeof clearTimeout);
  timerRestores.push(() => {
    set.mockRestore();
    clear.mockRestore();
  });
  return {
    async fire(delay: number) {
      const entry = [...scheduled].find(([, timer]) => timer.delay === delay);
      expect(entry).toBeDefined();
      const [timerId, timer] = entry!;
      scheduled.delete(timerId);
      await act(async () => {
        setSystemTime(Math.max(Date.now(), timer.at));
        timer.callback();
        await flushMicrotasks();
      });
      return timer.callback;
    },
    async pass(duration: number) {
      const until = Date.now() + duration;
      const due = [...scheduled].filter(([, timer]) => timer.at <= until);
      for (const [timerId, timer] of due.sort((left, right) => left[1].at - right[1].at)) {
        if (!scheduled.delete(timerId)) continue;
        await act(async () => {
          setSystemTime(Math.max(Date.now(), timer.at));
          timer.callback();
          await flushMicrotasks();
        });
      }
      setSystemTime(until);
    },
  };
}
function supportVideo(screen = true) {
  const change = (target: object, key: string, value: unknown) => {
    const previous = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    videoRestores.push(() =>
      previous ? Object.defineProperty(target, key, previous) : delete (target as any)[key],
    );
  };
  change(window, "isSecureContext", true);
  change(globalThis, "MediaRecorder", { isTypeSupported: () => true });
  change(globalThis, "navigator", {
    mediaDevices: {
      getUserMedia() {
        throw new Error("Discovery must not acquire a device");
      },
      ...(screen
        ? {
            getDisplayMedia() {
              throw new Error("Discovery must not acquire a screen");
            },
          }
        : {}),
    },
  });
}
let previousMatchMedia: PropertyDescriptor | undefined;
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  for (const restore of videoRestores.splice(0).reverse()) restore();
  for (const restore of confirmationRestores.splice(0).reverse()) restore();
  for (const restore of timerRestores.splice(0).reverse()) restore();
  globalThis.fetch = originalFetch;
  if (previousMatchMedia) Object.defineProperty(window, "matchMedia", previousMatchMedia);
  else delete (window as any).matchMedia;
  setApiWorkspace(undefined);
  setApiProject(null);
  setSystemTime();
});

async function fixture(
  options: {
    sessionId?: string;
    intercept?: (request: Request) => Response | Promise<Response> | undefined;
    onSubmit?: (input: { prompt: string; sessionId: string }) => Promise<{ accepted: true }>;
    onPreviewOpen?: (key: string) => void;
  } = {},
) {
  const sessionId = Object.hasOwn(options, "sessionId")
    ? options.sessionId
    : prepared.context.sessionId;
  ensureMiniDom();
  previousMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  const requests: Request[] = [];
  const replies: Array<{ data: any; origin: string }> = [];
  const submissions: Array<{ prompt: string; sessionId: string }> = [];
  const child = {
    postMessage: (data: unknown, origin: string) => {
      replies.push({ data, origin });
    },
  };
  let authLost = 0;
  let dirty = false;
  let busy = false;
  let active = true;
  globalThis.fetch = (async (path, init) => {
    const request: Request = {
      url: new URL(String(path), "http://localhost"),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      signal: init?.signal,
    };
    requests.push(request);
    const intercepted = options.intercept?.(request);
    if (intercepted) return intercepted;
    if (request.url.pathname.endsWith("/prepare"))
      return Response.json({ ...prepared, context: { ...prepared.context, sessionId } });
    if (request.url.pathname.endsWith("/events"))
      return Response.json({ events: [], cursor: Number(request.url.searchParams.get("after")) });
    if (request.url.pathname.endsWith("/renew"))
      return Response.json({ expiresAt: Date.now() + 30 * 60 * 1000 });
    if (request.url.pathname.endsWith("/confirm"))
      return Response.json({ accepted: true, allowed: request.body.allowed });
    if (request.url.pathname.endsWith("/tool-results")) return Response.json({ accepted: true });
    if (request.method === "DELETE") return Response.json({ closed: true });
    if (request.url.pathname.endsWith("/call")) {
      const { method, params } = request.body;
      if (method === "context.get") return Response.json(prepared.context);
      if (method === "agent.submitPrompt")
        return Response.json({
          effect: method,
          prompt: params.prompt,
          sessionId: prepared.context.sessionId,
        });
      if (method === "external.open") return Response.json({ effect: method, url: params.url });
      if (method === "notifications.send")
        return Response.json({ effect: method, title: params.title, body: params.body ?? "" });
      return Response.json({ value: "synthetic value" });
    }
    throw new Error(`Unexpected fixture request: ${request.method} ${request.url.pathname}`);
  }) as typeof fetch;
  let tree!: Element;
  function MountedHost() {
    tree = PanelHost({
      panel,
      sessionId,
      busy,
      active,
      onPreviewOpen: options.onPreviewOpen,
      onClose() {},
      onAuthLost: () => {
        authLost++;
      },
      onDirtyChange: (value) => {
        dirty = value;
      },
      onSubmitPrompt: async (input) => {
        submissions.push(input);
        return options.onSubmit ? options.onSubmit(input) : { accepted: true };
      },
    });
    return tree;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    act(async () => {
      root.render(<MountedHost />);
      await flushMicrotasks();
    });
  let alive = true;
  const unmount = async () => {
    if (!alive) return;
    alive = false;
    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
  };
  unmounts.push(unmount);
  await render();
  const attach = () => {
    const iframe = elements(tree).find((item) => item.type === "iframe");
    if (iframe) iframe.props.ref.current.contentWindow = child;
    return iframe;
  };
  attach();
  const message = async (data: any, origin = "null", source: unknown = child) => {
    await act(async () => {
      window.dispatchEvent({ type: "message", data, origin, source } as MessageEvent);
      await flushMicrotasks();
    });
  };
  return {
    get tree() {
      return tree;
    },
    get authLost() {
      return authLost;
    },
    get dirty() {
      return dirty;
    },
    container,
    requests,
    replies,
    submissions,
    unmount,
    attach,
    message,
    async call(method: string, params?: unknown, requestId = String(requests.length)) {
      await message({ type: "codeshell-panel:call", instanceId, requestId, method, params });
    },
    async ready() {
      await act(async () => {
        const iframe = attach()!;
        document.dispatchEvent({ type: "load", target: iframe.props.ref.current } as never);
        iframe.props.onLoad();
        await flushMicrotasks();
      });
      await message({ type: "codeshell-panel:ready", instanceId });
    },
    async updateBusy(value: boolean) {
      busy = value;
      await render();
      attach();
    },
    async updateActive(value: boolean) {
      active = value;
      await render();
      attach();
    },
    async resume() {
      await act(async () => {
        window.dispatchEvent({ type: "focus" } as Event);
        await flushMicrotasks();
      });
    },
  };
}

test("a mounted guest receives the effective language without a new grant and reads the same locale", async () => {
  ensureMiniDom();
  setAccountUILanguage("en");
  try {
    const view = await fixture();
    const prepares = () =>
      view.requests.filter((request) => request.url.pathname.endsWith("/prepare"));
    expect(prepares().map((request) => request.body.locale)).toEqual(["en-US"]);
    await view.ready();
    await view.call("context.get", {}, "read-English");
    expect(
      view.replies.find((reply) => reply.data.requestId === "read-English")?.data.result.locale,
    ).toBe("en-US");
    await act(async () => {
      setAccountUILanguage("zh");
      await flushMicrotasks();
    });
    expect(
      view.replies.filter((reply) => reply.data.event === "context.changed").at(-1)?.data.payload
        .locale,
    ).toBe("zh-CN");
    await view.call("context.get", {}, "read-Chinese");
    expect(
      view.replies.find((reply) => reply.data.requestId === "read-Chinese")?.data.result.locale,
    ).toBe("zh-CN");
    expect(prepares()).toHaveLength(1);
    await view.unmount();
  } finally {
    setAccountUILanguage(undefined);
  }
});

test("recording chooser fixes the project, refuses concurrent requests, and aborts on unmount", async () => {
  setApiProject(projectA);
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "resources.recordAudio")
        return Response.json({
          effect: "resources.recordAudio",
          maxDurationSeconds: 60,
          maxBytes: 1024,
        });
    },
  });
  await view.call("resources.recordAudio", {}, "record-1");
  const request = elements(view.tree).find((item) => item.type === PanelAudioDialog)!.props
    .request as PanelAudioRequest;
  expect(request).toBeDefined();
  expect(view.dirty).toBe(true);
  expect(view.attach()!.props.inert).toBe(true);
  expect(view.replies.some((item) => item.data.requestId === "record-1")).toBe(false);
  await view.call("resources.recordAudio", {}, "record-2");
  expect(view.replies.find((item) => item.data.requestId === "record-2")?.data.error).toContain(
    "先完成",
  );
  setApiProject(projectB);
  await request.call("resources.upload.get", { sessionId: "fixture" });
  expect(view.requests.at(-1)!.url.pathname).toContain(`/p/${projectA}/`);
  await view.unmount();
  expect(request.signal.aborted).toBe(true);
  await expect(request.call("resources.upload.finish", { sessionId: "fixture" })).rejects.toThrow();
  expect(view.replies.some((item) => item.data.requestId === "record-1")).toBe(false);
});

test("cancelling the trusted recording chooser completes without creating an upload", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "resources.recordAudio")
        return Response.json({
          effect: "resources.recordAudio",
          maxDurationSeconds: 60,
          maxBytes: 1024,
        });
    },
  });
  await view.call("resources.recordAudio", {}, "record-cancel");
  const request = elements(view.tree).find((item) => item.type === PanelAudioDialog)!.props
    .request as PanelAudioRequest;
  await act(async () => {
    request.finish({ cancelled: true });
    await flushMicrotasks();
  });
  expect(view.replies.find((item) => item.data.requestId === "record-cancel")?.data.result).toEqual(
    { cancelled: true },
  );
  expect(view.requests.some((item) => item.body?.method?.startsWith("resources.upload."))).toBe(
    false,
  );
  expect(view.dirty).toBe(false);
  expect(view.attach()!.props.inert).toBe(false);
});

test("video discovery separates camera and screen and never opens the chooser or devices", async () => {
  const context = {
    ...prepared.context,
    availableMethods: [
      "context.get",
      "resources.recordVideo",
      "resources.recordVideo.capabilities",
    ],
  };
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "resources.recordVideo.capabilities")
        return Response.json({
          effect: "resources.recordVideo.capabilities",
          maxDurationSeconds: 1200,
          maxBytes: 200 * 1024 * 1024,
        });
      if (request.body?.method === "context.get") return Response.json(context);
    },
  });
  supportVideo(false);
  await view.call("resources.recordVideo.capabilities", {}, "video-caps");
  expect(view.replies.find((item) => item.data.requestId === "video-caps")?.data.result).toEqual({
    camera: true,
    screen: false,
    microphone: true,
    systemAudio: false,
    maxDurationSeconds: 1200,
    maxBytes: 200 * 1024 * 1024,
  });
  expect(elements(view.tree).some((item) => item.type === PanelVideoDialog)).toBe(false);
  await view.call("context.get", {}, "video-context");
  expect(
    view.replies.find((item) => item.data.requestId === "video-context")?.data.result
      .availableMethods,
  ).toContain("resources.recordVideo");
  (window as any).isSecureContext = false;
  await view.call("context.get", {}, "insecure-context");
  expect(
    view.replies.find((item) => item.data.requestId === "insecure-context")?.data.result
      .availableMethods,
  ).not.toContain("resources.recordVideo");
});

test("video chooser holds its original project, excludes audio concurrency, and closes before an ABA request can save", async () => {
  setApiProject(projectA);
  const view = await fixture({
    intercept(request) {
      if (["resources.recordVideo", "resources.recordAudio"].includes(request.body?.method))
        return Response.json(
          request.body.method === "resources.recordVideo"
            ? {
                effect: request.body.method,
                source: "screen",
                microphone: true,
                systemAudio: true,
                maxDurationSeconds: 60,
                maxBytes: 2048,
              }
            : { effect: request.body.method, maxDurationSeconds: 60, maxBytes: 1024 },
        );
    },
  });
  supportVideo();
  await view.call("resources.recordVideo", { source: "screen" }, "video-record");
  const request = elements(view.tree).find((item) => item.type === PanelVideoDialog)!.props
    .request as PanelVideoRequest;
  expect(request.source).toBe("screen");
  expect(view.dirty).toBe(true);
  expect(view.attach()!.props.inert).toBe(true);
  await view.call("resources.recordAudio", {}, "concurrent-audio");
  expect(
    view.replies.find((item) => item.data.requestId === "concurrent-audio")?.data.error,
  ).toContain("先完成");
  setApiProject(projectB);
  await request.call("resources.upload.get", { sessionId: "fixture" });
  expect(view.requests.at(-1)!.url.pathname).toContain(`/p/${projectA}/`);
  await view.unmount();
  setApiProject(projectA);
  const count = view.requests.length;
  await expect(request.call("resources.upload.finish", { sessionId: "fixture" })).rejects.toThrow();
  expect(view.requests).toHaveLength(count);
  expect(request.signal.aborted).toBe(true);
  expect(view.replies.some((item) => item.data.requestId === "video-record")).toBe(false);
});

test("video cancellation returns without starting a resource upload", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "resources.recordVideo")
        return Response.json({
          effect: request.body.method,
          source: "camera",
          microphone: false,
          systemAudio: false,
          maxDurationSeconds: 60,
          maxBytes: 2048,
        });
    },
  });
  supportVideo();
  await view.call("resources.recordVideo", { source: "camera" }, "video-cancel");
  const request = elements(view.tree).find((item) => item.type === PanelVideoDialog)!.props
    .request as PanelVideoRequest;
  await act(async () => {
    request.finish({ cancelled: true });
    await flushMicrotasks();
  });
  expect(view.replies.find((item) => item.data.requestId === "video-cancel")?.data.result).toEqual({
    cancelled: true,
  });
  expect(view.requests.some((item) => item.body?.method?.startsWith("resources.upload."))).toBe(
    false,
  );
  expect(view.dirty).toBe(false);
});

test("iframe remains opaque and prepare alone does not mark it loaded", async () => {
  setApiWorkspace("/workspace/测试 %20");
  const view = await fixture();
  const frame = view.attach()!;
  expect(frame.props.sandbox).toBe("allow-scripts allow-downloads allow-forms");
  expect(frame.props.referrerPolicy).toBe("no-referrer");
  expect(frame.props.src).toContain("workspace=");
  expect(new URL(frame.props.src, "http://localhost").searchParams.get("workspace")).toBe(
    "/workspace/测试 %20",
  );
  expect(text(view.tree)).toContain("正在打开面板");
  // The guest is already tappable here. The status must float out of flow, or
  // clearing it moves the guest between a finger's touchstart and its click.
  const loadingRule =
    /\.panel-host-loading \{([^}]*)\}/.exec(
      readFileSync(new URL("./panel-host.css", import.meta.url), "utf8"),
    )?.[1] ?? "";
  expect(loadingRule).toContain("position: absolute;");
  expect(loadingRule).toContain("pointer-events: none;");
  await view.message({ type: "codeshell-panel:ready", instanceId });
  expect(text(view.tree)).toContain("正在打开面板");
  await view.ready();
  expect(text(view.tree)).not.toContain("正在打开面板");
  expect(text(view.tree)).toContain("视频处理需要桌面客户端");
});

test("header reload reopens loading and ready panels but waits for trusted host requests", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "resources.recordAudio")
        return Response.json({
          effect: "resources.recordAudio",
          maxDurationSeconds: 60,
          maxBytes: 1024,
        });
    },
  });
  const prepares = () =>
    view.requests.filter((request) => request.url.pathname.endsWith("/prepare")).length;
  const closes = () => view.requests.filter((request) => request.method === "DELETE").length;
  const previousConfirm = Object.getOwnPropertyDescriptor(window, "confirm");
  let reloadAllowed = false;
  const confirmationMessages: string[] = [];
  Object.defineProperty(window, "confirm", {
    configurable: true,
    value: (message: string) => {
      confirmationMessages.push(message);
      return reloadAllowed;
    },
  });
  confirmationRestores.push(() =>
    previousConfirm
      ? Object.defineProperty(window, "confirm", previousConfirm)
      : delete (window as any).confirm,
  );
  expect(text(view.tree)).toContain("正在打开面板");
  await click(button(view.tree, "重新加载"));
  expect([prepares(), closes()]).toEqual([1, 0]);
  expect(confirmationMessages[0]).toContain("未保存");
  expect(confirmationMessages[0]).toContain("AI 任务");
  reloadAllowed = true;
  await click(button(view.tree, "重新加载"));
  expect([prepares(), closes()]).toEqual([2, 1]);
  view.attach();
  await view.ready();
  await click(button(view.tree, "重新加载"));
  expect([prepares(), closes()]).toEqual([3, 2]);
  view.attach();
  await view.ready();
  await view.call("resources.recordAudio", {}, "record-1");
  expect(button(view.tree, "重新加载").props.disabled).toBe(true);
  const request = elements(view.tree).find((item) => item.type === PanelAudioDialog)!.props
    .request as PanelAudioRequest;
  await act(async () => {
    request.finish({ cancelled: true });
    await flushMicrotasks();
  });
  expect(button(view.tree, "重新加载").props.disabled).toBe(false);
});

test("wrong window, non-opaque origin and wrong instance never reach authenticated APIs", async () => {
  const view = await fixture();
  const call = {
    type: "codeshell-panel:call",
    instanceId,
    requestId: "one",
    method: "storage.get",
    params: { key: "test" },
  };
  await view.message(call, "https://evil.example");
  await view.message(call, "null", {});
  await view.message({ ...call, instanceId: "another-panel-instance" });
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/call"))).toHaveLength(0);
  await view.message(call);
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/call"))).toHaveLength(1);
  expect(view.replies.at(-1)).toMatchObject({
    origin: "*",
    data: {
      type: "codeshell-panel:response",
      instanceId,
      requestId: "one",
      result: { value: "synthetic value" },
    },
  });
});

test.each([
  "https://evil.example/panel.html",
  "/api/v1/panel-assets/synthetic-asset-1234567890123456/%2e%2e/index.html",
  "/api/v1/panel-assets/synthetic-asset-1234567890123456/ui/%2fapi.html",
  "/api/v1/panel-assets/synthetic-asset-1234567890123456/ui/index.html?redirect=elsewhere",
])("invalid iframe source %s never creates a frame", async (src) => {
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/prepare")) return Response.json({ ...prepared, src });
    },
  });
  expect(view.attach()).toBeUndefined();
  expect(text(view.tree)).toContain("面板启动信息无效");
  expect(view.authLost).toBe(0);
});

test("panel prompt requires parent confirmation and duplicate request IDs cannot resubmit it", async () => {
  const view = await fixture();
  expect(
    view.requests.find((request) => request.url.pathname.endsWith("/prepare"))!.body.sessionId,
  ).toBe(prepared.context.sessionId);
  await view.call("agent.submitPrompt", { prompt: "Read the selected project" }, "first");
  expect(view.submissions).toHaveLength(0);
  expect(view.dirty).toBe(true);
  expect(view.attach()!.props.inert).toBe(true);
  await view.call("agent.submitPrompt", { prompt: "A different payload" }, "first");
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/call"))).toHaveLength(1);
  await click(button(view.tree, "确认发送任务"));
  expect(view.submissions).toEqual([
    {
      prompt: "Read the selected project",
      sessionId: prepared.context.sessionId,
      modelTraceSource: `panel:${panel.id}`,
    },
  ]);
  expect(view.replies.at(-1)?.data).toMatchObject({
    requestId: "first",
    result: { accepted: true },
  });
  expect(view.dirty).toBe(false);
});

test.each([undefined, "native-previous"])(
  "an unbound Panel omits its session and rejects a forged prompt effect for %s",
  async (forgedSessionId) => {
    const view = await fixture({
      sessionId: undefined,
      intercept(request) {
        if (request.body?.method === "agent.submitPrompt")
          return Response.json({
            effect: "agent.submitPrompt",
            prompt: "Must not send",
            sessionId: forgedSessionId,
          });
      },
    });
    await view.ready();
    expect(
      view.requests.find((request) => request.url.pathname.endsWith("/prepare"))!.body,
    ).not.toHaveProperty("sessionId");
    await view.call("agent.submitPrompt", { prompt: "Must not send" });
    expect(view.submissions).toEqual([]);
    expect(view.dirty).toBe(false);
    expect(text(view.tree)).not.toContain("确认发送任务");
    expect(view.replies.at(-1)!.data.error).toContain("当前对话不匹配");
  },
);

test("declining a panel task never calls the workbench controller", async () => {
  const view = await fixture();
  await view.call("agent.submitPrompt", { prompt: "Unapproved task" });
  await click(button(view.tree, "取消"));
  expect(view.submissions).toHaveLength(0);
  expect(view.replies.at(-1)?.data.error).toContain("取消");
});

test("external links are shown as HTTPS parent confirmation links before any opened response", async () => {
  const view = await fixture();
  await view.call("external.open", { url: "https://example.com/path?q=review" });
  expect(view.replies.some((reply) => reply.data.result?.opened)).toBe(false);
  const anchor = elements(view.tree).find((item) => item.type === "a")!;
  expect(anchor.props).toMatchObject({
    href: "https://example.com/path?q=review",
    target: "_blank",
    rel: "noopener noreferrer",
  });
  await click(anchor);
  expect(view.replies.at(-1)?.data.result).toEqual({ opened: true });
  await view.call("external.open", { url: "javascript:alert(1)" });
  expect(elements(view.tree).some((item) => item.type === "a")).toBe(false);
  expect(view.replies.at(-1)?.data.error).toContain("链接无效");
});

test("server effect-shaped storage values never become parent actions", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "storage.get")
        return Response.json({
          effect: "agent.submitPrompt",
          prompt: "Untrusted storage value",
          sessionId: prepared.context.sessionId,
        });
    },
  });
  await view.call("storage.get", { key: "test" });
  expect(view.submissions).toHaveLength(0);
  expect(text(view.tree)).not.toContain("确认发送任务");
  expect(view.replies.at(-1)?.data.result.effect).toBe("agent.submitPrompt");
});

test("context retains the server API version and reports current workbench busy state", async () => {
  const view = await fixture();
  await view.updateBusy(true);
  await view.call("context.get");
  expect(view.replies.at(-1)?.data.result).toMatchObject({ apiVersion: 1, busy: true });
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/prepare"))).toHaveLength(
    1,
  );
  expect(
    view.replies.some(
      (reply) => reply.data.type === "codeshell-panel:event" && reply.data.payload.busy,
    ),
  ).toBe(true);
});

test("a revoked grant closes only its panel while authentication failure is reported once", async () => {
  let status = 410;
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/call"))
        return Response.json({ error: "Panel grant expired" }, { status });
    },
  });
  await view.call("context.get");
  expect(view.authLost).toBe(0);
  expect(view.attach()).toBeUndefined();
  expect(text(view.tree)).toContain("Panel grant expired");
  await click(button(view.tree, "重新打开面板"));
  view.attach();
  status = 401;
  await view.call("context.get", undefined, "auth-one");
  await view.call("context.get", undefined, "auth-two");
  expect(view.authLost).toBe(1);
});

test("unmount cancels pending confirmations and deletes the original workspace grant", async () => {
  setApiWorkspace("/workspace/original");
  setApiProject(projectA);
  const view = await fixture();
  await view.call("agent.submitPrompt", { prompt: "Pending task" });
  setApiWorkspace("/workspace/later");
  setApiProject(projectB);
  await view.unmount();
  expect(view.submissions).toHaveLength(0);
  expect(view.dirty).toBe(false);
  for (const request of view.requests) expect(request.url.pathname).toStartWith(`/p/${projectA}/`);
  const deletes = view.requests.filter((request) => request.method === "DELETE");
  expect(deletes).toHaveLength(1);
  expect(deletes[0].url.searchParams.get("workspace")).toBe("/workspace/original");
});

test("a late prepare response is cleaned up after the component has unmounted", async () => {
  setApiWorkspace("/workspace/original");
  setApiProject(projectA);
  let resolvePrepare!: (response: Response) => void;
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/prepare"))
        return new Promise<Response>((resolve) => {
          resolvePrepare = resolve;
        });
    },
  });
  await view.unmount();
  setApiWorkspace("/workspace/later");
  setApiProject(projectB);
  await act(async () => {
    resolvePrepare(Response.json(prepared));
    await flushMicrotasks();
  });
  for (const request of view.requests) expect(request.url.pathname).toStartWith(`/p/${projectA}/`);
  const cleanup = view.requests.find((request) => request.method === "DELETE")!;
  expect(cleanup.url.searchParams.get("workspace")).toBe("/workspace/original");
  expect(view.requests[0].signal?.aborted).toBe(true);
});

test("lease renewal on resume retains the same iframe and its original workspace", async () => {
  setApiWorkspace("/workspace/original");
  setApiProject(projectA);
  const view = await fixture();
  await view.ready();
  const frame = view.attach()!;
  expect(frame.props.src).toStartWith(`/p/${projectA}/api/v1/panel-assets/`);
  setApiWorkspace("/workspace/later");
  setApiProject(projectB);
  setSystemTime(prepared.expiresAt - 59_000);
  await view.resume();
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/renew"))).toHaveLength(
    1,
  );
  expect(
    view.requests
      .find((request) => request.url.pathname.endsWith("/renew"))!
      .url.searchParams.get("workspace"),
  ).toBe("/workspace/original");
  for (const request of view.requests) expect(request.url.pathname).toStartWith(`/p/${projectA}/`);
  expect(view.attach()!.props.src).toBe(frame.props.src);
  expect(view.attach()!.props.ref.current.contentWindow).toBe(
    frame.props.ref.current.contentWindow,
  );
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/prepare"))).toHaveLength(
    1,
  );
  expect(view.requests.filter((request) => request.method === "DELETE")).toHaveLength(0);
  expect(text(view.tree)).not.toContain("正在打开面板");
});

test("temporary renewal errors preserve the iframe and revoked renewals require reopening", async () => {
  let status = 503;
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/renew"))
        return Response.json({ error: "Lease revoked" }, { status });
    },
  });
  await view.ready();
  setSystemTime(prepared.expiresAt - 59_000);
  await view.resume();
  expect(view.attach()).toBeDefined();
  expect(text(view.tree)).toContain("当前内容会保留");
  expect(view.authLost).toBe(0);
  status = 410;
  setSystemTime(prepared.expiresAt - 53_000);
  await view.resume();
  expect(view.attach()).toBeUndefined();
  expect(text(view.tree)).toContain("Lease revoked");
  expect(view.authLost).toBe(0);
});

test("server events wait for iframe readiness and host confirmations stay in the parent", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({
          cursor: 2,
          events: [
            {
              id: 1,
              event: "process.output",
              payload: { processId: "process-one", data: "hello" },
            },
            {
              id: 2,
              event: "host.confirm",
              payload: {
                requestId: "run-one",
                title: "运行下载工具",
                body: "yt-dlp synthetic-url",
              },
            },
          ],
        });
    },
  });
  expect(view.replies.some((reply) => reply.data.event === "process.output")).toBe(false);
  expect(text(view.tree)).toContain("运行下载工具");
  expect(view.attach()!.props.inert).toBe(true);
  expect(view.dirty).toBe(true);
  await view.ready();
  expect(view.replies.filter((reply) => reply.data.event === "process.output")).toHaveLength(1);
  expect(view.replies.some((reply) => reply.data.event === "host.confirm")).toBe(false);
  await click(button(view.tree, "确认执行"));
  expect(view.requests.find((request) => request.url.pathname.endsWith("/confirm"))!.body).toEqual({
    requestId: "run-one",
    allowed: true,
  });
  expect(text(view.tree)).not.toContain("运行下载工具");
  expect(view.dirty).toBe(false);
});

/** The confirmation as it is mounted, including its child components. */
function mountedConfirmation(container: unknown) {
  const all = (node: any): any[] => [node, ...Array.from(node.childNodes ?? []).flatMap(all)];
  const props = (node: any): Record<string, any> => {
    const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
    return key ? node[key] : {};
  };
  const read = (node: any): string => {
    if (node.nodeType === 3) return node.nodeValue ?? node.textContent ?? "";
    const children = Array.from(node.childNodes ?? []);
    return children.length ? children.map(read).join("") : (node.textContent ?? "");
  };
  const box = all(container).find((node) => props(node).className === "panel-host-confirm");
  const find = (tag: string, label?: string) =>
    all(box).filter(
      (node) => node.tagName === tag.toUpperCase() && (label === undefined || read(node) === label),
    );
  return {
    text: read(box),
    sections: find("pre").map((node) => ({
      heading: read(node.parentNode.childNodes[0]),
      text: read(node),
      ai: /panel-host-confirm-ai/.test(props(node.parentNode).className ?? ""),
    })),
    buttons: find("button").map(read),
    async press(label: string) {
      const [target] = find("button", label);
      expect(target).toBeDefined();
      await act(async () => {
        props(target).onClick();
        await flushMicrotasks();
      });
    },
  };
}
function confirmationEvent(payload: Record<string, unknown>) {
  return (request: Request) =>
    request.url.pathname.endsWith("/events")
      ? Response.json({ cursor: 1, events: [{ id: 1, event: "host.confirm", payload }] })
      : undefined;
}

test("a confirmation shows the operation section by section and sets the AI's words apart", async () => {
  const view = await fixture({
    intercept: confirmationEvent({
      requestId: "run-sections",
      title: "批准 Bash",
      body: "one text for an older page",
      sections: [
        { label: "要运行的命令", text: "npm run build" },
        { label: "AI 写的说明，未经核实", text: "Only lists files", ai: true },
      ],
    }),
  });
  const box = mountedConfirmation(view.container);
  expect(box.sections).toEqual([
    { heading: "要运行的命令", text: "npm run build", ai: false },
    { heading: "AI 写的说明，未经核实", text: "Only lists files", ai: true },
  ]);
  expect(box.text).not.toContain("one text for an older page");
  expect(box.text).not.toContain("已截断");
  expect(box.buttons).toEqual(["取消", "确认执行"]);
});

test("a long section starts folded, says how much is missing and opens in full", async () => {
  const command = `${Array.from({ length: 40 }, (_, line) => `echo line ${line}`).join("\n")}\nrm -r build`;
  const view = await fixture({
    intercept: confirmationEvent({
      requestId: "run-long",
      title: "批准 Bash",
      body: command,
      sections: [
        { label: "要运行的命令", text: command },
        { label: "写入的内容", text: "x".repeat(700), truncated: "已截断：共 13000 字" },
      ],
    }),
  });
  let box = mountedConfirmation(view.container);
  const [folded] = box.sections;
  expect(command.startsWith(folded!.text)).toBe(true);
  expect(folded!.text).not.toContain("rm -r build");
  expect(box.text).toContain(`已截断，还有 ${command.length - folded!.text.length} 字没有显示`);
  expect(box.text).toContain("已截断：共 13000 字");
  await box.press("展开全部");
  box = mountedConfirmation(view.container);
  expect(box.sections[0]!.text).toBe(command);
  // Only the opened section changed; the other one still says it is folded.
  expect(box.sections[1]!.text.length).toBeLessThan(700);
  await box.press("收起");
  expect(mountedConfirmation(view.container).sections[0]!.text).toBe(folded!.text);
});

test("a confirmation is readable in English and one text from an older host still shows", async () => {
  ensureMiniDom();
  setAccountUILanguage("en");
  try {
    const text = "word ".repeat(400);
    const view = await fixture({
      intercept: confirmationEvent({
        requestId: "run-english",
        title: "Approve Write",
        body: text,
        sections: [{ label: "Content to write", text }],
      }),
    });
    const box = mountedConfirmation(view.container);
    expect(box.text).toMatch(/Truncated: \d+ more characters are not shown\./);
    expect(box.buttons).toEqual(["Show all", "Cancel", "Approve"]);
    await view.unmount();
  } finally {
    setAccountUILanguage(undefined);
  }
  const older = await fixture({
    intercept: confirmationEvent({ requestId: "run-older", title: "运行命令", body: "npm test" }),
  });
  expect(mountedConfirmation(older.container).sections.map((section) => section.text)).toEqual([
    "npm test",
  ]);
});

const CHINESE = /\p{Script=Han}/u;

test("an English page asks about links and tasks, and reports a refusal, in English", async () => {
  ensureMiniDom();
  setAccountUILanguage("en");
  try {
    const view = await fixture();
    for (const [id, method, params, question, action] of [
      ["link", "external.open", { url: "https://example.com/" }, "open a web page", "Open page"],
      ["task", "agent.submitPrompt", { prompt: "Summarize it" }, "send a task", "Send task"],
    ] as const) {
      await view.call(method, params, id);
      const box = mountedConfirmation(view.container);
      expect(box.text).toContain(question);
      expect(box.text).toContain(action);
      expect(box.text).not.toMatch(CHINESE);
      const section = elements(view.tree).find(
        (item) => item.props.className === "panel-host-confirm",
      )!;
      expect(section.props["aria-label"]).not.toMatch(CHINESE);
      await box.press("Cancel");
      const { error } = view.replies.find((item) => item.data.requestId === id)!.data;
      expect(error).toContain("You canceled");
      expect(text(view.tree)).toContain(error);
    }
    await view.unmount();
  } finally {
    setAccountUILanguage(undefined);
  }
});

for (const [press, answer, shown] of [
  ["Approve", () => Response.json({ allowed: false }), "timed out or was canceled"],
  ["Cancel", () => Response.json({ allowed: true }), "already approved"],
  ["Approve", () => Response.json({ error: "gone" }, { status: 409 }), "no longer valid"],
  ["Approve", () => Response.json({ error: "down" }, { status: 503 }), "No answer from the host"],
  [undefined, undefined, "The request timed out"],
] as const)
  test(`an English page says "${shown}" about a confirmation`, async () => {
    ensureMiniDom();
    setAccountUILanguage("en");
    try {
      const timers = manualTimers();
      const ask = confirmationEvent({
        requestId: "run-english",
        title: "Approve Bash",
        body: "npm test",
      });
      const view = await fixture({
        intercept: (request) =>
          request.url.pathname.endsWith("/confirm") ? answer?.() : ask(request),
      });
      if (press) await mountedConfirmation(view.container).press(press);
      else await timers.fire(50_000);
      const messages = elements(view.tree)
        .filter((item) => item.type === "p" && ["status", "alert"].includes(item.props.role))
        .map((item) => text(item));
      expect(messages).toContainEqual(expect.stringContaining(shown));
      await view.unmount();
    } finally {
      setAccountUILanguage(undefined);
    }
  });

test("a confirmation with unreadable sections is never offered for approval", async () => {
  for (const sections of [
    "npm test",
    [{ label: "要运行的命令" }],
    [{ label: "要运行的命令", text: "x".repeat(30_001) }],
  ]) {
    const view = await fixture({
      intercept: confirmationEvent({
        requestId: "run-invalid",
        title: "批准 Bash",
        body: "npm test",
        sections,
      }),
    });
    expect(text(view.tree)).not.toContain("批准 Bash");
    expect(view.dirty).toBe(false);
    await view.unmount();
  }
});

// The browser reports a refused address on the page and names no frame. Chromium
// and Safari load the refused frame once more around that time, Firefox does not.
async function addressRefused(...loadedFrames: unknown[]) {
  await act(async () => {
    for (const target of loadedFrames) document.dispatchEvent({ type: "load", target } as never);
    document.dispatchEvent({
      type: "securitypolicyviolation",
      effectiveDirective: "frame-src",
    } as never);
    await flushMicrotasks();
  });
}
const otherFrame = { tagName: "IFRAME" };
const REFUSED = "面板想打开其他网址，已拦下";

test("the page says why the browser stopped a Panel from opening another address", async () => {
  const timers = manualTimers();
  const view = await fixture();
  await view.ready();
  await act(async () => {
    document.dispatchEvent({
      type: "securitypolicyviolation",
      effectiveDirective: "img-src",
    } as never);
    await flushMicrotasks();
  });
  await timers.pass(500);
  expect(text(view.tree)).not.toContain("已拦下");
  await addressRefused(view.attach()!.props.ref.current);
  await timers.pass(500);
  expect(text(view.tree)).toContain(REFUSED);
});

test("a Panel in view speaks up when the browser left its page in the frame", async () => {
  const timers = manualTimers();
  const view = await fixture();
  await view.ready();
  await addressRefused();
  await timers.pass(500);
  expect(text(view.tree)).toContain(REFUSED);
});

for (const [browser, loadedFrames] of [
  ["loads that frame again", [otherFrame]],
  ["keeps the page of that frame", []],
] as const)
  test(`a hidden Panel says nothing for another frame when the browser ${browser}`, async () => {
    const timers = manualTimers();
    const view = await fixture();
    await view.ready();
    await view.updateActive(false);
    await addressRefused(...loadedFrames);
    await timers.pass(500);
    await view.updateActive(true);
    expect(text(view.tree)).not.toContain("已拦下");
  });

test("a hidden Panel that was stopped itself says so when the person returns", async () => {
  const timers = manualTimers();
  const view = await fixture();
  await view.ready();
  await view.updateActive(false);
  await addressRefused();
  await timers.pass(50);
  // Now and then the load follows the report.
  await act(async () => {
    document.dispatchEvent({ type: "load", target: view.attach()!.props.ref.current } as never);
  });
  await timers.pass(450);
  await view.updateActive(true);
  expect(text(view.tree)).toContain(REFUSED);
});

test("failed host confirmation can be retried and cancelling explicitly denies the server request", async () => {
  let failing = true;
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({
          cursor: 1,
          events: [
            {
              id: 1,
              event: "host.confirm",
              payload: { requestId: "run-two", title: "运行命令", body: "synthetic command" },
            },
          ],
        });
      if (request.url.pathname.endsWith("/confirm") && failing)
        return Response.json({ error: "temporarily unavailable" }, { status: 503 });
    },
  });
  await click(button(view.tree, "确认执行"));
  expect(text(view.tree)).toContain("暂未收到确认结果");
  expect(text(view.tree)).toContain("运行命令");
  failing = false;
  await click(button(view.tree, "取消"));
  const confirmations = view.requests.filter((request) =>
    request.url.pathname.endsWith("/confirm"),
  );
  expect(confirmations.map((request) => request.body)).toEqual([
    { requestId: "run-two", allowed: true },
    { requestId: "run-two", allowed: false },
  ]);
  expect(view.attach()!.props.inert).toBe(false);
});

const directoryRoot = "r".repeat(24);
const directoryDownloads = "d".repeat(24);
function directoryEvent(requestId = "directory-one", expiresAt = Date.now() + 300_000) {
  return {
    id: 1,
    event: "host.confirm",
    payload: {
      requestId,
      title: "Choose directory",
      body: "Owned project directory",
      expiresAt,
      directoryPicker: {
        kind: "workspace-directory",
        rootPath: "/owned/project",
        rootToken: directoryRoot,
        initialToken: directoryDownloads,
      },
    },
  };
}
function directoryList(request: Request) {
  return Response.json({
    requestId: request.body.requestId,
    directoryToken: request.body.directoryToken,
    rootToken: directoryRoot,
    relativePath: "downloads",
    name: "downloads",
    parentToken: directoryRoot,
    directories: [],
    truncated: false,
  });
}
function directoryRequest(tree: React.ReactNode) {
  return elements(tree).find((item) => item.type === PanelDirectoryPicker)?.props.request as
    | PanelDirectoryRequest
    | undefined;
}

test("directory selection stays in the trusted parent and submits only a chosen token in the original scope", async () => {
  setApiProject(projectA);
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({ cursor: 1, events: [directoryEvent()] });
      if (request.url.pathname.endsWith("/directory-picker")) return directoryList(request);
    },
  });
  await view.ready();
  const picker = directoryRequest(view.tree)!;
  expect(picker.description.initialToken).toBe(directoryDownloads);
  expect(view.dirty).toBe(true);
  expect(view.attach()!.props.inert).toBe(true);
  expect(view.replies.some((item) => item.data.event === "host.confirm")).toBe(false);
  expect(view.requests.some((item) => item.url.pathname.endsWith("/confirm"))).toBe(false);
  setApiProject(projectB);
  await picker.list(directoryRoot, new AbortController().signal);
  expect(view.requests.at(-1)?.url.pathname).toContain(`/p/${projectA}/`);
  picker.finish(true, "/not-a-token");
  expect(view.requests.some((item) => item.url.pathname.endsWith("/confirm"))).toBe(false);
  await act(async () => {
    picker.finish(true, directoryDownloads);
    await flushMicrotasks();
  });
  const confirmed = view.requests.find((item) => item.url.pathname.endsWith("/confirm"))!;
  expect(confirmed.url.pathname).toContain(`/p/${projectA}/`);
  expect(confirmed.body).toEqual({
    requestId: "directory-one",
    allowed: true,
    directoryToken: directoryDownloads,
  });
  expect(view.dirty).toBe(false);
  expect(directoryRequest(view.tree)).toBeUndefined();
});

test("directory confirmation failure preserves the picker; cancel sends no directory choice", async () => {
  let failing = true;
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({ cursor: 1, events: [directoryEvent()] });
      if (request.url.pathname.endsWith("/directory-picker")) return directoryList(request);
      if (request.url.pathname.endsWith("/confirm") && failing)
        return Response.json({ error: "Owned unavailable response" }, { status: 503 });
    },
  });
  const picker = directoryRequest(view.tree)!;
  await act(async () => {
    picker.finish(true, directoryDownloads);
    await flushMicrotasks();
  });
  expect(directoryRequest(view.tree)).toBe(picker);
  expect(view.dirty).toBe(true);
  expect(
    elements(view.tree).find((item) => item.type === PanelDirectoryPicker)?.props.confirmationError,
  ).toContain("暂未收到");
  failing = false;
  await act(async () => {
    picker.finish(false, directoryDownloads);
    await flushMicrotasks();
  });
  expect(
    view.requests.filter((item) => item.url.pathname.endsWith("/confirm")).map((item) => item.body),
  ).toEqual([
    { requestId: "directory-one", allowed: true, directoryToken: directoryDownloads },
    { requestId: "directory-one", allowed: false },
  ]);
  expect(directoryRequest(view.tree)).toBeUndefined();
});

test("directory expiry retires pending reads and old callbacks cannot approve a later request", async () => {
  const timers = manualTimers();
  let resolveList!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    resolveList = resolve;
  });
  let event = directoryEvent("directory-first", Date.now() + 300_000);
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({ cursor: event.id, events: [event] });
      if (request.url.pathname.endsWith("/directory-picker")) return held;
    },
  });
  const old = directoryRequest(view.tree)!;
  const read = view.requests.find((item) => item.url.pathname.endsWith("/directory-picker"))!;
  await timers.fire(300_000);
  expect(directoryRequest(view.tree)).toBeUndefined();
  expect(read.signal?.aborted).toBe(true);
  event = { ...directoryEvent("directory-next"), id: 2 };
  await timers.fire(1_000);
  expect(directoryRequest(view.tree)?.requestId).toBe("directory-next");
  await act(async () => {
    old.finish(true, directoryDownloads);
    resolveList(directoryList(read));
    await flushMicrotasks();
  });
  expect(view.requests.some((item) => item.url.pathname.endsWith("/confirm"))).toBe(false);
  expect(directoryRequest(view.tree)?.requestId).toBe("directory-next");
  const latest = directoryRequest(view.tree)!;
  await view.unmount();
  await expect(latest.list(directoryRoot, new AbortController().signal)).rejects.toThrow("已结束");
  latest.finish(true, directoryRoot);
  expect(view.requests.some((item) => item.url.pathname.endsWith("/confirm"))).toBe(false);
});

test("a confirmation that already timed out does not close the panel", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({
          cursor: 1,
          events: [
            {
              id: 1,
              event: "host.confirm",
              payload: { requestId: "run-three", title: "运行命令", body: "synthetic command" },
            },
          ],
        });
      if (request.url.pathname.endsWith("/confirm"))
        return Response.json({ accepted: true, allowed: false });
    },
  });
  await click(button(view.tree, "确认执行"));
  expect(text(view.tree)).toContain("此确认已超时");
  expect(view.attach()).toBeDefined();
  expect(view.authLost).toBe(0);
});

test("a fresh confirmation retires the expired feedback while preserving ordinary notices", async () => {
  const timers = manualTimers();
  const view = await fixture({
    intercept(request) {
      if (!request.url.pathname.endsWith("/events")) return;
      const id = Number(request.url.searchParams.get("after")) + 1;
      return Response.json({
        cursor: id,
        events: [
          {
            id,
            event: "host.confirm",
            payload: {
              requestId: `run-${id}`,
              title: `Confirmation ${id}`,
              body: "synthetic command",
            },
          },
        ],
      });
    },
  });
  await view.ready();
  await view.call("notifications.send", { title: "Keep this notification" });
  await timers.fire(50_000);
  expect(text(view.tree)).toContain("面板操作确认已超时");
  expect(text(view.tree)).toContain("Keep this notification");
  expect(view.dirty).toBe(false);
  await timers.fire(1_000);
  expect(text(view.tree)).toContain("Confirmation 2");
  expect(text(view.tree)).not.toContain("面板操作确认已超时");
  expect(text(view.tree)).toContain("Keep this notification");
  expect(view.attach()!.props.inert).toBe(true);
  expect(view.dirty).toBe(true);
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/confirm"))).toHaveLength(
    0,
  );
  await click(button(view.tree, "确认执行"));
  expect(text(view.tree)).not.toContain("Confirmation 2");
  expect(text(view.tree)).not.toContain("面板操作确认已超时");
  expect(text(view.tree)).toContain("Keep this notification");
  expect(view.dirty).toBe(false);
  expect(view.attach()!.props.inert).toBe(false);
  expect(
    view.requests
      .filter((request) => request.url.pathname.endsWith("/confirm"))
      .map((request) => request.body),
  ).toEqual([{ requestId: "run-2", allowed: true }]);
});

for (const lateStatus of [200, 409]) {
  test(`an expired confirmation's late ${lateStatus} response cannot replace the fresh confirmation`, async () => {
    const timers = manualTimers();
    let resolveFirst!: (value: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const view = await fixture({
      intercept(request) {
        if (request.url.pathname.endsWith("/events")) {
          const id = Number(request.url.searchParams.get("after")) + 1;
          return Response.json({
            cursor: id,
            events: [
              {
                id,
                event: "host.confirm",
                payload: {
                  requestId: `run-${id}`,
                  title: `Confirmation ${id}`,
                  body: "synthetic command",
                },
              },
            ],
          });
        }
        if (request.url.pathname.endsWith("/confirm") && request.body.requestId === "run-1")
          return firstResponse;
      },
    });
    await view.ready();
    await click(button(view.tree, "确认执行"));
    await timers.fire(50_000);
    expect(text(view.tree)).toContain("面板操作确认已超时");
    await timers.fire(1_000);
    await act(async () => {
      resolveFirst(
        Response.json(lateStatus === 200 ? { allowed: false } : { error: "Expired" }, {
          status: lateStatus,
        }),
      );
      await flushMicrotasks();
    });
    expect(text(view.tree)).toContain("Confirmation 2");
    expect(text(view.tree)).not.toContain("已超时");
    expect(text(view.tree)).not.toContain("已失效");
    expect(view.dirty).toBe(true);
    expect(view.attach()!.props.inert).toBe(true);
    await click(button(view.tree, "确认执行"));
    expect(view.dirty).toBe(false);
    expect(
      view.requests
        .filter((request) => request.url.pathname.endsWith("/confirm"))
        .map((request) => request.body),
    ).toEqual([
      { requestId: "run-1", allowed: true },
      { requestId: "run-2", allowed: true },
    ]);
  });
}

test("cancelling after an uncertain approved response reports the server's actual outcome", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({
          cursor: 1,
          events: [
            {
              id: 1,
              event: "host.confirm",
              payload: {
                requestId: "already-approved",
                title: "运行命令",
                body: "synthetic command",
              },
            },
          ],
        });
      if (request.url.pathname.endsWith("/confirm"))
        return Response.json({ accepted: true, allowed: true });
    },
  });
  await click(button(view.tree, "取消"));
  expect(text(view.tree)).toContain("该操作此前已获准执行");
  expect(text(view.tree)).not.toContain("未获准执行");
});

test("only a delivered tool invocation can return one bounded iframe tool result", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events"))
        return Response.json({
          cursor: 1,
          events: [
            {
              id: 1,
              event: "tools.invoke",
              payload: { requestId: "tool-one", toolName: "design.list", args: {} },
            },
          ],
        });
    },
  });
  const result = {
    type: "codeshell-panel:tool-result",
    instanceId,
    requestId: "tool-one",
    result: { items: [] },
  };
  await view.message(result);
  expect(view.requests.some((request) => request.url.pathname.endsWith("/tool-results"))).toBe(
    false,
  );
  await view.ready();
  expect(view.replies.some((reply) => reply.data.event === "tools.invoke")).toBe(true);
  await view.message(result, "https://attacker.invalid");
  await view.message(result, "null", {});
  await view.message({ ...result, instanceId: "other-instance" });
  await view.message({ ...result, requestId: "unseen-tool" });
  await view.message({ ...result, result: "中".repeat(180_000) });
  expect(view.requests.some((request) => request.url.pathname.endsWith("/tool-results"))).toBe(
    false,
  );
  await view.message(result);
  await view.message(result);
  expect(
    view.requests.filter((request) => request.url.pathname.endsWith("/tool-results")),
  ).toHaveLength(1);
});

test("unmount aborts event polling and pending renewal without late UI updates", async () => {
  let resolveRenew!: (response: Response) => void;
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/events")) return new Promise<Response>(() => {});
      if (request.url.pathname.endsWith("/renew"))
        return new Promise<Response>((resolve) => {
          resolveRenew = resolve;
        });
    },
  });
  setSystemTime(prepared.expiresAt - 59_000);
  await view.resume();
  await view.unmount();
  expect(
    view.requests.find((request) => request.url.pathname.endsWith("/events"))!.signal?.aborted,
  ).toBe(true);
  expect(
    view.requests.find((request) => request.url.pathname.endsWith("/renew"))!.signal?.aborted,
  ).toBe(true);
  await act(async () => {
    resolveRenew(Response.json({ expiresAt: Date.now() + 30 * 60_000 }));
    await flushMicrotasks();
  });
  await view.resume();
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/renew"))).toHaveLength(
    1,
  );
  expect(view.requests.filter((request) => request.method === "DELETE")).toHaveLength(1);
});

test("server directory results display the remote path without claiming a local folder opened", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "filesystem.openDirectory")
        return Response.json({
          effect: "filesystem.openDirectory",
          path: "/server/downloads",
          opened: false,
        });
    },
  });
  await view.call("filesystem.openDirectory", { path: "/server/downloads" });
  expect(text(view.tree)).toContain("文件保存在服务器目录：/server/downloads");
  expect(view.replies.at(-1)?.data.result).toEqual({ opened: false, path: "/server/downloads" });
});

test("server directory links open only on a user's click and retain their original workspace", async () => {
  setApiWorkspace("/workspace/original");
  setApiProject(projectA);
  const path = `/api/v1/panels/runtime/${instanceId}/directory/f2f099cc-5c0d-444f-ac44-76165b436e3a`;
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "filesystem.openDirectory")
        return Response.json({
          effect: "filesystem.openDirectory",
          path: "/server/downloads",
          opened: false,
          url: path,
        });
    },
  });
  setApiWorkspace("/workspace/later");
  setApiProject(projectB);
  await view.call("filesystem.openDirectory", { path: "/server/downloads" });
  const link = elements(view.tree).find(
    (item) => item.type === "a" && text(item) === "查看并下载文件",
  )!;
  expect(link.props).toMatchObject({ target: "_blank", rel: "noopener noreferrer" });
  const url = new URL(link.props.href, "http://localhost");
  expect(url.pathname).toBe(`/p/${projectA}${path}`);
  expect(url.searchParams.get("workspace")).toBe("/workspace/original");
  expect(text(view.tree)).toContain("文件保存在服务器目录：/server/downloads");
  expect(view.replies.at(-1)?.data.result).toEqual({ opened: false, path: "/server/downloads" });
  expect(view.requests.some((request) => request.url.pathname === path)).toBe(false);
  await view.unmount();
});

for (const url of [
  "javascript:alert(1)",
  "https://attacker.invalid/directory/f2f099cc-5c0d-444f-ac44-76165b436e3a",
  "/api/v1/panels/runtime/other-instance-1234567890/directory/f2f099cc-5c0d-444f-ac44-76165b436e3a",
  `/api/v1/panels/runtime/${instanceId}/directory/../../auth/status`,
  `/api/v1/panels/runtime/${instanceId}/directory/%2fapi%2fv1%2fauth`,
  `/api/v1/panels/runtime/${instanceId}/directory/f2f099cc-5c0d-444f-ac44-76165b436e3a?redirect=https://attacker.invalid`,
  `/api/v1/panels/runtime/${instanceId}/directory/not-a-handle`,
])
  test(`rejects an unsafe server directory link: ${url}`, async () => {
    const view = await fixture({
      intercept(request) {
        if (request.body?.method === "filesystem.openDirectory")
          return Response.json({
            effect: "filesystem.openDirectory",
            path: "/server/downloads",
            opened: false,
            url,
          });
      },
    });
    await view.call("filesystem.openDirectory", { path: "/server/downloads" });
    expect(elements(view.tree).some((item) => item.type === "a")).toBe(false);
    expect(view.replies.at(-1)?.data.error).toContain("目录链接无效");
  });

test("revoked grants remove their previous directory download links", async () => {
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "filesystem.openDirectory")
        return Response.json({
          effect: "filesystem.openDirectory",
          path: "/server/downloads",
          opened: false,
          url: `/api/v1/panels/runtime/${instanceId}/directory/f2f099cc-5c0d-444f-ac44-76165b436e3a`,
        });
      if (request.body?.method === "context.get")
        return Response.json({ error: "Panel closed" }, { status: 410 });
    },
  });
  await view.call("filesystem.openDirectory", { path: "/server/downloads" });
  expect(text(view.tree)).toContain("查看并下载文件");
  await view.call("context.get");
  expect(text(view.tree)).not.toContain("查看并下载文件");
});

const previewAsset = {
  id: `asset-${"a".repeat(64)}`,
  name: "测试视频.mp4",
  mimeType: "video/mp4",
  bytes: 123,
};
const previewPath = `/api/v1/panels/runtime/${instanceId}/resources/${previewAsset.id}`;
const previewEffect = { effect: "resources.open", asset: previewAsset, url: previewPath };

test("a background preview waits for the retained panel to become visible without replacing its grant", async () => {
  const opened: string[] = [];
  const view = await fixture({
    onPreviewOpen: (key) => opened.push(key),
    intercept(request) {
      if (request.body?.method === "resources.open") return Response.json(previewEffect);
    },
  });
  await view.updateActive(false);
  await view.call("resources.open", { assetId: previewAsset.id });
  expect(opened).toEqual([]);
  await view.updateActive(true);
  expect(opened).toHaveLength(1);
  expect(text(view.tree)).toContain("保存到此设备");
  await view.updateActive(false);
  await view.updateActive(true);
  expect(opened).toHaveLength(1);
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/prepare"))).toHaveLength(
    1,
  );
  expect(view.requests.some((request) => request.method === "DELETE")).toBe(false);
});

test("browser preview and download retain the original project without exposing URLs to the iframe", async () => {
  setApiWorkspace("/workspace/original");
  setApiProject(projectA);
  const view = await fixture({
    intercept(request) {
      if (request.body?.method === "resources.open") return Response.json(previewEffect);
    },
  });
  setApiWorkspace("/workspace/later");
  setApiProject(projectB);
  await view.call("resources.open", { assetId: previewAsset.id });
  const video = elements(view.tree).find((item) => item.type === "video")!;
  expect(video.props).toMatchObject({ controls: true, playsInline: true, preload: "metadata" });
  expect(video.props.autoPlay).toBeUndefined();
  const url = new URL(video.props.src, "http://localhost");
  expect(url.pathname).toBe(`/p/${projectA}${previewPath}`);
  expect(url.searchParams.get("workspace")).toBe("/workspace/original");
  const link = elements(view.tree).find(
    (item) => item.type === "a" && text(item) === "保存到此设备",
  )!;
  const download = new URL(link.props.href, "http://localhost");
  expect(download.pathname).toBe(url.pathname);
  expect(download.searchParams.get("workspace")).toBe("/workspace/original");
  expect(download.searchParams.get("download")).toBe("1");
  expect(view.replies.at(-1)?.data.result).toEqual({ opened: true });
  await act(async () => {
    video.props.onError();
    await flushMicrotasks();
  });
  expect(text(view.tree)).toContain("当前浏览器无法预览");
  expect(elements(view.tree).some((item) => item.type === "video")).toBe(false);
  await click(button(view.tree, "关闭预览"));
  expect(text(view.tree)).not.toContain("保存到此设备");
});

for (const change of [
  { url: "javascript:alert(1)" },
  { url: `https://attacker.invalid${previewPath}` },
  { url: previewPath.replace(instanceId, "other-instance-1234567890") },
  { url: `${previewPath}?workspace=other` },
  { asset: { ...previewAsset, id: `asset-${"b".repeat(64)}` } },
  { asset: { ...previewAsset, bytes: -1 } },
])
  test(`rejects unsafe resource preview effects: ${JSON.stringify(change)}`, async () => {
    const view = await fixture({
      intercept(request) {
        if (request.body?.method === "resources.open")
          return Response.json({ ...previewEffect, ...change });
      },
    });
    await view.call("resources.open", { assetId: previewAsset.id });
    expect(view.replies.at(-1)?.data.error).toContain("预览链接无效");
    expect(text(view.tree)).not.toContain("保存到此设备");
  });

for (const mimeType of ["text/html", "image/svg+xml", "application/pdf"])
  test(`active or unsupported content is download-only: ${mimeType}`, async () => {
    const view = await fixture({
      intercept(request) {
        if (request.body?.method === "resources.open")
          return Response.json({ ...previewEffect, asset: { ...previewAsset, mimeType } });
        if (request.body?.method === "context.get")
          return Response.json({ error: "Panel closed" }, { status: 410 });
      },
    });
    await view.call("resources.open", { assetId: previewAsset.id });
    expect(
      elements(view.tree).some((item) =>
        ["img", "video", "audio", "object", "embed"].includes(String(item.type)),
      ),
    ).toBe(false);
    expect(text(view.tree)).toContain("保存到此设备");
    await view.call("context.get");
    expect(text(view.tree)).not.toContain("保存到此设备");
  });

test("a phone clock fifteen minutes ahead can prepare a panel and answer its directory picker", async () => {
  const hostNow = 1_800_000_000_000;
  setSystemTime(hostNow + 15 * 60_000);
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/prepare"))
        return Response.json({
          ...prepared,
          expiresAt: hostNow + 10 * 60_000,
          serverTime: hostNow,
        });
      if (request.url.pathname.endsWith("/events"))
        return Response.json({
          cursor: 1,
          events: [directoryEvent("skewed", hostNow + 300_000)],
          serverTime: hostNow,
        });
      if (request.url.pathname.endsWith("/directory-picker")) return directoryList(request);
    },
  });
  const picker = directoryRequest(view.tree);
  expect(picker?.requestId).toBe("skewed");
  await act(async () => {
    picker!.finish(true, directoryDownloads);
    await flushMicrotasks();
  });
  expect(view.requests.find((request) => request.url.pathname.endsWith("/confirm"))?.body).toEqual({
    requestId: "skewed",
    allowed: true,
    directoryToken: directoryDownloads,
  });
  expect(view.requests.some((request) => request.method === "DELETE")).toBe(false);
});
