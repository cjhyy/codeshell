import { afterEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  ManagedPanel,
  PanelDiscovery,
  PanelReview,
  PanelSnapshot,
} from "../../server/src/panels/types.js";
import { ensureMiniDom, flushMicrotasks } from "../src/test-utils/renderHook.js";
import { setAccountUILanguage } from "../src/lib/uiLanguage.js";
import { setApiWorkspace, setApiProject } from "./api-context.js";
import { HubPanels, type HubPanelsProps } from "./HubPanels.js";
import { HubFiles } from "./HubFiles.js";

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
function button(tree: React.ReactNode, label: string, index = 0): Element {
  const found = elements(tree).filter(
    (element) => element.type === "button" && text(element) === label,
  )[index];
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
const source = {
  kind: "git" as const,
  url: "https://github.com/synthetic-owner/test-panels.git",
  ref: "main",
  commit: "a".repeat(40),
  subdir: "apps/test-panel",
};
const review: PanelReview = {
  kind: "install",
  reviewToken: "opaque-reviewed-content",
  expiresAt: Date.now() + 60 * 60 * 1000,
  expectedRevision: null,
  source,
  compatibility: { supported: true, reasons: [] },
  preview: {
    id: "test-panel",
    version: "1.0.0",
    title: { default: "Test panel", "zh-CN": "验收面板" },
    description: "A synthetic installable panel",
    entry: "ui/index.html",
    icon: "panel",
    singleton: true,
    permissions: ["context.workspace", "workspace.read"],
    agent: {
      tools: [
        {
          name: "read_data",
          description: "Reads sample data",
          inputSchema: { type: "object" },
          readOnly: true,
        },
      ],
      skills: ["agent/skills/test-skill/SKILL.md"],
    },
    alreadyInstalled: false,
    source: { kind: "git", label: source.url },
    warnings: [],
  },
};
const discovery: PanelDiscovery = {
  source,
  panels: [
    {
      subdir: source.subdir,
      source: { ...source, ref: source.ref },
      id: review.preview.id,
      version: review.preview.version,
      title: review.preview.title,
      description: review.preview.description,
      icon: "panel",
    },
  ],
  issues: [],
};
function panel(patch: Partial<ManagedPanel> = {}): ManagedPanel {
  const { alreadyInstalled: _installed, warnings: _warnings, ...manifest } = review.preview;
  return {
    ...manifest,
    revision: "original-revision",
    bound: true,
    enabled: true,
    globalDisabled: false,
    updatable: true,
    source: { ...source, label: source.url },
    compatibility: { supported: true, reasons: [] },
    ...patch,
  };
}
const originalFetch = globalThis.fetch;
const unmounts: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  globalThis.fetch = originalFetch;
  setApiWorkspace(undefined);
  setApiProject(null);
});

