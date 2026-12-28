import { workbenchDirectory } from "../workbenchDirectory";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  PanelAppExtensionSummary,
  PanelAppPreview,
  PanelAppUpdateCheck,
} from "../../preload/types";
import { loadProjects, saveProjects, type TrackedProject } from "../projects";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { panelOpensOnStartup } from "../panels/panelStartup";

// Imported only by the isolated test worker, before Radix observes the DOM.
ensureMiniDom();
const { PanelsTab } = await import("./PanelsTab");
const { DialogProvider } = await import("../ui/DialogProvider");
const { ToastProvider } = await import("../ui/ToastProvider");

function props(node: any): Record<string, any> {
  const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"));
  return key ? node[key] : {};
}

function nodes(node: any): any[] {
  return [node, ...Array.from(node.childNodes ?? []).flatMap(nodes)];
}

function textOf(node: any): string {
  if (node.nodeType === 3) return node.nodeValue ?? node.data ?? "";
  const children = Array.from(node.childNodes ?? []);
  return children.length ? children.map(textOf).join("") : (node.textContent ?? "");
}

function button(label: string, scope: any = document.body): any {
  const found = nodes(scope).find(
    (node) =>
      node.tagName === "BUTTON" &&
      (textOf(node) === label || (props(node)["aria-controls"] && textOf(node).startsWith(label))),
  );
  expect(found).toBeDefined();
  return found;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type UpdatePreviewResult = { ok: true; preview: PanelAppPreview } | { ok: false; error: string };

function panel(id = "video-studio", kind: "git" | "dir" | "zip" = "git"): PanelAppExtensionSummary {
  return {
    id: `panel-app:${id}`,
    appId: id,
    title: id === "video-studio" ? "视频工作台" : id,
    version: "0.6.2",
    revision: "revision-1",
    bindingRevision: "a".repeat(64),
    hostId: id,
    kind: "panel-app",
    icon: "panel",
    singleton: true,
    permissions: ["storage"],
    enabled: false,
    projectBound: false,
    updateSource: {
      kind,
      label: kind === "git" ? "owner/panels/video-studio" : "/panels/local",
      available: true,
    },
  };
}

const preview: PanelAppPreview = {
  id: "video-studio",
  version: "0.6.3",
  title: { default: "视频工作台" },
  entry: "app/index.html",
  icon: "panel",
  singleton: true,
  permissions: ["storage"],
  alreadyInstalled: true,
  reviewToken: "reviewed-package-token",
  source: { kind: "git", label: "owner/panels/video-studio" },
  warnings: [],
};

describe("Panel App update controls", () => {
  let root: Root;
  let container: HTMLElement;
  let savedBridge: PropertyDescriptor | undefined;
  let savedStorage: PropertyDescriptor | undefined;
  let savedProjects: TrackedProject[];
  let bindingReads: string[];
  let apps: PanelAppExtensionSummary[];
  let changed: (() => void) | undefined;
  let checks: Array<[string, boolean | undefined]>;
  let previews: string[];
  let installs: unknown[];
  let check: (app: PanelAppExtensionSummary) => Promise<PanelAppUpdateCheck>;

  beforeEach(() => {
    savedBridge = Object.getOwnPropertyDescriptor(window, "codeshell");
    savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    // V2 projects live in a module snapshot, independently of localStorage.
    savedProjects = loadProjects();
    saveProjects([
      {
        id: "panel-updates-project",
        name: "Panel updates",
        path: "/tmp/project",
        roots: [
          { id: "panel-updates-root", path: "/tmp/project", name: "Panel updates", addedAt: 1 },
        ],
        primaryRootId: "panel-updates-root",
        addedAt: 1,
      },
    ]);
    bindingReads = [];
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    apps = [panel()];
    checks = [];
    previews = [];
    installs = [];
    changed = undefined;
    check = async (app) => ({
      id: app.appId,
      currentVersion: app.version,
      latestVersion: "0.6.3",
      status: app.version === "0.6.3" ? "up-to-date" : "update-available",
      checkedAt: "2026-09-16T10:00:00.000Z",
      sourceKind: app.updateSource.kind,
    });
    Object.defineProperty(window, "codeshell", {
      configurable: true,
      value: {
        listPanelAppExtensions: async () => [...apps],
        getSettings: async () => ({}),
        getPanelAppBindings: async (cwd: string) => {
          bindingReads.push(cwd);
          return apps.map((app) => ({
            appId: app.appId,
            revision: "a".repeat(64),
            bound: app.projectBound,
            globalDisabled: false,
            version: app.version,
          }));
        },
        onPanelAppsChanged: (callback: () => void) => {
          changed = callback;
          return () => {
            changed = undefined;
          };
        },
        checkPanelAppUpdate: (id: string, force?: boolean) => {
          checks.push([id, force]);
          return check(apps.find((app) => app.appId === id)!);
        },
        previewPanelAppUpdate: async (id: string) => {
          previews.push(id);
          return {
            ok: true,
            preview,
            installedPermissions: [...apps.find((app) => app.appId === id)!.permissions],
          };
        },
        installPanelAppUpdate: async (input: unknown) => {
          installs.push(input);
          apps = apps.map((app) => ({ ...app, version: "0.6.3", revision: "revision-2" }));
          changed?.();
          return { ok: true, id: "video-studio" };
        },
      },
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    workbenchDirectory.publish([]);
    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
    document.body.removeChild(container);
    saveProjects(savedProjects);
    if (savedBridge) Object.defineProperty(window, "codeshell", savedBridge);
    else Reflect.deleteProperty(window, "codeshell");
    if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  async function render(
    projectPath = "/tmp/project",
    activeProjectPath: string | null = projectPath,
    query = "",
  ) {
    await act(async () => {
      root.render(
        <ToastProvider>
          <DialogProvider>
            <PanelsTab cwd={projectPath} activeProjectPath={activeProjectPath} query={query} />
          </DialogProvider>
        </ToastProvider>,
      );
      await flushMicrotasks();
    });
  }

  async function click(label: string) {
    await act(async () => {
      props(button(label)).onClick();
      await flushMicrotasks();
    });
  }

  function panelCard(appId = "video-studio") {
    const card = nodes(container).find(
      (node) =>
        node.tagName === "LI" &&
        nodes(node).some((child) => child.tagName === "DIV" && textOf(child) === appId),
    );
    expect(card).toBeDefined();
    return card;
  }

  function updateAlert() {
    return nodes(panelCard()).find((node) => props(node).role === "alert");
  }

  function stubRetainedVersion() {
    apps = [{ ...panel(), projectBound: true }];
    const cancelled: unknown[] = [];
    const version = {
      version: "0.6.1",
      packageDigest: "c".repeat(64),
      permissions: ["storage"],
      compatibility: { supported: true, reasons: [] },
    };
    const history = {
      appId: "video-studio",
      title: { default: "Video Studio" },
      expectedRevision: "a".repeat(64),
      current: { version: "0.6.2", packageDigest: "b".repeat(64) },
      unavailablePackages: 0,
      versions: [version],
    };
    const review = {
      ...version,
      appId: history.appId,
      title: history.title,
      current: history.current,
      expectedRevision: history.expectedRevision,
      addedPermissions: [],
      reviewToken: "cancel-native-review",
      expiresAt: Date.now() + 60_000,
    };
    Object.assign(window.codeshell, {
      getPanelAppPackageHistory: async () => history,
      previewPanelAppRestore: async () => review,
      cancelPanelAppRestore: async (...args: unknown[]) => {
        cancelled.push(args);
        return { cancelled: true };
      },
    });
    return { cancelled, review };
  }

  test("the startup switch persists per project, reports rejected writes and respects disabled apps", async () => {
    const toggle = () =>
      nodes(container).find((node) => props(node)["aria-label"] === "启动时自动打开「视频工作台」");
    const press = async () =>
      act(async () => {
        props(toggle()).onClick({
          stopPropagation() {},
          isPropagationStopped: () => false,
          defaultPrevented: false,
        });
        await flushMicrotasks();
      });
    await render();
    expect(toggle()).toBeUndefined();
    apps = [{ ...panel(), enabled: true, projectBound: true }];
    await act(async () => {
      changed?.();
      await flushMicrotasks();
    });
    expect(props(toggle())["aria-checked"]).toBe(false);
    await press();
    expect(panelOpensOnStartup("/tmp/project", "video-studio")).toBe(true);
    expect(panelOpensOnStartup("/tmp/other", "video-studio")).toBe(false);
    await render("/tmp/project", null);
    expect(toggle()).toBeUndefined();
    await render();
    expect(props(toggle())["aria-checked"]).toBe(true);
    await press();
    expect(panelOpensOnStartup("/tmp/project", "video-studio")).toBe(false);
    localStorage.setItem = () => {
      throw new Error("quota");
    };
    await press();
    expect(props(toggle())["aria-checked"]).toBe(false);
    expect(textOf(container)).toContain("无法保存启动设置");
  });

  test("terminal startup is available before chat and scoped to the matching Extensions project", async () => {
    const calls: unknown[] = [];
    window.codeshell.panelConsolePreference = async (cwd, change) => {
      calls.push({ cwd, change });
      return { revision: "r1", selection: null };
    };
    apps = [
      {
        ...panel(),
        enabled: true,
        projectBound: true,
        hasConsole: true,
        packageDigest: "b".repeat(64),
      },
    ];
    await render("/tmp/project", null);
    expect(textOf(container)).not.toContain("终端启动页");
    await render("/tmp/project", "/tmp/other");
    expect(textOf(container)).not.toContain("终端启动页");
    await render();
    expect(calls).toEqual([]);
    await click("终端启动页");
    expect(calls).toEqual([{ cwd: "/tmp/project", change: undefined }]);
    expect(textOf(container)).toContain("code-shell repl");
    await render("/tmp/project", "/tmp/project", "no results");
    expect(textOf(container)).toContain("code-shell repl");
    expect(calls).toHaveLength(1);
    await render("/tmp/other");
    expect(textOf(container)).not.toContain("code-shell repl");
    expect(calls).toHaveLength(1);
    await click("终端启动页");
    expect(calls.at(-1)).toEqual({ cwd: "/tmp/other", change: undefined });
    await click("终端启动页");
    expect(textOf(container)).not.toContain("code-shell repl");
  });

  test("a GUI-only project offers no CLI toggle, picker or command in Extensions", async () => {
    const reads: string[] = [];
    window.codeshell.panelConsolePreference = async () => ({ revision: "off", selection: null });
    window.codeshell.panelDesktopConsolePreference = async (_cwd, appId) => {
      reads.push(appId);
      return { revision: "off", selection: null };
    };
    apps = [
      { ...panel(), enabled: true, projectBound: true, packageDigest: "b".repeat(64) },
      {
        ...panel("disabled"),
        enabled: false,
        projectBound: true,
        hasConsole: true,
        packageDigest: "c".repeat(64),
      },
    ];
    await render();
    expect(textOf(container)).not.toContain("终端启动页");
    expect(textOf(container)).not.toContain("桌面启动时运行 CLI");
    expect(textOf(container)).not.toContain("复制常驻 CLI");
    expect(reads).toEqual([]);
    window.codeshell.panelConsolePreference = async () => {
      throw new Error("PANEL_STARTUP_UNAUTHORIZED");
    };
    await render("/tmp/untrusted");
    expect(textOf(container)).not.toContain("终端启动页");
    expect(
      nodes(container).some((node) => props(node)["aria-label"] === "启动时自动打开「视频工作台」"),
    ).toBe(true);
  });

  test("removing the last package still leaves a way to clear its terminal startup choice", async () => {
    apps = [];
    const writes: unknown[] = [];
    window.codeshell.panelConsolePreference = async (_cwd, change) => {
      if (change) {
        writes.push(change);
        return { revision: "r2", selection: null };
      }
      return {
        revision: "r1",
        selection: { appId: "old-panel", version: "1.0", current: false },
      };
    };
    await render();
    expect(textOf(container)).toContain("old-panel 1.0");
    expect(writes).toEqual([]);
    await click("恢复普通聊天");
    expect(writes).toEqual([{ expectedRevision: "r1", selection: null }]);
    expect(textOf(container)).not.toContain("old-panel 1.0");
    expect(textOf(container)).toContain("已保存");
  });

  test("copying a console command is explicit and discards replies after leaving a project", async () => {
    const calls: unknown[] = [];
    const pending = deferred<{ command: string; shell: "posix" }>();
    window.codeshell.panelConsoleCommand = async (target) => {
      calls.push(target);
      return pending.promise;
    };
    apps = [{ ...panel(), enabled: true, projectBound: true, hasConsole: true }];
    await render();
    expect(calls).toEqual([]);
    await click("复制常驻 CLI 命令");
    expect(calls).toEqual([
      { appId: "video-studio", projectPath: "/tmp/project", revision: "revision-1" },
    ]);
    await render("/tmp/project", null);
    await act(async () => {
      pending.resolve({ command: "old project", shell: "posix" });
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("复制常驻 CLI 命令");
    window.codeshell.panelConsoleCommand = async () => {
      throw new Error("SERVICE_PACKAGE_CHANGED");
    };
    await render();
    await click("复制常驻 CLI 命令");
    expect(textOf(container)).toContain("无法获取命令");
    expect(textOf(container)).not.toContain("old project");
  });

  test("service notifications re-read state once after a pending request without accepting foreign state", async () => {
    apps = [
      {
        ...panel(),
        enabled: true,
        projectBound: true,
        backgroundServices: {
          feed: {
            entry: "feed",
            channels: { quotes: { maxBytes: 1024 } },
            idleGraceMs: 0,
            maxLifetimeMs: 60000,
          },
        },
      },
    ];
    let notify: ((appId?: string, name?: string) => void) | undefined;
    window.codeshell.onPanelServiceChanged = (listener) => {
      notify = listener;
      return () => {
        notify = undefined;
      };
    };
    const first = deferred<void>();
    let reads = 0;
    window.codeshell.panelServiceStatus = async (_target, change) => {
      expect(change).toBeUndefined();
      if (++reads === 1) {
        await first.promise;
        return { desired: "off", desiredRevision: 0, phase: "stopped", lastError: null };
      }
      return { desired: "always", desiredRevision: 1, phase: "running", lastError: null };
    };
    await render();
    expect(reads).toBe(1);
    await act(async () => {
      notify?.("video-studio", "feed");
      notify?.("video-studio", "feed");
    });
    expect(reads).toBe(1);
    await act(async () => {
      first.resolve();
      await flushMicrotasks();
    });
    expect(reads).toBe(2);
    expect(props(button("随 CodeShell 启动"))["aria-pressed"]).toBe(true);
    expect(textOf(container)).toContain("运行中");
    await act(async () => {
      notify?.("another", "feed");
      notify?.("video-studio", "other");
    });
    expect(reads).toBe(2);
    await act(async () => {
      notify?.();
    });
    expect(reads).toBe(3);
    await render("/tmp/project", null);
    expect(notify).toBeUndefined();
  });

  test("startup controls read only a bound project and recover lost receipts without replaying mutations", async () => {
    apps = [
      {
        ...panel(),
        enabled: true,
        projectBound: true,
        backgroundServices: {
          feed: {
            entry: "feed",
            channels: { quotes: { maxBytes: 1024 } },
            idleGraceMs: 0,
            maxLifetimeMs: 60000,
          },
        },
      },
    ];
    const requests: unknown[] = [];
    window.codeshell.panelServiceStatus = async (target, change) => {
      requests.push([target, change]);
      if (change) throw new Error("SERVICE_REVISION_CONFLICT");
      return requests.length === 1
        ? { desired: "off", desiredRevision: 4, phase: "stopped", lastError: null }
        : { desired: "on-demand", desiredRevision: 5, phase: "running", lastError: null };
    };
    await render("/tmp/project", null);
    expect(requests).toEqual([]);
    await render();
    const target = {
      projectPath: "/tmp/project",
      appId: "video-studio",
      revision: "revision-1",
      name: "feed",
    };
    expect(requests).toEqual([[target, undefined]]);
    await click("随 CodeShell 启动");
    expect(requests).toEqual([
      [target, undefined],
      [target, { desired: "always", expectedRevision: 4 }],
      [target, undefined],
    ]);
    expect(textOf(container)).toContain("启动方式已在别处更改");
    expect(props(button("按需启动"))["aria-pressed"]).toBe(true);
    expect(textOf(container)).toContain("运行中");
  });

  test("project toggles send the displayed Host revision and surface a concurrent phone change", async () => {
    const writes: unknown[] = [];
    Object.assign(window.codeshell, {
      setPanelAppProjectBinding: async (...input: unknown[]) => {
        writes.push(input);
        throw new Error("面板配置已改变，请刷新后重试。");
      },
      setConfigurationSettings: () => {
        throw new Error("Generic settings must not write Panel bindings");
      },
    });
    await render();
    await click("展开");
    const toggle = nodes(container).find((node) => props(node).role === "switch");
    expect(toggle).toBeDefined();
    await act(async () => {
      props(toggle).onClick({
        stopPropagation() {},
        isPropagationStopped: () => false,
        defaultPrevented: false,
      });
      await flushMicrotasks();
    });
    expect(writes).toEqual([["/tmp/project", "video-studio", true, "a".repeat(64)]]);
    expect(textOf(container)).toContain("面板配置已改变，请刷新后重试。");
    expect(
      props(nodes(container).find((node) => props(node).role === "switch"))["aria-checked"],
    ).toBe(false);
  });

  test("structured service blockers reach the project toggle without reporting success", async () => {
    const label = "feed: stop-unconfirmed; original process group 4242; exit unconfirmed";
    window.codeshell.setPanelAppProjectBinding = async () => ({
      ok: false,
      error: "Service exit unconfirmed",
      blockers: [{ kind: "service", count: 1, label }],
    });
    await render();
    await click("展开");
    const toggle = nodes(container).find((node) => props(node).role === "switch");
    await act(async () => {
      props(toggle).onClick({
        stopPropagation() {},
        isPropagationStopped: () => false,
        defaultPrevented: false,
      });
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain(label);
    expect(
      props(nodes(container).find((node) => props(node).role === "switch"))["aria-checked"],
    ).toBe(false);
  });

  test("a rejected project installation never reports success or attempts a separate binding", async () => {
    const writes: unknown[] = [];
    Object.assign(window.codeshell, {
      pickPanelAppSource: async () => ({ kind: "dir", path: "/source" }),
      previewLocalPanelApp: async (_source: unknown, cwd: string) => {
        expect(cwd).toBe("/tmp/project");
        return {
          ok: true,
          preview: {
            ...preview,
            alreadyInstalled: false,
            source: { kind: "dir", label: "source" },
          },
        };
      },
      installLocalPanelApp: async (input: unknown) => {
        writes.push(input);
        return { ok: false, error: "项目面板配置已改变，请重新预览。" };
      },
      setPanelAppProjectBinding: async () => {
        throw new Error("Installation must bind inside the reviewed Host operation");
      },
    });
    await render();
    await click("选择源码文件夹");
    expect(textOf(document.body)).toContain("目标项目：Panel updates");
    await click("确认并安装");
    expect(textOf(document.body)).not.toContain("已安装并绑定到");
    expect(textOf(container)).toContain("项目面板配置已改变，请重新预览。");
    expect(writes).toEqual([
      {
        cwd: "/tmp/project",
        source: { kind: "dir", path: "/source" },
        reviewToken: preview.reviewToken,
        overwrite: false,
      },
    ]);
  });

  test("automatically displays the newer version and its source without opening a dialog", async () => {
    await render();
    expect(bindingReads).toEqual(["/tmp/project"]);
    expect(textOf(container)).toContain("有更新");
    expect(textOf(container)).toContain("v0.6.2 → v0.6.3");
    expect(textOf(container)).toContain("1 个可更新");
    expect(textOf(container)).toContain("GitHub / Git");
    expect(textOf(document.body)).not.toContain("审查 Panel App 更新");
    expect(previews).toEqual([]);
    expect(installs).toEqual([]);
  });

  test("checking again retries an error instead of claiming the panel is current", async () => {
    check = async () => {
      throw new Error("Cannot reach GitHub");
    };
    await render();
    expect(textOf(container)).toContain("检查失败，暂时无法确认是否有更新");
    expect(textOf(container)).not.toContain("已是来源中的最新版本");
    expect(textOf(container)).not.toContain("个可更新");
    await click("检查更新");
    expect(checks).toEqual([
      ["video-studio", false],
      ["video-studio", true],
    ]);
    expect(installs).toEqual([]);
  });

  test("the update action opens the complete review and installs only after confirmation", async () => {
    await render();
    await click("更新到 v0.6.3");
    expect(previews).toEqual(["video-studio"]);
    expect(installs).toEqual([]);
    expect(textOf(document.body)).toContain("审查 Panel App 更新");
    expect(textOf(document.body)).toContain("v0.6.2 → v0.6.3");
    expect(textOf(document.body)).toContain("Host 权限");
    await click("确认并更新");
    expect(installs).toEqual([
      { cwd: "/tmp/project", id: "video-studio", reviewToken: "reviewed-package-token" },
    ]);
    expect(textOf(container)).not.toContain("有更新");
    expect(textOf(container)).not.toContain("个可更新");
    expect(textOf(container)).toContain("v0.6.3");
    expect(textOf(container)).toContain("已是来源中的最新版本");
    expect(button("从源码更新", container)).toBeDefined();
  });

  test("update review explains added and removed Host capabilities before submitting the reviewed token", async () => {
    // A stale row is not the review baseline. The preview response identifies
    // the selected old package whose revision the Host actually reviewed.
    apps = [{ ...panel(), permissions: ["storage", "audio.transcribe"] }];
    Object.assign(window.codeshell, {
      previewPanelAppUpdate: async (id: string) => {
        previews.push(id);
        return {
          ok: true,
          installedPermissions: ["storage", "workspace.read"],
          preview: {
            ...preview,
            permissions: ["storage", "process", "resources", "credentials.connections"],
            agent: {
              tools: [
                {
                  name: "save_fixture_document",
                  description: "将用户确认的草稿保存到已授权项目。",
                  inputSchema: { type: "object" },
                  readOnly: false,
                },
              ],
              skills: ["skills/document-workflow/SKILL.md"],
            },
          },
        };
      },
    });

    await render();
    await click("更新到 v0.6.3");
    const review = nodes(document.body).find((node) => props(node).role === "dialog");
    expect(review).toBeDefined();
    const reviewText = textOf(review);
    expect(
      nodes(review).some(
        (node) => node.tagName === "UL" && props(node)["aria-label"] === "声明的 Host 能力",
      ),
    ).toBe(true);
    expect(reviewText).toContain("本机程序执行");
    expect(reviewText).toContain("启动和管理本机工具进程");
    expect(reviewText).toContain("服务连接授权");
    expect(reviewText).toContain("面板网页不会收到密钥原文");
    for (const permission of [
      "storage",
      "process",
      "resources",
      "credentials.connections",
      "workspace.read",
    ]) {
      expect(reviewText).toContain(permission);
    }
    expect(
      nodes(review).filter((node) => node.tagName === "DIV" && textOf(node) === "新增"),
    ).toHaveLength(3);
    expect(
      nodes(review).filter((node) => node.tagName === "DIV" && textOf(node) === "移除"),
    ).toHaveLength(1);
    expect(reviewText).not.toContain("Host 权限没有变化");
    expect(reviewText).not.toContain("audio.transcribe");
    expect(reviewText).toContain("save_fixture_document");
    expect(reviewText).toContain("将用户确认的草稿保存到已授权项目。");
    expect(reviewText).toContain("可写");
    expect(reviewText).toContain("skills/document-workflow/SKILL.md");
    expect(installs).toEqual([]);

    await click("确认并更新");
    expect(installs).toEqual([
      { cwd: "/tmp/project", id: "video-studio", reviewToken: preview.reviewToken },
    ]);
  });

  test("review reports unchanged permissions when the selected version has the same set", async () => {
    await render();
    await click("更新到 v0.6.3");
    const review = nodes(document.body).find((node) => props(node).role === "dialog");
    expect(textOf(review)).toContain("Host 权限没有变化");
    expect(
      nodes(review).filter(
        (node) => node.tagName === "DIV" && ["新增", "移除"].includes(textOf(node)),
      ),
    ).toHaveLength(0);
    expect(installs).toEqual([]);
  });

  test("an unavailable review baseline does not infer added permissions from the displayed catalog", async () => {
    Object.assign(window.codeshell, {
      previewPanelAppUpdate: async () => ({
        ok: true,
        preview: { ...preview, permissions: ["storage", "process"] },
      }),
    });
    await render();
    await click("更新到 v0.6.3");
    const review = nodes(document.body).find((node) => props(node).role === "dialog");
    expect(textOf(review)).toContain("无法比较原版本权限，请审阅全部能力。");
    expect(textOf(review)).toContain("process");
    expect(
      nodes(review).filter(
        (node) => node.tagName === "DIV" && ["新增", "移除"].includes(textOf(node)),
      ),
    ).toHaveLength(0);
    expect(textOf(review)).not.toContain("Host 权限没有变化");
    expect(installs).toEqual([]);
  });

  test("reimporting an installed panel warns when the previous project package cannot be compared", async () => {
    Object.assign(window.codeshell, {
      pickPanelAppSource: async () => ({ kind: "dir", path: "/fixture-reimport" }),
      // The Host recognizes the app ID, but an unreadable retained package
      // yields neither installedVersion nor installedPermissions.
      previewLocalPanelApp: async () => ({ ok: true, preview }),
    });
    await render();
    await click("选择源码文件夹");
    const review = nodes(document.body).find((node) => props(node).role === "dialog");
    expect(textOf(review)).toContain("安装前审查 Panel App");
    expect(textOf(review)).toContain("无法比较原版本权限，请审阅全部能力。");
    expect(
      nodes(review).filter(
        (node) => node.tagName === "DIV" && ["新增", "移除"].includes(textOf(node)),
      ),
    ).toHaveLength(0);
    expect(textOf(review)).not.toContain("Host 权限没有变化");
    expect(installs).toEqual([]);
  });

  test("installed panel capability details disclose Host authority and bundled Agent tools and Skills", async () => {
    apps = [
      {
        ...panel(),
        permissions: ["storage", "workspace.write", "process"],
        agent: {
          tools: [
            {
              name: "read_fixture_document",
              description: "读取此面板已授权的文档内容。",
              inputSchema: { type: "object" },
              readOnly: true,
            },
            {
              name: "save_fixture_document",
              description: "将用户确认的草稿保存到已授权项目。",
              inputSchema: { type: "object" },
              readOnly: false,
            },
          ],
          skills: ["skills/document-workflow/SKILL.md"],
        },
      },
    ];

    await render();
    const disclosure = button("能力详情", panelCard());
    expect(props(disclosure)["aria-expanded"]).toBe(false);
    expect(textOf(panelCard())).not.toContain("read_fixture_document");
    await click("能力详情");
    expect(props(disclosure)["aria-expanded"]).toBe(true);
    const details = textOf(panelCard());
    expect(details).toContain("声明的 Host 能力");
    expect(details).toContain("workspace.write");
    expect(details).toContain("写入项目文件");
    expect(details).toContain("带文件版本冲突检查");
    expect(details).toContain("process");
    expect(details).toContain("Agent 工具");
    expect(details).toContain("read_fixture_document");
    expect(details).toContain("读取此面板已授权的文档内容。");
    expect(details).toContain("save_fixture_document");
    expect(details).toContain("将用户确认的草稿保存到已授权项目。");
    expect(details).toContain("只读");
    expect(details).toContain("可写");
    expect(details).toContain("document-workflow");
    expect(details).toContain("skills/document-workflow/SKILL.md");
    expect(installs).toEqual([]);
    await act(async () => {
      props(disclosure).onClick();
      await flushMicrotasks();
    });
    expect(props(disclosure)["aria-expanded"]).toBe(false);
    expect(textOf(panelCard())).not.toContain("read_fixture_document");
  });

  for (const failure of ["returned", "thrown"] as const) {
    test(`a ${failure} update preview failure stays next to its update button and can be retried`, async () => {
      const message = "GitHub API 速率限制（每小时 60 次未鉴权请求），稍后再试";
      Object.assign(window.codeshell, {
        previewPanelAppUpdate: async (id: string) => {
          previews.push(id);
          if (failure === "thrown") throw new Error(message);
          return { ok: false, error: message };
        },
      });
      await render();
      await click("更新到 v0.6.3");
      expect(textOf(updateAlert())).toBe(message);
      expect(textOf(document.body)).not.toContain("审查 Panel App 更新");
      expect(props(button("更新到 v0.6.3")).disabled).toBe(false);
      expect(previews).toEqual(["video-studio"]);
      expect(installs).toEqual([]);

      Object.assign(window.codeshell, {
        previewPanelAppUpdate: async (id: string) => {
          previews.push(id);
          return { ok: true, preview };
        },
      });
      await click("更新到 v0.6.3");
      expect(updateAlert()).toBeUndefined();
      expect(textOf(document.body)).toContain("审查 Panel App 更新");
      expect(previews).toEqual(["video-studio", "video-studio"]);
      expect(installs).toEqual([]);
    });
  }

  test("a pending update preview exposes progress and ignores duplicate clicks", async () => {
    const pending = deferred<UpdatePreviewResult>();
    apps = [panel(), panel("other")];
    Object.assign(window.codeshell, {
      previewPanelAppUpdate: (id: string) => {
        previews.push(id);
        return pending.promise;
      },
    });
    await render();
    const action = button("更新到 v0.6.3", panelCard());
    await act(async () => {
      props(action).onClick();
      props(action).onClick();
      await flushMicrotasks();
    });
    expect(previews).toEqual(["video-studio"]);
    expect(props(button("正在获取并校验…", panelCard())).disabled).toBe(true);
    expect(props(button("更新到 v0.6.3", panelCard("other"))).disabled).toBe(true);
    await act(async () => {
      pending.resolve({ ok: true, preview });
      await flushMicrotasks();
    });
    expect(textOf(document.body)).toContain("审查 Panel App 更新");
  });

  for (const completion of ["success", "returned-error", "rejected-error"] as const) {
    test(`a late preview ${completion} cannot replace a different project's pending update`, async () => {
      const previous = deferred<UpdatePreviewResult>();
      const current = deferred<UpdatePreviewResult>();
      Object.assign(window.codeshell, {
        previewPanelAppUpdate: (id: string, cwd: string) => {
          previews.push(id);
          return cwd === "/tmp/project" ? previous.promise : current.promise;
        },
      });
      await render();
      await click("更新到 v0.6.3");
      await render("/tmp/other-project");
      await click("更新到 v0.6.3");
      await act(async () => {
        if (completion === "success") previous.resolve({ ok: true, preview });
        else if (completion === "returned-error")
          previous.resolve({ ok: false, error: "Old project preview failed" });
        else previous.reject(new Error("Old project preview failed"));
        await flushMicrotasks();
      });
      expect(updateAlert()).toBeUndefined();
      expect(textOf(document.body)).not.toContain("审查 Panel App 更新");
      expect(textOf(document.body)).not.toContain("Old project preview failed");
      expect(props(button("正在获取并校验…")).disabled).toBe(true);
      await act(async () => {
        current.resolve({ ok: true, preview });
        await flushMicrotasks();
      });
      expect(textOf(document.body)).toContain("目标项目：/tmp/other-project");
      expect(textOf(document.body)).toContain("审查 Panel App 更新");
    });
  }

  test("closing the active project ignores an update preview even when cwd stays the same", async () => {
    const pending = deferred<UpdatePreviewResult>();
    Object.assign(window.codeshell, {
      previewPanelAppUpdate: () => pending.promise,
    });
    await render();
    await click("更新到 v0.6.3");
    await render("/tmp/project", null);
    await act(async () => {
      pending.resolve({ ok: true, preview });
      await flushMicrotasks();
    });
    expect(textOf(document.body)).not.toContain("审查 Panel App 更新");
    expect(textOf(document.body)).not.toContain("正在获取并校验…");
    expect(installs).toEqual([]);
  });

  for (const failure of ["returned", "thrown"] as const) {
    test(`a ${failure} update installation failure closes the review and reports the affected panel`, async () => {
      Object.assign(window.codeshell, {
        installPanelAppUpdate: async (input: unknown) => {
          installs.push(input);
          if (failure === "thrown") throw new Error("Update installation failed");
          return { ok: false, error: "Update installation failed" };
        },
      });
      await render();
      await click("更新到 v0.6.3");
      await click("确认并更新");
      expect(textOf(updateAlert())).toBe("Update installation failed");
      expect(textOf(document.body)).not.toContain("审查 Panel App 更新");
      expect(textOf(document.body)).not.toContain("已更新视频工作台");
      expect(installs).toEqual([
        { cwd: "/tmp/project", id: "video-studio", reviewToken: preview.reviewToken },
      ]);
      expect(props(button("更新到 v0.6.3")).disabled).toBe(false);
      await click("更新到 v0.6.3");
      expect(updateAlert()).toBeUndefined();
      expect(textOf(document.body)).toContain("审查 Panel App 更新");
    });
  }

  test("a blocked update names its open tabs and closes them only on an explicit forced retry", async () => {
    const blocked = {
      ok: false,
      error: "面板还有正在提交、排队或运行的任务，请结束后再修改。",
      blockers: [
        {
          kind: "panel-call",
          count: 2,
          tabId: "tab-1",
          bucket: "p::session-7",
          sessionId: "session-7",
        },
        {
          kind: "agent-tool",
          count: 1,
          tabId: "tab-1",
          bucket: "p::session-7",
          sessionId: "session-7",
        },
        { kind: "tool-job", count: 1, label: "editor-runtime" },
      ],
    };
    workbenchDirectory.publish([
      {
        sessionId: "session-7",
        projectId: "p",
        source: { origin: "desktop" },
        title: "视频剪辑评审",
      } as Parameters<typeof workbenchDirectory.publish>[0][number],
    ]);
    Object.assign(window.codeshell, {
      installPanelAppUpdate: async (input: { force?: boolean }) => {
        installs.push(input);
        return input.force ? { ok: true, id: "video-studio" } : blocked;
      },
    });
    // The confirmation dialog focuses its action on the next frame.
    const frame = Object.getOwnPropertyDescriptor(window, "requestAnimationFrame"),
      cancelFrame = Object.getOwnPropertyDescriptor(window, "cancelAnimationFrame");
    Object.defineProperty(window, "requestAnimationFrame", {
      configurable: true,
      value: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
    });
    Object.defineProperty(window, "cancelAnimationFrame", {
      configurable: true,
      value: clearTimeout,
    });
    try {
      await render();
      await click("更新到 v0.6.3");
      await click("确认并更新");
      const alert = textOf(updateAlert());
      // One line per open tab, whatever work it holds, then Host work by kind.
      expect(alert).toContain("会话「视频剪辑评审」中的面板标签");
      expect(alert.split("视频剪辑评审")).toHaveLength(2);
      expect(alert).toContain("原生任务 editor-runtime");
      expect(installs).toHaveLength(1);
      await click("关闭这些并更新");
      expect(textOf(document.body)).toContain("会关闭这个项目里打开的「视频工作台」");
      expect(installs).toHaveLength(1);
      await click("关闭并更新");
      expect(installs).toEqual([
        { cwd: "/tmp/project", id: "video-studio", reviewToken: preview.reviewToken },
        { cwd: "/tmp/project", id: "video-studio", reviewToken: preview.reviewToken, force: true },
      ]);
      expect(updateAlert()).toBeUndefined();
    } finally {
      if (frame) Object.defineProperty(window, "requestAnimationFrame", frame);
      else Reflect.deleteProperty(window, "requestAnimationFrame");
      if (cancelFrame) Object.defineProperty(window, "cancelAnimationFrame", cancelFrame);
      else Reflect.deleteProperty(window, "cancelAnimationFrame");
    }
  });

  test("a late update installation failure cannot clear another project's preview progress", async () => {
    const installation = deferred<{ ok: false; error: string }>();
    const nextPreview = deferred<UpdatePreviewResult>();
    Object.assign(window.codeshell, {
      installPanelAppUpdate: (input: unknown) => {
        installs.push(input);
        return installation.promise;
      },
    });
    await render();
    await click("更新到 v0.6.3");
    const action = button("确认并更新");
    await act(async () => {
      props(action).onClick();
      props(action).onClick();
      await flushMicrotasks();
    });
    expect(installs).toHaveLength(1);
    expect(props(button("正在应用已审查版本…")).disabled).toBe(true);
    expect(props(button("更新到 v0.6.3", panelCard())).disabled).toBe(true);
    Object.assign(window.codeshell, {
      previewPanelAppUpdate: () => nextPreview.promise,
    });
    await render("/tmp/other-project");
    await click("更新到 v0.6.3");
    await act(async () => {
      installation.resolve({ ok: false, error: "Old project installation failed" });
      await flushMicrotasks();
    });
    expect(updateAlert()).toBeUndefined();
    expect(textOf(document.body)).not.toContain("Old project installation failed");
    expect(props(button("正在获取并校验…")).disabled).toBe(true);
    await act(async () => {
      nextPreview.resolve({ ok: true, preview });
      await flushMicrotasks();
    });
    expect(textOf(document.body)).toContain("目标项目：/tmp/other-project");
  });

  test("a bound project's retained version is reviewed before the native restore token is submitted", async () => {
    apps = [{ ...panel(), projectBound: true }];
    const calls: unknown[] = [];
    const history = {
      appId: "video-studio",
      title: { default: "Video Studio" },
      expectedRevision: "a".repeat(64),
      current: { version: "0.6.2", packageDigest: "b".repeat(64) },
      unavailablePackages: 0,
      versions: [
        {
          version: "0.6.1",
          packageDigest: "c".repeat(64),
          permissions: ["workspace.write"],
          compatibility: { supported: true, reasons: [] },
        },
      ],
    };
    Object.assign(window.codeshell, {
      getPanelAppPackageHistory: async (...args: unknown[]) => {
        calls.push(["history", ...args]);
        return history;
      },
      previewPanelAppRestore: async (...args: unknown[]) => {
        calls.push(["preview", ...args]);
        return {
          ...history.versions[0],
          appId: history.appId,
          title: history.title,
          current: history.current,
          expectedRevision: history.expectedRevision,
          addedPermissions: ["workspace.write"],
          reviewToken: "native-restore-review",
          expiresAt: Date.now() + 60_000,
        };
      },
      restorePanelAppPackage: async (...args: unknown[]) => {
        calls.push(["restore", ...args]);
        return { ok: true, id: history.appId, packageDigest: "c".repeat(64) };
      },
    });
    await render();
    await click("展开");
    await click("项目版本");
    expect(textOf(document.body)).toContain("不会恢复旧数据");
    await click("审阅 v0.6.1");
    expect(textOf(document.body)).toContain("workspace.write");
    expect(
      nodes(document.body).some((node) => node.tagName === "DIV" && textOf(node) === "新增"),
    ).toBe(true);
    expect(calls).toHaveLength(2);
    await click("确认权限并恢复项目版本");
    expect(calls).toEqual([
      ["history", "/tmp/project", "video-studio", "a".repeat(64)],
      ["preview", "/tmp/project", "video-studio", "c".repeat(64), "a".repeat(64)],
      ["restore", "/tmp/project", "native-restore-review"],
    ]);
  });

  test("native version dialog keeps failed cancellations retryable and releases reviews before closing", async () => {
    const { cancelled } = stubRetainedVersion();
    let failCancellation = true;
    Object.assign(window.codeshell, {
      cancelPanelAppRestore: async (...args: unknown[]) => {
        cancelled.push(args);
        if (failCancellation) throw new Error("Cancellation unavailable");
        return { cancelled: true };
      },
    });
    await render();
    await click("展开");
    await click("项目版本");
    await click("审阅 v0.6.1");
    await click("关闭版本记录");
    expect(textOf(document.body)).toContain("Cancellation unavailable");
    expect(textOf(document.body)).toContain("确认权限并恢复项目版本");
    failCancellation = false;
    await click("关闭版本记录");
    expect(textOf(document.body)).not.toContain("确认权限并恢复项目版本");
    expect(cancelled).toEqual([
      ["/tmp/project", "cancel-native-review"],
      ["/tmp/project", "cancel-native-review"],
    ]);
  });

  test("a failed native restore keeps its review available for cancellation", async () => {
    const { cancelled, review } = stubRetainedVersion();
    Object.assign(window.codeshell, {
      restorePanelAppPackage: async () => ({
        ok: false,
        error: "任务正在运行，请结束后修改面板。",
        blockers: [{ kind: "service", count: 1, label: "feed: stop-unconfirmed" }],
      }),
    });
    await render();
    await click("展开");
    await click("项目版本");
    await click("审阅 v0.6.1");
    await click("确认权限并恢复项目版本");
    expect(textOf(document.body)).toContain("任务正在运行，请结束后修改面板。");
    expect(textOf(document.body)).toContain("feed: stop-unconfirmed");
    expect(button("确认权限并恢复项目版本")).toBeDefined();
    expect(cancelled).toEqual([]);
    await click("关闭版本记录");
    expect(cancelled).toEqual([["/tmp/project", review.reviewToken]]);
    expect(textOf(document.body)).not.toContain("确认权限并恢复项目版本");
  });

  test("leaving a native version review releases its original project lease even if cleanup fails", async () => {
    const { cancelled, review } = stubRetainedVersion();
    Object.assign(window.codeshell, {
      cancelPanelAppRestore: async (...args: unknown[]) => {
        cancelled.push(args);
        throw new Error("Host unavailable during navigation");
      },
    });
    await render();
    await click("展开");
    await click("项目版本");
    await click("审阅 v0.6.1");
    await render("/tmp/other-project");
    expect(cancelled).toEqual([["/tmp/project", review.reviewToken]]);
    expect(textOf(document.body)).not.toContain("确认权限并恢复项目版本");
    expect(textOf(document.body)).not.toContain("Host unavailable during navigation");
  });

  test("a native preview that resolves after project navigation releases only its issuing project token", async () => {
    const { cancelled, review } = stubRetainedVersion();
    let complete!: (value: typeof review) => void;
    const requested: unknown[] = [];
    Object.assign(window.codeshell, {
      previewPanelAppRestore: (...args: unknown[]) => {
        requested.push(args);
        return new Promise<typeof review>((resolve) => {
          complete = resolve;
        });
      },
    });
    await render();
    await click("展开");
    await click("项目版本");
    await click("审阅 v0.6.1");
    expect(requested).toEqual([["/tmp/project", "video-studio", "c".repeat(64), "a".repeat(64)]]);
    await render("/tmp/other-project");
    expect(cancelled).toEqual([]);
    await act(async () => {
      complete(review);
      await flushMicrotasks();
    });
    expect(cancelled).toEqual([["/tmp/project", review.reviewToken]]);
    expect(textOf(document.body)).not.toContain("确认权限并恢复项目版本");
    expect(requested).toHaveLength(1);
  });

  test("an unavailable project package is repaired from a separate diagnostic row", async () => {
    apps = [];
    const calls: unknown[] = [];
    const history = {
      appId: "video-studio",
      title: { default: "Video Studio" },
      expectedRevision: "a".repeat(64),
      current: { version: "0.6.2", packageDigest: "b".repeat(64), unavailable: true },
      unavailablePackages: 0,
      versions: [
        {
          version: "0.6.1",
          packageDigest: "c".repeat(64),
          permissions: ["workspace.write"],
          compatibility: { supported: true, reasons: [] },
        },
      ],
    };
    Object.assign(window.codeshell, {
      getPanelAppBindings: async () => [
        {
          appId: "video-studio",
          revision: "a".repeat(64),
          bound: true,
          globalDisabled: false,
          version: "0.6.2",
          unavailable: true,
        },
      ],
      getPanelAppPackageHistory: async (...args: unknown[]) => {
        calls.push(["history", ...args]);
        return history;
      },
      previewPanelAppRestore: async (...args: unknown[]) => {
        calls.push(["preview", ...args]);
        return {
          ...history.versions[0],
          appId: history.appId,
          title: history.title,
          current: history.current,
          expectedRevision: history.expectedRevision,
          addedPermissions: ["workspace.write"],
          reviewToken: "native-restore-review",
          expiresAt: Date.now() + 60_000,
        };
      },
      restorePanelAppPackage: async (...args: unknown[]) => {
        calls.push(["restore", ...args]);
        return { ok: true, id: history.appId, packageDigest: "c".repeat(64) };
      },
    });
    await render();
    await click("检查可用版本");
    expect(textOf(document.body)).toContain("全部权限");
    expect(textOf(document.body)).toContain("不会恢复旧数据");
    await click("审阅 v0.6.1");
    expect(textOf(document.body)).toContain("需重新确认");
    expect(calls).toHaveLength(2);
    await click("确认权限并恢复项目版本");
    expect(calls).toEqual([
      ["history", "/tmp/project", "video-studio", "a".repeat(64)],
      ["preview", "/tmp/project", "video-studio", "c".repeat(64), "a".repeat(64)],
      ["restore", "/tmp/project", "native-restore-review"],
    ]);
  });

  test("catalog changes from another window remove an obsolete update notice", async () => {
    await render();
    expect(textOf(container)).toContain("有更新");
    await act(async () => {
      apps = [{ ...panel(), version: "0.6.3", revision: "replacement-revision" }];
      changed!();
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("有更新");
    expect(textOf(container)).toContain("已是来源中的最新版本");
  });

  test("local folders, archives, older sources, and same versions remain distinguishable", async () => {
    apps = [panel("same"), panel("older"), panel("local", "dir"), panel("archive", "zip")];
    check = async (app) => ({
      id: app.appId,
      currentVersion: app.version,
      latestVersion: app.appId === "older" ? "0.6.1" : "0.6.2",
      status:
        app.appId === "archive"
          ? "unsupported"
          : app.appId === "older"
            ? "source-older"
            : "up-to-date",
      checkedAt: "2026-09-16T10:00:00.000Z",
      sourceKind: app.updateSource.kind,
    });
    await render();
    const text = textOf(container);
    expect(text).toContain("已是来源中的最新版本");
    expect(text).toContain("来源版本 v0.6.1 低于已安装版本");
    expect(text).toContain("本地目录");
    expect(text).toContain("压缩包");
    expect(text).toContain("此本地来源不支持自动检查版本，请导入新版安装包");
    expect(text).not.toContain("个可更新");
  });
});
