import { afterEach, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { ToastProvider } from "../ui/ToastProvider";
import { replacePanelApps } from "../panels/PanelRegistry";
import { preloadCandidates, approvedPreloads, type PanelPreloads } from "./usePanelPreloads";
import { SessionPanelDock } from "./SessionPanelDock";
import { emptyPanelBucketState } from "./appUtils";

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
let root: Root;
let container: HTMLElement;
let activeBucket: string;
let localPanelsReady: boolean;
let projectPath: string;
let projectPresent: boolean;
let engineSuffix: string;
let panelByBucket: React.ComponentProps<typeof SessionPanelDock>["panelByBucket"];
const a = "project::session-a";
const b = "project::session-b";
const openListeners = new Set<(input: { url: string; bucket: string }) => void>();
const workspaceListeners = new Set<(input: { sessionId: string }) => void>();
let requests: number;
const grants = new Map<string, any>();
// App keeps the tracked project list in state, so it is stable across renders.
let projectListCache: { key: string; list: any[] } | undefined;
function projectList(): any[] {
  const key = `${projectPresent}:${projectPath}`;
  if (projectListCache?.key !== key)
    projectListCache = {
      key,
      list: projectPresent ? [{ id: "project", name: "Project", path: projectPath }] : [],
    };
  return projectListCache.list;
}
async function render(preloads?: PanelPreloads) {
  const noop = () => {};
  await act(async () => {
    root.render(
      <ToastProvider>
        <SessionPanelDock
          preloads={preloads}
          panelBuckets={Object.keys(panelByBucket)}
          panelByBucket={panelByBucket}
          activeBucket={activeBucket}
          isChatView
          localPanelsReady={localPanelsReady}
          projects={projectList()}
          updatePanelBucket={(bucket, next) => {
            panelByBucket = { ...panelByBucket, [bucket]: next(panelByBucket[bucket]!) };
          }}
          onRevealConsumed={noop}
          onOpenCliSessionConsumed={noop}
          panelWidth={480}
          beginPanelResize={noop}
          onAttachImage={noop}
          anchorsByBucket={{}}
          removeAnchor={noop}
          updateAnchorComment={noop}
          resolveEngineSessionIdForBucket={(bucket) =>
            bucket.endsWith("::_none_") ? undefined : `${bucket.split("::")[1]}${engineSuffix}`
          }
          quickChatSessions={{}}
          mainChat={{}}
          busyKeys={new Set()}
          approvalForBucket={() => null}
          noRepoCwd={null}
          permissionOverrides={{}}
          defaultPermissionMode="default"
          modelOverrides={{}}
          defaultSessionModelKey={null}
          quickChatDrafts={{}}
          quickChatAttachments={{}}
          quickChatImageComposer={() => undefined as any}
          imageDetail={undefined}
          ensureQuickChatSession={noop}
          restartQuickChatSession={noop}
          setQuickChatDraft={noop}
          setQuickChatAttachmentState={noop}
          sendQuickChat={noop}
          stop={noop}
          handleAskUserAnswer={noop}
          decideEnvelope={noop}
        />
      </ToastProvider>,
    );
    await flushMicrotasks();
  });
}
beforeEach(() => {
  ensureMiniDom();
  activeBucket = a;
  localPanelsReady = true;
  projectPath = "/repo";
  projectPresent = true;
  engineSuffix = "";
  panelByBucket = {
    [a]: {
      ...emptyPanelBucketState(),
      open: true,
      tabs: [{ id: "browser-a", kind: "browser" }],
      activeId: "browser-a",
      openUrl: { url: "https://example.test/a", nonce: 1 },
    },
  };
  openListeners.clear();
  workspaceListeners.clear();
  grants.clear();
  requests = 0;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => null, setItem() {} },
  });
  Object.assign(window, {
    codeshell: {
      getSessionWorkspace: async () => {
        requests++;
        return { root: "/repo", kind: "main" };
      },
      onWorkspaceChanged(callback: any) {
        workspaceListeners.add(callback);
        return () => workspaceListeners.delete(callback);
      },
      probeLocalhostPorts: async () => [],
      registerBrowserSessionBucket() {},
      registerBrowserGuest() {},
      onBrowserOpenTab(callback: any) {
        openListeners.add(callback);
        return () => openListeners.delete(callback);
      },
      getBuiltInBrowserRuntimeHandoff: async (id: string) =>
        grants.get(id) ?? { sessionId: id, granted: false },
    },
  });
  container = document.createElement("div") as unknown as HTMLElement;
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    await flushMicrotasks();
  });
});
test("retains actual browser tabs and selected target through another session and workspace refresh", async () => {
  grants.set("session-a", {
    sessionId: "session-a",
    guestId: 42,
    granted: true,
    title: "Selected A",
    url: "https://example.test/a",
  });
  await render();
  const view = elements(container, "WEBVIEW")[0];
  expect(view).toBeDefined();
  Object.assign(view, {
    canGoBack: () => false,
    canGoForward: () => false,
    getWebContentsId: () => 42,
  });
  await act(async () => {
    view.dispatchEvent(new Event("dom-ready"));
    await flushMicrotasks();
  });
  await act(async () => {
    openListeners.forEach((cb) => cb({ url: "https://example.test/b", bucket: a }));
    await flushMicrotasks();
  });
  expect(elements(container, "WEBVIEW")).toHaveLength(2);
  activeBucket = b;
  panelByBucket = {
    ...panelByBucket,
    [b]: {
      ...emptyPanelBucketState(),
      open: true,
      tabs: [{ id: "browser-b", kind: "browser" }],
      activeId: "browser-b",
    },
  };
  await render();
  await act(async () => {
    workspaceListeners.forEach((cb) => cb({ sessionId: "session-a" }));
    await flushMicrotasks();
  });
  activeBucket = a;
  await render();
  expect(requests).toBe(3);
  expect(elements(container, "WEBVIEW")).toHaveLength(2);
  expect(elements(container, "WEBVIEW")[0]).toBe(view);
  expect(textOf(container)).toContain("当前对话使用：Selected A");
});

