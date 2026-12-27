import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import { replacePanelApps } from "../panels/PanelRegistry";
import {
  addStartupPanels,
  firstStartupPanel,
  panelOpensOnStartup,
  setFirstStartupPanel,
  setPanelStartup,
  subscribeFirstStartupPanel,
} from "../panels/panelStartup";
import { emptyPanelBucketState, type PanelBucketState } from "./appUtils";
import { usePanelStartup } from "./usePanelStartup";
import { usePanelAppCatalog } from "./usePanelAppCatalog";
import { planDesktopConsoles, scheduleDesktopConsoles } from "../panels/desktopConsoleStartup";
import { MAX_TERMINALS } from "../panels/terminalTabsState";

let storage: PropertyDescriptor | undefined;
let bridge: PropertyDescriptor | undefined;
let hook: Awaited<ReturnType<typeof renderHook<unknown>>> | undefined;
const app = (id: string) => ({
  id: "panel-app:" + id,
  appId: id,
  title: id,
  version: "1",
  hostId: id,
  revision: "first",
  permissions: [],
  singleton: false,
  icon: "panel" as const,
});

beforeEach(() => {
  ensureMiniDom();
  storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  bridge = Object.getOwnPropertyDescriptor(window, "codeshell");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  Object.defineProperty(window, "codeshell", {
    configurable: true,
    value: { getTrust: async () => "trusted" },
  });
  replacePanelApps([app("first"), app("second")], null, { first: ["/a", "/b"], second: ["/a"] });
});