interface Request {
  url: URL;
  method: string;
  body?: Record<string, any>;
  signal?: AbortSignal | null;
}
async function fixture(
  options: {
    panels?: ManagedPanel[];
    issues?: PanelSnapshot["issues"];
    review?: PanelReview;
    discovery?: PanelDiscovery;
    canRestorePackages?: boolean;
    workspace?: string;
    hasProject?: boolean;
    host?: HubPanelsProps["host"];
    intercept?: (request: Request) => Response | Promise<Response> | undefined;
  } = {},
) {
  ensureMiniDom();
  let snapshot: PanelSnapshot = {
    panels: options.panels ?? [],
    issues: options.issues,
    workspace: options.workspace ?? "/workspace/original",
    hasProject: options.hasProject ?? true,
    canRestorePackages: options.canRestorePackages,
  };
  const requests: Request[] = [];
  const opened: ManagedPanel[] = [];
  let changed = 0;
  let authLost = 0;
  globalThis.fetch = (async (path, init) => {
    const request = {
      url: new URL(String(path), "http://localhost"),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      signal: init?.signal,
    };
    requests.push(request);
    const intercepted = options.intercept?.(request);
    if (intercepted) return intercepted;
    const { pathname } = request.url;
    if (pathname === "/api/v1/panels" && request.method === "GET") return Response.json(snapshot);
    if (pathname === "/api/v1/panels/github/discover")
      return Response.json(options.discovery ?? discovery);
    if (pathname === "/api/v1/panels/preview") return Response.json(options.review ?? review);
    if (pathname.endsWith("/update-preview"))
      return Response.json({
        ...(options.review ?? review),
        kind: "update",
        expectedRevision: snapshot.panels[0]?.revision,
      });
    if (pathname === "/api/v1/panels/install") {
      snapshot = {
        ...snapshot,
        panels: [panel({ bound: !!request.body?.bind, enabled: !!request.body?.bind })],
      };
      return Response.json({ id: review.preview.id });
    }
    if (pathname.endsWith("/binding")) {
      snapshot = {
        ...snapshot,
        panels: snapshot.panels.map((value) => ({
          ...value,
          bound: !!request.body?.bound,
          enabled: !!request.body?.bound,
        })),
      };
      return Response.json(snapshot);
    }
    if (pathname === `/api/v1/panels/${review.preview.id}` && request.method === "DELETE") {
      snapshot = { ...snapshot, panels: [] };
      return Response.json({ removed: true });
    }
    throw new Error(`Unexpected fixture request: ${request.method} ${pathname}`);
  }) as typeof fetch;
  let tree!: Element;
  let dirty = false;
  let version = 0;
  function MountedPanels() {
    tree = HubPanels({
      onAuthLost: () => authLost++,
      onDirtyChange: (value) => {
        dirty = value;
      },
      onChanged: () => changed++,
      onOpen: (value) => {
        opened.push(value);
      },
      configurationVersion: version,
      host: options.host,
    });
    return tree;
  }
  const root = createRoot(document.createElement("div"));
  const render = () =>
    act(async () => {
      root.render(<MountedPanels />);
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
  return {
    get tree() {
      return tree;
    },
    get dirty() {
      return dirty;
    },
    get changed() {
      return changed;
    },
    get authLost() {
      return authLost;
    },
    requests,
    opened,
    unmount,
    async refresh(panels: ManagedPanel[]) {
      snapshot = { ...snapshot, panels };
      version++;
      await render();
    },
  };
}

test("paired panels show the Host binding project and open existing bindings without rebinding", async () => {
  setApiWorkspace("/workspace/project-worktree");
  const view = await fixture({
    panels: [panel()],
    workspace: "/workspace/电脑项目",
    host: "desktop",
  });
  expect(text(view.tree)).toContain("绑定项目：/workspace/电脑项目");
  expect(text(view.tree)).toContain("同一项目与电脑共用面板绑定");
  expect(text(view.tree)).toContain("不同项目的绑定独立");
  await click(button(view.tree, "打开面板"));
  expect(view.opened.map((item) => item.id)).toEqual(["test-panel"]);
  expect(view.requests.every((request) => request.method === "GET")).toBe(true);
  expect(view.requests[0].url.searchParams.get("workspace")).toBe("/workspace/project-worktree");
});

test("a different unbound project never inherits the desktop binding", async () => {
  const view = await fixture({
    panels: [panel({ bound: false, enabled: false })],
    workspace: "/workspace/another-project",
    host: "desktop",
  });
  expect(text(view.tree)).toContain("绑定项目：/workspace/another-project");
  expect(button(view.tree, "打开面板").props.disabled).toBe(true);
  expect(button(view.tree, "绑定工作区").props.disabled).not.toBe(true);
  expect(view.requests.every((request) => request.method === "GET")).toBe(true);
});

test("changing language keeps the same paired panel and does not reload its binding", async () => {
  const paired = panel({
    title: { default: "Fallback", en: "English panel", "zh-CN": "配对面板" },
  });
  const view = await fixture({ host: "desktop", panels: [paired] });
  try {
    expect(text(view.tree)).toContain("配对面板");
    const before = view.requests.length;
    await act(async () => setAccountUILanguage("en"));
    expect(text(view.tree)).toContain("English panel");
    expect(text(view.tree)).toContain("Desktop and Web share panel links");
    await click(button(view.tree, "Open panel"));
    expect(view.opened.map((item) => item.id)).toEqual([paired.id]);
    expect(view.requests).toHaveLength(before);
  } finally {
    await act(async () => setAccountUILanguage(undefined));
    await view.unmount();
  }
});

test("no-project and Hub views do not claim a shared desktop binding", async () => {
  const unbound = await fixture({ hasProject: false, host: "desktop" });
  expect(text(unbound.tree)).toContain("请先选择一个项目");
  expect(text(unbound.tree)).not.toContain("绑定项目：");
  expect(text(unbound.tree)).not.toContain("与电脑共用");
  await unbound.unmount();
  const hub = await fixture();
  expect(text(hub.tree)).toContain("绑定项目：/workspace/original");
  expect(text(hub.tree)).not.toContain("与电脑共用");
});

test("GitHub discovery reviews the selected candidate and installs only its opaque token before opening", async () => {
  setApiWorkspace("/workspace/演示 %20");
  const view = await fixture();
  await click(button(view.tree, "浏览官方仓库"));
  expect(text(view.tree)).toContain("找到 1 个面板");
  await click(button(view.tree, "审阅安装"));
  expect(text(view.tree)).toContain(source.commit);
  expect(text(view.tree)).toContain("读取工作区文件");
  expect(text(view.tree)).toContain("Skill · test-skill");
  expect(view.dirty).toBe(true);
  expect(view.requests.find((request) => request.url.pathname.endsWith("/preview"))?.body).toEqual({
    source: discovery.panels[0].source,
  });
  await click(button(view.tree, "确认安装"));
  const install = view.requests.find((request) => request.url.pathname.endsWith("/install"))!;
  expect(install.body).toEqual({ reviewToken: review.reviewToken, bind: true });
  expect(install.url.searchParams.get("workspace")).toBe("/workspace/演示 %20");
  expect(view.changed).toBe(1);
  expect(view.dirty).toBe(false);
  await click(button(view.tree, "打开面板"));
  expect(view.opened.map((item) => item.id)).toEqual(["test-panel"]);
});

test("unsupported installed panels cannot be opened or newly bound", async () => {
  const unsupported = { supported: false, reasons: ["此面板需要桌面专属的进程能力。"] };
  const view = await fixture({
    panels: [panel({ bound: false, enabled: false, compatibility: unsupported })],
  });
  expect(button(view.tree, "打开面板").props.disabled).toBe(true);
  expect(button(view.tree, "绑定工作区").props.disabled).toBe(true);
  // The compatibility is deserialized through the same endpoint as a real host.
  expect(elements(view.tree).find((item) => item.props.value?.reasons)?.props.value).toEqual(
    unsupported,
  );
  expect(view.opened).toHaveLength(0);
});

test("partial host support remains usable and is described before binding", async () => {
  const partial = { supported: true, reasons: ["基础界面可用；视频转码需要桌面宿主。"] };
  const view = await fixture({
    panels: [panel({ compatibility: partial })],
    review: { ...review, compatibility: partial },
  });
  expect(button(view.tree, "打开面板").props.disabled).not.toBe(true);
  const compatibility = elements(view.tree).find((item) => item.props.value?.reasons)!;
  expect(
    text((compatibility.type as (props: any) => React.ReactNode)(compatibility.props)),
  ).toContain("部分功能可用");
  await click(button(view.tree, "检查更新"));
  expect(text(view.tree)).toContain("已绑定当前工作区，更新将保留绑定");
  await click(button(view.tree, "确认更新"));
  expect(
    view.requests.find((request) => request.url.pathname.endsWith("/install"))?.body?.bind,
  ).toBe(true);
});

test("an unsafe-to-run panel may be installed but never automatically bound", async () => {
  const view = await fixture({
    review: { ...review, compatibility: { supported: false, reasons: ["缺少安全隔离运行条件。"] } },
  });
  await click(button(view.tree, "浏览官方仓库"));
  await click(button(view.tree, "审阅安装"));
  expect(text(view.tree)).toContain("当前 Web 工作台无法绑定或打开它");
  const bind = elements(view.tree).find(
    (item) => item.type === "input" && item.props.type === "checkbox",
  )!;
  expect(bind.props.checked).toBe(false);
  expect(bind.props.disabled).toBe(true);
  await click(button(view.tree, "确认安装"));
  expect(
    view.requests.find((request) => request.url.pathname.endsWith("/install"))?.body?.bind,
  ).toBe(false);
});

test("the all-panels entry reviews one candidate at a time and requires a separate install for each", async () => {
  const second = {
    ...discovery.panels[0],
    id: "second-panel",
    subdir: "apps/second-panel",
    source: { ...source, subdir: "apps/second-panel" },
    title: { default: "Second panel" },
  };
  const view = await fixture({
    discovery: { ...discovery, panels: [discovery.panels[0], second] },
    intercept(request) {
      if (
        request.url.pathname === "/api/v1/panels/preview" &&
        request.body?.source.subdir === "apps/second-panel"
      )
        return Response.json({
          ...review,
          reviewToken: "second-reviewed-token",
          source: second.source,
          preview: { ...review.preview, id: second.id, title: second.title },
        });
    },
  });
  await click(button(view.tree, "浏览官方仓库"));
  await click(button(view.tree, "逐个审阅未安装面板（2）"));
  expect(text(view.tree)).toContain("正在审阅第 1 / 2 个面板");
  expect(view.requests.some((request) => request.url.pathname.endsWith("/install"))).toBe(false);
  await click(button(view.tree, "确认安装"));
  expect(text(view.tree)).toContain("正在审阅第 2 / 2 个面板");
  expect(text(view.tree)).toContain("Second panel");
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/install"))).toHaveLength(
    1,
  );
  await click(button(view.tree, "确认安装"));
  expect(
    view.requests
      .filter((request) => request.url.pathname.endsWith("/install"))
      .map((request) => request.body?.reviewToken),
  ).toEqual(["opaque-reviewed-content", "second-reviewed-token"]);
  expect(view.dirty).toBe(false);
  expect(text(view.tree)).not.toContain("正在审阅第");
});

test("skipping and cancelling sequential review never installs unconfirmed candidates", async () => {
  const second = {
    ...discovery.panels[0],
    id: "second-panel",
    subdir: "apps/second-panel",
    source: { ...source, subdir: "apps/second-panel" },
  };
  const view = await fixture({
    discovery: { ...discovery, panels: [discovery.panels[0], second] },
  });
  await click(button(view.tree, "浏览官方仓库"));
  await click(button(view.tree, "逐个审阅未安装面板（2）"));
  await click(button(view.tree, "跳过此面板"));
  expect(text(view.tree)).toContain("正在审阅第 2 / 2 个面板");
  await click(button(view.tree, "取消逐个审阅"));
  expect(text(view.tree)).not.toContain("正在审阅第");
  expect(view.requests.some((request) => request.url.pathname.endsWith("/install"))).toBe(false);
});

test("a stale reviewed version cannot be resubmitted and must be explicitly reviewed again", async () => {
  let installCount = 0;
  const view = await fixture({
    panels: [panel()],
    intercept(request) {
      if (request.url.pathname.endsWith("/install") && installCount++ === 0)
        return Response.json({ error: "另一设备已更新此面板。" }, { status: 409 });
    },
  });
  await click(button(view.tree, "检查更新"));
  await click(button(view.tree, "确认更新"));
  expect(text(view.tree)).toContain("另一设备已更新此面板。");
  expect(text(view.tree)).not.toContain("确认更新");
  await view.refresh([panel({ revision: "concurrent-revision" })]);
  await click(button(view.tree, "重新审阅"));
  const previews = view.requests.filter((request) =>
    request.url.pathname.endsWith("/update-preview"),
  );
  expect(previews.map((request) => request.body)).toEqual([
    { expectedRevision: "original-revision" },
    { expectedRevision: "concurrent-revision" },
  ]);
  expect(installCount).toBe(1);
});

test("an expired review performs no install request", async () => {
  const view = await fixture({ review: { ...review, expiresAt: Date.now() - 1 } });
  await click(button(view.tree, "浏览官方仓库"));
  await click(button(view.tree, "审阅安装"));
  await click(button(view.tree, "确认安装"));
  expect(text(view.tree)).toContain("安装审阅已过期");
  expect(view.requests.some((request) => request.url.pathname.endsWith("/install"))).toBe(false);
  expect(button(view.tree, "重新审阅")).toBeDefined();
});

test("binding and confirmed uninstall carry the reviewed local revision", async () => {
  const view = await fixture({ panels: [panel({ bound: false, enabled: false })] });
  await click(button(view.tree, "绑定工作区"));
  expect(view.requests.find((request) => request.method === "PATCH")?.body).toEqual({
    bound: true,
    expectedRevision: "original-revision",
  });
  await click(button(view.tree, "卸载"));
  expect(view.requests.some((request) => request.method === "DELETE")).toBe(false);
  expect(text(view.tree)).toContain("其他工作区也将无法打开它");
  await click(button(view.tree, "确认卸载"));
  expect(view.requests.find((request) => request.method === "DELETE")?.body).toEqual({
    expectedRevision: "original-revision",
  });
  expect(text(view.tree)).toContain("还没有安装面板");
});

test("configuration refresh picks up a desktop binding while preserving an open review", async () => {
  const view = await fixture({
    panels: [panel({ bound: false, enabled: false })],
    host: "desktop",
  });
  await click(button(view.tree, "检查更新"));
  const requestsBeforeRefresh = view.requests.length;
  await view.refresh([panel({ revision: "desktop-bound-revision" })]);
  expect(button(view.tree, "打开面板").props.disabled).not.toBe(true);
  expect(button(view.tree, "解除绑定")).toBeDefined();
  expect(text(view.tree)).toContain("审阅面板更新");
  expect(text(view.tree)).toContain(source.commit);
  expect(view.dirty).toBe(true);
  expect(
    view.requests.slice(requestsBeforeRefresh).every((request) => request.method === "GET"),
  ).toBe(true);
  expect(
    view.requests.filter((request) => request.url.pathname.endsWith("/update-preview")),
  ).toHaveLength(1);
});

test("a concurrent panel change requires reviewing the new version before uninstalling", async () => {
  const view = await fixture({ panels: [panel()] });
  await click(button(view.tree, "卸载"));
  await view.refresh([panel({ revision: "updated-revision", version: "2.0.0" })]);
  expect(button(view.tree, "确认卸载").props.disabled).toBe(true);
  expect(text(view.tree)).toContain("面板已被其他设备修改");
  await click(button(view.tree, "查看最新版本"));
  expect(view.requests.some((request) => request.method === "DELETE")).toBe(false);
  await click(button(view.tree, "确认卸载"));
  expect(view.requests.find((request) => request.method === "DELETE")?.body).toEqual({
    expectedRevision: "updated-revision",
  });
});

test("an existing candidate updates its installed source instead of overwriting from a new repository", async () => {
  const view = await fixture({ panels: [panel()] });
  await click(button(view.tree, "浏览官方仓库"));
  await click(button(view.tree, "已安装 · 检查更新"));
  expect(view.requests.some((request) => request.url.pathname === "/api/v1/panels/preview")).toBe(
    false,
  );
  expect(
    view.requests.find((request) => request.url.pathname.endsWith("/update-preview"))?.body,
  ).toEqual({
    expectedRevision: "original-revision",
  });
});

test("unmount aborts the captured workspace mutation and ignores its late response", async () => {
  setApiWorkspace("/workspace/original");
  let resolveInstall!: (response: Response) => void;
  const view = await fixture({
    intercept(request) {
      if (request.url.pathname.endsWith("/install"))
        return new Promise<Response>((resolve) => {
          resolveInstall = resolve;
        });
    },
  });
  await click(button(view.tree, "浏览官方仓库"));
  await click(button(view.tree, "审阅安装"));
  await click(button(view.tree, "确认安装"));
  const install = view.requests.find((request) => request.url.pathname.endsWith("/install"))!;
  setApiWorkspace("/workspace/later");
  await view.unmount();
  expect(install.signal?.aborted).toBe(true);
  expect(install.url.searchParams.get("workspace")).toBe("/workspace/original");
  await act(async () => {
    resolveInstall(Response.json({ id: "test-panel" }));
    await flushMicrotasks();
  });
  expect(view.changed).toBe(0);
  expect(view.dirty).toBe(false);
});

test("expired host authentication returns control to the shared sign-in flow", async () => {
  const view = await fixture({
    intercept: () => Response.json({ error: "Session expired" }, { status: 401 }),
  });
  expect(view.authLost).toBe(1);
  expect(view.requests).toHaveLength(1);
  expect(button(view.tree, "浏览官方仓库").props.disabled).toBe(true);
});

function restoreFixture() {
  const installed = panel({ version: "2.0.0", packageDigest: "b".repeat(64) });
  const version = {
    version: "1.0.0",
    packageDigest: "a".repeat(64),
    permissions: ["storage", "workspace.write"],
    compatibility: { supported: true, reasons: [] },
  };
  const history = {
    appId: installed.id,
    title: installed.title,
    expectedRevision: installed.revision,
    current: { version: installed.version, packageDigest: installed.packageDigest },
    versions: [version],
    unavailablePackages: 1,
  };
  const restore = {
    ...version,
    appId: installed.id,
    title: installed.title,
    current: history.current,
    addedPermissions: ["workspace.write"],
    expectedRevision: installed.revision,
    reviewToken: "restore-owner-token",
    expiresAt: Date.now() + 60_000,
  };
  return { installed, history, restore };
}

test("retained version restoration reviews permissions and submits only the owner review token", async () => {
  const data = restoreFixture();
  const view = await fixture({
    panels: [data.installed],
    canRestorePackages: true,
    intercept: (request) => {
      if (request.url.pathname.endsWith("/versions")) return Response.json(data.history);
      if (request.url.pathname.endsWith("/restore-preview")) return Response.json(data.restore);
      if (request.url.pathname.endsWith("/restore"))
        return Response.json({ id: data.installed.id });
    },
  });
  await click(button(view.tree, "项目版本"));
  expect(text(view.tree)).toContain("不会恢复旧数据");
  expect(text(view.tree)).toContain("无法校验");
  await click(button(view.tree, "审阅 v1.0.0"));
  expect(text(view.tree)).toContain("新增权限");
  expect(text(view.tree)).toContain("修改工作区文件");
  await click(button(view.tree, "确认权限并恢复项目版本"));
  expect(view.requests.find((request) => request.url.pathname.endsWith("/restore"))?.body).toEqual({
    reviewToken: data.restore.reviewToken,
  });
  expect(
    view.requests.find((request) => request.url.pathname.endsWith("/restore-preview"))?.body,
  ).toEqual({
    packageDigest: data.restore.packageDigest,
    expectedRevision: data.installed.revision,
  });
  expect(view.changed).toBe(1);
  expect(text(view.tree)).toContain("已恢复为 v1.0.0");
});

test("closing a restore review cancels it on the Host and keeps the dialog on cancellation failure", async () => {
  const data = restoreFixture();
  let rejectCancellation = true;
  const view = await fixture({
    panels: [data.installed],
    canRestorePackages: true,
    intercept: (request) => {
      if (request.url.pathname.endsWith("/versions")) return Response.json(data.history);
      if (request.url.pathname.endsWith("/restore-preview")) return Response.json(data.restore);
      if (request.url.pathname.endsWith("/restore/review") && request.method === "DELETE")
        return rejectCancellation
          ? Response.json({ error: "Cancellation unavailable" }, { status: 503 })
          : Response.json({ cancelled: true });
    },
  });
  await click(button(view.tree, "项目版本"));
  await click(button(view.tree, "审阅 v1.0.0"));
  await click(button(view.tree, "关闭版本记录"));
  expect(text(view.tree)).toContain("Cancellation unavailable");
  expect(button(view.tree, "确认权限并恢复项目版本")).toBeDefined();
  rejectCancellation = false;
  await click(button(view.tree, "关闭版本记录"));
  expect(text(view.tree)).not.toContain("确认权限并恢复项目版本");
  expect(
    view.requests
      .filter((request) => request.url.pathname.endsWith("/restore/review"))
      .map((request) => ({ method: request.method, body: request.body })),
  ).toEqual([
    { method: "DELETE", body: { reviewToken: data.restore.reviewToken } },
    { method: "DELETE", body: { reviewToken: data.restore.reviewToken } },
  ]);
  expect(view.changed).toBe(0);
});

test("opening uninstall releases the prior version review without restoring or uninstalling", async () => {
  const data = restoreFixture();
  const view = await fixture({
    panels: [data.installed],
    canRestorePackages: true,
    intercept: (request) => {
      if (request.url.pathname.endsWith("/versions")) return Response.json(data.history);
      if (request.url.pathname.endsWith("/restore-preview")) return Response.json(data.restore);
      if (request.url.pathname.endsWith("/restore/review"))
        return Response.json({ cancelled: true });
    },
  });
  await click(button(view.tree, "项目版本"));
  await click(button(view.tree, "审阅 v1.0.0"));
  await click(button(view.tree, "卸载"));
  const cancellations = view.requests.filter((request) =>
    request.url.pathname.endsWith("/restore/review"),
  );
  expect(cancellations.map(({ method, body }) => ({ method, body }))).toEqual([
    { method: "DELETE", body: { reviewToken: data.restore.reviewToken } },
  ]);
  expect(text(view.tree)).not.toContain("确认权限并恢复项目版本");
  expect(view.changed).toBe(0);
});

for (const late of [false, true])
  test(`leaving a workspace cancels ${late ? "late" : "held"} restore review at its original target`, async () => {
    const data = restoreFixture();
    let release!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const view = await fixture({
      panels: [data.installed],
      canRestorePackages: true,
      intercept: (request) => {
        if (request.url.pathname.endsWith("/versions")) return Response.json(data.history);
        if (request.url.pathname.endsWith("/restore-preview"))
          return late ? delayed : Response.json(data.restore);
        if (request.url.pathname.endsWith("/restore/review"))
          return Response.json({ cancelled: true });
      },
    });
    await click(button(view.tree, "项目版本"));
    await click(button(view.tree, "审阅 v1.0.0"));
    const issued = view.requests.find((request) =>
      request.url.pathname.endsWith("/restore-preview"),
    )!;
    setApiWorkspace("/workspace/new");
    setApiProject("12345678-1234-1234-1234-123456789abc");
    await view.unmount();
    if (late) {
      release(Response.json(data.restore));
      await act(async () => {
        await flushMicrotasks();
      });
    }
    const cancellations = view.requests.filter((request) =>
      request.url.pathname.endsWith("/restore/review"),
    );
    expect(cancellations).toHaveLength(1);
    expect(cancellations[0]!.url.pathname).toBe("/api/v1/panels/restore/review");
    expect(cancellations[0]!.url.search).toBe(issued.url.search);
    expect(cancellations[0]!.body).toEqual({ reviewToken: data.restore.reviewToken });
    expect(view.changed).toBe(0);
  });

test("a peer project change disables the held restore review without resubmitting it", async () => {
  const data = restoreFixture();
  const view = await fixture({
    panels: [data.installed],
    canRestorePackages: true,
    intercept: (request) => {
      if (request.url.pathname.endsWith("/versions")) return Response.json(data.history);
      if (request.url.pathname.endsWith("/restore-preview")) return Response.json(data.restore);
    },
  });
  await click(button(view.tree, "项目版本"));
  await click(button(view.tree, "审阅 v1.0.0"));
  await view.refresh([panel({ version: "3.0.0", revision: "peer-version" })]);
  expect(button(view.tree, "确认权限并恢复项目版本").props.disabled).toBe(true);
  expect(text(view.tree)).toContain("项目或审阅已变化");
  expect(view.requests.filter((request) => request.url.pathname.endsWith("/restore"))).toHaveLength(
    0,
  );
});

test("an unavailable package has a repair entry without a runnable panel and reviews all permissions", async () => {
  const data = restoreFixture();
  const history = { ...data.history, current: { ...data.history.current, unavailable: true } };
  const restore = {
    ...data.restore,
    current: history.current,
    addedPermissions: data.restore.permissions,
  };
  const view = await fixture({
    issues: [
      {
        id: data.installed.id,
        revision: data.installed.revision,
        version: "2.0.0",
        code: "package_unavailable",
        bound: true,
        globalDisabled: false,
      },
    ],
    canRestorePackages: true,
    intercept: (request) => {
      if (request.url.pathname.endsWith("/versions")) return Response.json(history);
      if (request.url.pathname.endsWith("/restore-preview")) return Response.json(restore);
      if (request.url.pathname.endsWith("/restore"))
        return Response.json({ id: data.installed.id });
    },
  });
  expect(text(view.tree)).toContain("安装包缺失或无法校验");
  await click(button(view.tree, "检查可用版本"));
  expect(text(view.tree)).toContain("全部权限");
  await click(button(view.tree, "审阅 v1.0.0"));
  expect(text(view.tree)).toContain("需重新确认");
  await click(button(view.tree, "确认权限并恢复项目版本"));
  expect(view.changed).toBe(1);
  expect(view.requests.find((request) => request.url.pathname.endsWith("/restore"))?.body).toEqual({
    reviewToken: restore.reviewToken,
  });
});

// HubFiles renders workspace .html pages in the same kind of opaque-origin frame.
const FILE_PROJECT = "0b4c4c1e-6f1d-4f43-9d5e-3a8f2b8f7c11";
const PREVIEW_TOKEN = "A".repeat(43);

function nodeProps(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}
function findNode(node: any, match: (node: any) => boolean): any {
  if (match(node)) return node;
  for (const child of node.childNodes ?? []) {
    const found = findNode(child, match);
    if (found) return found;
  }
  return undefined;
}
function nodeText(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? "";
  // React writes a lone text child straight to the element's textContent.
  if (!node.childNodes?.length) return node.textContent ?? "";
  return Array.from(node.childNodes).map(nodeText).join("");
}

async function mountFiles(path: string, mint: () => Response) {
  ensureMiniDom();
  // The preview scrolls and focuses itself; the minimal DOM has no layout.
  const element = Object.getPrototypeOf(document.createElement("article"));
  element.scrollIntoView ??= () => undefined;
  element.focus ??= () => undefined;
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.includes("/api/v1/files/html-preview?")) return mint();
    if (url.includes("/api/v1/files/content?"))
      return json({
        path,
        name: path.split("/").at(-1),
        size: 20,
        kind: "text",
        content: "<h1>source</h1>",
      });
    return json({ path: "site", files: [], truncated: false });
  }) as typeof fetch;
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => {
    root.render(<HubFiles initialPath={path} openVersion={1} onAuthLost={() => undefined} />);
    await flushMicrotasks();
  });
  await act(async () => flushMicrotasks());
  unmounts.push(async () => act(async () => root.unmount()));
  return { container, requests };
}