test("keeps selected guests hidden while pending or cloud and admits only the newly resolved bucket", async () => {
  await render();
  const original = elements(container, "WEBVIEW")[0];
  localPanelsReady = false;
  activeBucket = b;
  panelByBucket = {
    ...panelByBucket,
    [b]: {
      ...emptyPanelBucketState(),
      open: true,
      tabs: [{ id: "browser-b", kind: "browser" }],
      activeId: "browser-b",
      openUrl: { url: "https://example.test/b", nonce: 2 },
    },
  };
  await render();
  expect(elements(container, "WEBVIEW")).toEqual([original]);
  const surfaces = elements(container, "DIV").filter(
    (node) => props(node)["data-theme-surface"] === "panel",
  );
  expect(surfaces).toHaveLength(1);
  expect(props(surfaces[0])["aria-hidden"]).toBe(true);
  expect(requests).toBe(1);
  localPanelsReady = true;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(2);
  expect(elements(container, "WEBVIEW")[0]).toBe(original);
  expect(requests).toBe(2);
  localPanelsReady = false;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(2);
  activeBucket = a;
  localPanelsReady = true;
  await render();
  expect(elements(container, "WEBVIEW")[0]).toBe(original);
});

test("does not reuse admission when the session or project identity changes during resolution", async () => {
  await render();
  const original = elements(container, "WEBVIEW")[0];
  localPanelsReady = false;
  engineSuffix = "-replacement";
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(0);
  localPanelsReady = true;
  await render();
  expect(elements(container, "WEBVIEW")[0]).not.toBe(original);
  localPanelsReady = false;
  projectPath = "/repo-replacement";
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(0);
});

test("does not mount any saved body before the initial local runtime resolves", async () => {
  localPanelsReady = false;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(0);
  expect(requests).toBe(0);
  localPanelsReady = true;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(1);
  expect(requests).toBe(1);
});

test("forgets removed projects and buckets instead of restoring their old admission", async () => {
  await render();
  projectPresent = false;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(0);
  localPanelsReady = false;
  projectPresent = true;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(0);
  localPanelsReady = true;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(1);
  const previous = panelByBucket;
  panelByBucket = {};
  await render();
  localPanelsReady = false;
  panelByBucket = previous;
  await render();
  expect(elements(container, "WEBVIEW")).toHaveLength(0);
});

test("replaces an existing guest when its engine or project identity changes while ready", async () => {
  await render();
  const original = elements(container, "WEBVIEW")[0];
  engineSuffix = "-replacement";
  await render();
  const replacement = elements(container, "WEBVIEW")[0];
  expect(replacement).toBeDefined();
  expect(replacement).not.toBe(original);
  projectPath = "/repo-replacement";
  await render();
  expect(elements(container, "WEBVIEW")[0]).not.toBe(replacement);
});