afterEach(async () => {
  await hook?.unmount();
  hook = undefined;
  replacePanelApps([], null);
  if (storage) Object.defineProperty(globalThis, "localStorage", storage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (bridge) Object.defineProperty(window, "codeshell", bridge);
  else Reflect.deleteProperty(window, "codeshell");
});

test("restores opted-in, available tabs once per project without stealing an open dock", async () => {
  let path = "/a",
    bucket = "a-one",
    ready = false;
  let state = {
    ...emptyPanelBucketState(),
    open: true,
    tabs: [{ kind: "files", id: "files-1" }],
    activeId: "files-1",
  } as PanelBucketState;
  const changes: string[] = [];
  const update = (key: string, change: (state: PanelBucketState) => PanelBucketState) => {
    changes.push(key);
    state = change(state);
  };
  setPanelStartup(path, "first", true);
  setPanelStartup(path, "second", true);
  setPanelStartup("/b", "second", true);
  expect(panelOpensOnStartup("/b", "first")).toBe(false);
  hook = await renderHook(() => usePanelStartup(path, bucket, ready, update));
  expect(changes).toEqual([]);
  ready = true;
  await hook.rerender();
  expect(changes).toEqual(["a-one"]);
  expect(state.tabs.map((tab) => tab.kind)).toEqual([
    "files",
    "panel-app:first",
    "panel-app:second",
  ]);
  expect(state.activeId).toBe("files-1");
  const closed = { ...state, open: false };
  const restored = addStartupPanels(closed, ["panel-app:second", "panel-app:first"]);
  expect(restored.activeId).toBe(state.tabs[2]!.id);
  expect(restored.tabs).toHaveLength(3);
  const manual = { ...closed, requestNonce: 1 };
  expect(addStartupPanels(manual, ["panel-app:second"])).toBe(manual);
  bucket = "a-two";
  await hook.rerender();
  path = "/b";
  bucket = "b-one";
  await hook.rerender();
  expect(changes).toEqual(["a-one"]);
  setPanelStartup("/a", "second", false);
  expect(panelOpensOnStartup("/a", "second")).toBe(false);
});

test("startup consoles need a fresh project grant, do not start a shell or serialize approval", async () => {
  const apps = ["first", "second", "disabled", "stale"].map((id, index) => ({
    ...app(id),
    hasConsole: true,
    packageDigest: String(index).repeat(64),
  }));
  replacePanelApps(apps, null, { first: ["/a"], second: ["/a"], disabled: [], stale: ["/a"] });
  const reads: string[] = [];
  window.codeshell.panelDesktopConsolePreference = async (path, appId) => {
    reads.push(path + " " + appId);
    return { revision: "local", selection: { appId, version: "1", current: appId !== "stale" } };
  };
  let state = emptyPanelBucketState();
  let bucket = "a-local";
  let ready = false;
  let updates = 0;
  const update = (_key: string, apply: (s: PanelBucketState) => PanelBucketState) => {
    updates++;
    state = apply(state);
  };
  hook = await renderHook(() => usePanelStartup("/a", bucket, ready, update));
  expect(reads).toEqual([]);
  ready = true;
  await hook.rerender();
  expect(reads.sort()).toEqual(["/a first", "/a second", "/a stale"]);
  expect(state.tabs).toHaveLength(1);
  expect(state.tabs[0]?.kind).toBe("terminal");
  expect(state.activeId).toBe(state.tabs[0]?.id);
  const restore = state.tabs[0]!.restore as {
    terminals: Array<{ panelAppId: string }>;
    activeId: string;
  };
  expect(restore.terminals.map((t) => t.panelAppId)).toEqual(["first", "second"]);
  expect(JSON.stringify(state.tabs)).not.toContain("packageDigest");
  expect(state.desktopConsoles?.choices.map((item) => item.appId)).toEqual(["first", "second"]);
  bucket = "a-local-2";
  await hook.rerender();
  expect(updates).toBe(1);
});

test("an approved view is usable before a slow CLI check and cannot reopen on a retry", async () => {
  replacePanelApps([{ ...app("first"), hasConsole: true, packageDigest: "a".repeat(64) }], null, {
    first: ["/a"],
  });
  setPanelStartup("/a", "first", true);
  const replies: Array<() => void> = [];
  window.codeshell.panelDesktopConsolePreference = async () =>
    new Promise((resolve) => {
      replies.push(() =>
        resolve({ revision: "ok", selection: { appId: "first", version: "1", current: true } }),
      );
    });
  let state = emptyPanelBucketState();
  const changes: string[][] = [];
  const update = (_key: string, apply: (s: PanelBucketState) => PanelBucketState) => {
    state = apply(state);
    changes.push(state.tabs.map((tab) => tab.kind));
  };
  let ready = true;
  hook = await renderHook(() => usePanelStartup("/a", "local", ready, update));
  expect(replies).toHaveLength(1);
  expect(changes).toEqual([["panel-app:first"]]);
  // Simulate a catalog refresh before Main returns. The old authorization
  // cannot start a terminal. The new one must not reopen a closed view.
  state = emptyPanelBucketState();
  ready = false;
  await hook.rerender();
  await act(async () => replies[0]!());
  expect(changes).toHaveLength(1);
  ready = true;
  await hook.rerender();
  expect(replies).toHaveLength(2);
  expect(changes).toHaveLength(1);
  await act(async () => replies[1]!());
  expect(changes).toEqual([["panel-app:first"], ["terminal"]]);
});

test("a stale catalog result cannot schedule a package that changed during approval", async () => {
  const replace = (digest: string) =>
    replacePanelApps(
      [{ ...app("first"), hasConsole: true, packageDigest: digest.repeat(64) }],
      null,
      { first: ["/a"] },
    );
  replace("a");
  let finish!: () => void;
  window.codeshell.panelDesktopConsolePreference = async () =>
    new Promise((resolve) => {
      finish = () =>
        resolve({ revision: "ok", selection: { appId: "first", version: "1", current: true } });
    });
  let updates = 0;
  hook = await renderHook(() => usePanelStartup("/a", "local", true, () => updates++));
  replace("b");
  await act(async () => finish());
  expect(updates).toBe(0);
});

test("desktop startup preserves active views and terminals, reuses IDs and respects the limit", () => {
  const choices = ["first", "second"].map((appId) => ({
    appId,
    title: appId,
    version: "1",
    packageDigest: "a".repeat(64),
  }));
  const initial = addStartupPanels(emptyPanelBucketState(), ["panel-app:first"]);
  const selected = scheduleDesktopConsoles(initial, "/a", choices);
  expect(selected.activeId).toBe(initial.activeId);
  expect(selected.tabs.map((t) => t.kind)).toEqual(["panel-app:first", "terminal"]);
  const manual = { ...initial, requestNonce: 2 };
  expect(scheduleDesktopConsoles(manual, "/a", choices)).toBe(manual);
  const active = {
    v: 1 as const,
    terminals: [{ id: "shell" }, { id: "a", name: "Custom", panelAppId: "first" }],
    activeId: "shell",
  };
  const { state, plans } = planDesktopConsoles(active, [...choices, ...choices]);
  expect(state.activeId).toBe("shell");
  expect(state.terminals).toHaveLength(3);
  expect(state.terminals[1]).toEqual(active.terminals[1]);
  expect(plans.size).toBe(2);
  expect(plans.get("a")?.appId).toBe("first");
  const full = {
    ...active,
    terminals: [
      ...active.terminals,
      ...Array.from({ length: MAX_TERMINALS - 2 }, (_, i) => ({ id: "item" + i })),
    ],
  };
  const bounded = planDesktopConsoles(full, choices);
  expect(bounded.state).toBe(full);
  expect([...bounded.plans.keys()]).toEqual(["a"]);
  expect(bounded.skipped).toEqual(["second"]);
  const oneSpace = { ...full, terminals: full.terminals.slice(0, -1) };
  const other = { ...choices[0]!, appId: "third" };
  const partial = planDesktopConsoles(oneSpace, [...choices, other, ...choices, other]);
  expect(partial.state.terminals).toHaveLength(MAX_TERMINALS);
  expect(partial.skipped).toEqual(["third"]);
  expect(partial.plans.size).toBe(2);
});

test("the first panel is local to a project, stays optional, and clears when disabled", async () => {
  const changes: (string | null)[] = [];
  const stop = subscribeFirstStartupPanel("/a", () => changes.push(firstStartupPanel("/a")));
  try {
    expect(() => setFirstStartupPanel("/a", "second")).toThrow("disabled");
    setPanelStartup("/a", "first", true);
    setPanelStartup("/a", "second", true);
    setPanelStartup("/b", "first", true);
    setFirstStartupPanel("/b", "first");
    setFirstStartupPanel("/a", "first");
    setFirstStartupPanel("/a", "second");
    expect(firstStartupPanel("/b")).toBe("first");
    let state = emptyPanelBucketState();
    hook = await renderHook(() =>
      usePanelStartup("/a", "a-one", true, (_key, change) => {
        state = change(state);
      }),
    );
    expect(state.tabs.map((tab) => tab.kind)).toEqual(["panel-app:second", "panel-app:first"]);
    expect(state.activeId).toBe(state.tabs[0]?.id);
    setPanelStartup("/a", "second", false);
    setPanelStartup("/a", "second", true);
    expect(firstStartupPanel("/a")).toBeNull();
    expect(changes).toEqual(["first", "second", null]);
  } finally {
    stop();
  }
});

test("an unavailable preference cannot open an unbound panel or prevent another from opening", async () => {
  setPanelStartup("/b", "first", true);
  setPanelStartup("/b", "second", true);
  setFirstStartupPanel("/b", "second");
  let state = emptyPanelBucketState();
  hook = await renderHook(() =>
    usePanelStartup("/b", "b-one", true, (_key, change) => {
      state = change(state);
    }),
  );
  expect(state.tabs.map((tab) => tab.kind)).toEqual(["panel-app:first"]);
});

test("a cold launch waits for the selected project's catalog after the empty boot catalog", async () => {
  let path: string | null = null;
  let finish!: () => void;
  window.codeshell.listPanelAppsForProjects = () =>
    new Promise((resolve) => {
      finish = () =>
        resolve({ descriptors: [app("first")], boundProjectPathsByAppId: { first: ["/a"] } });
    });
  setPanelStartup("/a", "first", true);
  const updates: string[] = [];
  const update = (bucket: string) => updates.push(bucket);
  hook = await renderHook(() => {
    const catalog = usePanelAppCatalog({
      projectPaths: path ? [path] : [],
      activeProjectPath: path,
      locale: "zh",
    });
    usePanelStartup(path, "a-one", !catalog.loading && !catalog.refreshing, update, catalog.error);
  });
  path = "/a";
  await hook.rerender();
  expect(updates).toEqual([]);
  await act(async () => finish());
  expect(updates).toEqual(["a-one"]);
});

test("a partial catalog retries after discovery recovers, without repeating successful opens", async () => {
  let error: string | null = "unavailable";
  replacePanelApps([], null, {});
  const updates: string[] = [];
  const update = (bucket: string) => updates.push(bucket);
  setPanelStartup("/a", "first", true);
  hook = await renderHook(() => usePanelStartup("/a", "/a", true, update, error));
  expect(updates).toEqual([]);
  replacePanelApps([app("first")], null, { first: ["/a"] });
  error = null;
  await hook.rerender();
  expect(updates).toEqual(["/a"]);
  error = "other project failed";
  await hook.rerender();
  expect(updates).toEqual(["/a"]);
});

test("a first trust decision retries a deferred startup without accepting the notification itself as authority", async () => {
  let trusted = false;
  let reads = 0;
  window.codeshell.getTrust = async () => {
    reads++;
    return trusted ? "trusted" : "unknown";
  };
  setPanelStartup("/a", "first", true);
  const updates: string[] = [];
  const update = (key: string) => updates.push(key);
  const current = await renderHook(() => usePanelStartup("/a", "one", true, update));
  hook = current;
  expect(updates).toEqual([]);
  await act(async () => current.result.current("untrusted"));
  expect(reads).toBe(1);
  await act(async () => current.result.current("trusted"));
  expect(reads).toBe(2);
  expect(updates).toEqual([]);
  trusted = true;
  await act(async () => current.result.current("trusted"));
  expect(updates).toEqual(["one"]);
  await act(async () => current.result.current("trusted"));
  expect(updates).toEqual(["one"]);
});

test("late trust, revoked bindings, and untrusted workspaces cannot open a panel", async () => {
  let resume!: (value: "trusted") => void;
  const trust = new Promise<"trusted">((resolve) => {
    resume = resolve;
  });
  window.codeshell.getTrust = async (path) => (path === "/a" ? trust : "untrusted");
  let path = "/a";
  const updates: string[] = [];
  const update = (bucket: string) => updates.push(bucket);
  setPanelStartup("/a", "first", true);
  setPanelStartup("/b", "first", true);
  hook = await renderHook(() => usePanelStartup(path, path, true, update));
  path = "/b";
  await hook.rerender();
  await act(async () => resume("trusted"));
  expect(updates).toEqual([]);
  window.codeshell.getTrust = async () => {
    replacePanelApps([], null);
    return "trusted";
  };
  path = "/a";
  await hook.rerender();
  expect(updates).toEqual([]);
});