test("an .html file renders as a sandboxed page with source one click away", async () => {
  setApiProject(FILE_PROJECT);
  const { container, requests } = await mountFiles("site/page.html", () =>
    Response.json({ url: `/api/v1/files/html-preview/${PREVIEW_TOKEN}/page.html`, expiresAt: 1 }),
  );
  expect(requests.some((url) => url.includes("html-preview?path=site%2Fpage.html"))).toBe(true);
  const frame = findNode(container, (node) => node.tagName === "IFRAME");
  const props = nodeProps(frame);
  expect(props.src).toBe(`/p/${FILE_PROJECT}/api/v1/files/html-preview/${PREVIEW_TOKEN}/page.html`);
  // Never allow-same-origin: the page must not share the app's origin.
  expect(props.sandbox).toContain("allow-scripts");
  expect(props.sandbox).not.toContain("allow-same-origin");

  const toggle = findNode(container, (node) => "data-file-view-toggle" in nodeProps(node));
  expect(nodeText(toggle)).toBe("源码");
  await act(async () => {
    nodeProps(toggle).onClick();
    await flushMicrotasks();
  });
  expect(findNode(container, (node) => node.tagName === "IFRAME")).toBeUndefined();
  expect(nodeText(container)).toContain("<h1>source</h1>");
});