test("an App re-render with unrelated state changes does not re-render mounted panels", async () => {
  await render();
  const tabStripButton = elements(container, "BUTTON")[0];
  const before = props(tabStripButton);
  // render() passes fresh callbacks, a new busy set and a new transcripts map,
  // as App does on every stream batch and composer keystroke.
  await render();
  expect(props(elements(container, "BUTTON")[0])).toBe(before);
  panelByBucket = { [a]: { ...panelByBucket[a]!, requestNonce: 7 } };
  await render();
  expect(props(elements(container, "BUTTON")[0])).not.toBe(before);
});

const warmDescriptor = {
  id: "panel-app:demo",
  appId: "demo",
  title: "Demo",
  version: "1.0.0",
  icon: "panel",
  singleton: true,
  hostId: "demo-host",
  revision: "one",
  packageDigest: "hash",
  supportsPreload: true,
  permissions: [],
} as const;

test("standby preserves webview DOM order during out-of-order promotion and never admits saved tabs in an unvisited bucket", async () => {
  Object.defineProperty(document.documentElement, "classList", {
    configurable: true,
    writable: true,
    value: { contains: () => false },
  });
  Object.defineProperty(HTMLElement.prototype, "getWebContentsId", {
    configurable: true,
    value: () => 588,
  });
  const bindings: Record<string, unknown>[] = [];
  let prepares = 0;
  Object.assign(window.codeshell, {
    preparePanelApp: async () => {
      prepares++;
      return {
        id: warmDescriptor.id,
        src: "cspanel://demo-host/app/index.html",
        partition: "cspanel:demo-host:project",
        revision: "one",
      };
    },
    bindPanelApp: async (input: Record<string, unknown>) => {
      bindings.push(input);
      return true;
    },
  });
  const first = {
    ...warmDescriptor,
    id: "panel-app:first",
    appId: "first",
    hostId: "first-host",
  } as const;
  replacePanelApps([first, warmDescriptor], projectPath);
  const plan = {
    [b]: {
      projectPath,
      sessionId: "session-b",
      panels: [
        { kind: first.id, revision: "one" },
        { kind: warmDescriptor.id, revision: "one" },
      ],
    },
  };
  panelByBucket = { [b]: panelByBucket[a]! };
  try {
    await render(plan);
    expect(openListeners.size).toBe(0);
    expect(panelByBucket[b]?.tabs.map((tab) => tab.id)).toEqual(["browser-a"]);
    const [other, view] = elements(container, "WEBVIEW");
    expect(view).toBeDefined();
    await act(async () => {
      view.dispatchEvent(new Event("dom-ready"));
      await flushMicrotasks();
    });
    expect(bindings.at(-1)).toMatchObject({ guestId: 588, visible: false, preloading: true });
    activeBucket = b;
    panelByBucket = {
      [b]: {
        ...emptyPanelBucketState(),
        open: true,
        tabs: [{ kind: warmDescriptor.id, id: "opened" }],
        activeId: "opened",
      },
    };
    await render(plan);
    expect(elements(container, "WEBVIEW")[0]).toBe(other);
    expect(elements(container, "WEBVIEW")[1]).toBe(view);
    expect(prepares).toBe(2);
    expect(bindings.at(-1)).toMatchObject({ guestId: 588, tabId: "opened", visible: true });
    expect(bindings.at(-1)?.preloading).toBeUndefined();
    panelByBucket = {};
    await render(plan);
    expect(elements(container, "WEBVIEW")).toHaveLength(1);
    expect(elements(container, "WEBVIEW")[0]).toBe(other);
    await render({});
    expect(elements(container, "WEBVIEW")).toHaveLength(0);
    expect(prepares).toBe(2);
  } finally {
    await act(async () => replacePanelApps([], null));
    delete (HTMLElement.prototype as any).getWebContentsId;
  }
});

test("preload requires an eligible local Session, supported app, matching selection and approval", async () => {
  const row = {
    title: "demo",
    createdAt: 0,
    updatedAt: 1,
    id: "session-b",
    engineSessionId: "session-b",
  };
  const indices = {
    project: {
      activeSessionId: "draft",
      sessions: [
        { ...row, id: "draft", pendingFirstRun: true },
        { ...row, id: "team", teamId: "t" },
        { ...row, id: "archived", archived: true },
        row,
      ],
    },
  };
  const pick = (cloud: string | null = null) =>
    preloadCandidates(projectList(), indices, cloud, () => row.id);
  replacePanelApps([{ ...warmDescriptor, supportsPreload: false }], projectPath);
  try {
    expect(pick()).toHaveLength(0);
    replacePanelApps([warmDescriptor], projectPath);
    expect(pick("project")).toHaveLength(0);
    const candidates = pick();
    expect(candidates).toMatchObject([{ bucket: b, sessionId: row.id, appId: "demo" }]);
    let enabled = false;
    let bindingId: string | null = null;
    const api = {
      cloudEnvironment: { getSelection: async () => ({ bindingId }) },
      panelPreloadPreference: async () => enabled,
    } as unknown as typeof window.codeshell;
    expect(await approvedPreloads(candidates, api)).toEqual([]);
    enabled = true;
    expect(await approvedPreloads(candidates, api)).toEqual(candidates);
    bindingId = "cloud";
    expect(await approvedPreloads(candidates, api)).toEqual([]);
  } finally {
    replacePanelApps([], null);
  }
});