test("an .html page that was stopped from opening another address says how to go on", async () => {
  const { container } = await mountFiles("site/page.html", () =>
    Response.json({ url: `/api/v1/files/html-preview/${PREVIEW_TOKEN}/page.html`, expiresAt: 1 }),
  );
  const page = () => findNode(container, (node) => node.tagName === "IFRAME");
  document.dispatchEvent({ type: "load", target: page() } as never);
  // The browser's report names no frame; the refused one loads again around it.
  const refused = (target: unknown) =>
    act(async () => {
      document.dispatchEvent({ type: "load", target } as never);
      document.dispatchEvent({
        type: "securitypolicyviolation",
        effectiveDirective: "frame-src",
      } as never);
      await new Promise((resolve) => setTimeout(resolve, 550));
    });
  // A Panel stays in the page while Files is open and answers for itself.
  await refused({ tagName: "IFRAME" });
  expect(nodeText(container)).not.toContain("已拦下");
  await refused(page());
  expect(nodeText(container)).toContain("页面想打开其他网址，已拦下");
  expect(nodeText(container)).toContain("在新标签页打开");
  expect(page()).toBeDefined();
  // Refresh brings the page back, and the explanation goes.
  await act(async () => {
    nodeProps(
      findNode(container, (node) => node.tagName === "BUTTON" && nodeText(node) === "刷新"),
    ).onClick();
    await flushMicrotasks();
  });
  await act(async () => flushMicrotasks());
  expect(page()).toBeDefined();
  expect(nodeText(container)).not.toContain("已拦下");
});

test("a host that cannot render the page falls back to source with a notice", async () => {
  const { container } = await mountFiles("site/old.htm", () =>
    Response.json({ error: "not found" }, { status: 404 }),
  );
  expect(findNode(container, (node) => node.tagName === "IFRAME")).toBeUndefined();
  expect(nodeText(container)).toContain("<h1>source</h1>");
  expect(nodeText(container)).toContain("已按源码显示");
  expect(findNode(container, (node) => "data-file-view-toggle" in nodeProps(node))).toBeUndefined();
});

test("a malformed preview URL from the host is never framed", async () => {
  const { container } = await mountFiles("site/page.html", () =>
    Response.json({ url: "https://attacker.invalid/x.html" }),
  );
  expect(findNode(container, (node) => node.tagName === "IFRAME")).toBeUndefined();
  expect(nodeText(container)).toContain("<h1>source</h1>");
});