test("a trusted project without a conversation preloads and opens in its existing welcome dock", async () => {
  const projectBucket = "project::_none_";
  Object.defineProperty(document.documentElement, "classList", {
    configurable: true,
    writable: true,
    value: { contains: () => false },
  });
  Object.defineProperty(HTMLElement.prototype, "getWebContentsId", {
    configurable: true,
    value: () => 682,
  });
  const bindings: Record<string, unknown>[] = [];
  Object.assign(window.codeshell, {
    preparePanelApp: async () => ({
      id: warmDescriptor.id,
      src: "cspanel://demo-host/app/index.html",
      partition: "cspanel:demo-host:project",
      revision: "one",
    }),
    bindPanelApp: async (input: Record<string, unknown>) => {
      bindings.push(input);
      return true;
    },
  });
  replacePanelApps([warmDescriptor], projectPath);
  panelByBucket = {};
  try {
    const resolve = (): undefined => {
      throw new Error("the empty dock has no Session");
    };
    const candidates = preloadCandidates(projectList(), {}, null, resolve);
    expect(candidates).toMatchObject([{ bucket: projectBucket, sessionId: null, appId: "demo" }]);
    expect(
      preloadCandidates(
        projectList(),
        { project: { sessions: [], activeSessionId: null } },
        null,
        resolve,
      ),
    ).toEqual(candidates);
    expect(preloadCandidates(projectList(), {}, "project", resolve)).toEqual([]);
    const plan = {
      [projectBucket]: {
        sessionId: null,
        projectPath,
        panels: [{ kind: warmDescriptor.id, revision: "one" }],
      },
    };
    await render(plan);
    expect(panelByBucket).toEqual({});
    const [guest] = elements(container, "WEBVIEW");
    await act(async () => {
      guest.dispatchEvent(new Event("dom-ready"));
      await flushMicrotasks();
    });
    expect(bindings.at(-1)).toMatchObject({
      cwd: projectPath,
      sessionId: null,
      visible: false,
      preloading: true,
    });
    Object.assign(window.codeshell, {
      getSessionWorkspaceAuthority: async () => {
        requests++;
        throw new Error("unknown session");
      },
    });
    const draftBucket = "project::first-draft";
    activeBucket = draftBucket;
    const promoted = { [projectBucket]: { ...plan[projectBucket], firstDraftBucket: draftBucket } };
    panelByBucket = {
      [draftBucket]: {
        ...emptyPanelBucketState(),
        open: true,
        tabs: [{ kind: warmDescriptor.id, id: "opened" }],
        activeId: "opened",
      },
    };
    await render(promoted);
    expect(elements(container, "WEBVIEW")[0]).toBe(guest);
    expect(bindings.at(-1)).toMatchObject({
      cwd: projectPath,
      sessionId: "first-draft",
      visible: true,
      tabId: "opened",
    });
    expect(requests).toBe(1);
    await render(promoted);
    expect(elements(container, "WEBVIEW")[0]).toBe(guest);
  } finally {
    await act(async () => replacePanelApps([], null));
    delete (HTMLElement.prototype as any).getWebContentsId;
  }
});

test("an ineligible or unresolved conversation is never rebound to the project root", () => {
  replacePanelApps([warmDescriptor], projectPath);
  try {
    const row = { id: "id", engineSessionId: "id", title: "demo", createdAt: 1, updatedAt: 1 };
    for (const session of [
      row,
      { ...row, archived: true },
      { ...row, pendingFirstRun: true },
      { ...row, source: "automation" as const },
      { ...row, teamId: "team" },
    ]) {
      const index = { activeSessionId: session.id, sessions: [session] };
      expect(preloadCandidates(projectList(), { project: index }, null, () => undefined)).toEqual(
        [],
      );
    }
  } finally {
    replacePanelApps([], null);
  }
});
