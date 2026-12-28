import { describe, expect, test } from "bun:test";
import { act, useEffect } from "react";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import { PANEL_LAUNCHER_KIND, showStartupSettings } from "../panels/panelLauncherKind";
import { otherPanelTerminals } from "../panels/otherPanelTerminals";
import {
  panelTerminalChoices,
  returnFromLauncher,
  showPanelPicker,
  showPanelTerminal,
  usePanelTerminalPicker,
} from "../panels/panelTerminalNavigation";

// App suites mock the canonical palette module; use the actual registry here.
const { buildCommands, filterPaletteCommands } =
  await import("./CommandPalette?workspace-availability");

describe("command palette workspace availability", () => {
  test("hides Git review until available, while keeping general panels usable", () => {
    ensureMiniDom();
    const opened: string[] = [];
    const options = {
      setViewMode: () => {},
      openPanel: (kind: string) => opened.push(kind),
      toggleSidebar: () => {},
      toggleInspector: () => {},
      openSearch: () => {},
    };
    for (const gitReviewAvailable of [undefined, false]) {
      const commands = buildCommands({ ...options, gitReviewAvailable });
      expect(commands.some((command) => command.id === "go.review")).toBe(false);
      expect(commands.some((command) => command.id === "go.files")).toBe(true);
      expect(commands.some((command) => command.id === "go.browser")).toBe(true);
      expect(commands.some((command) => command.id === "go.terminal")).toBe(true);
    }
    buildCommands({ ...options, gitReviewAvailable: true })
      .find((command) => command.id === "go.review")!
      .run();
    expect(opened).toEqual(["review"]);
  });
});

test("keyboard startup settings reuse the launcher and never start a terminal or a panel", () => {
  ensureMiniDom();
  const state = {
    open: false,
    tabs: [{ id: "notes", kind: "notes" }],
    activeId: "notes",
    requestKind: null,
    requestNonce: 0,
  };
  const shown: ReturnType<typeof showStartupSettings>[] = [];
  const options = {
    setViewMode: () => {},
    openPanel: () => {
      throw Error("unexpected panel");
    },
    toggleSidebar: () => {},
    toggleInspector: () => {},
    openSearch: () => {},
  };
  const openStartupSettings = () => shown.push(showStartupSettings(state, "/local"));
  const matches = (item: { id: string }) => item.id === "go.panelStartup";
  expect(buildCommands(options).some(matches)).toBe(false);
  expect(
    buildCommands({ ...options, localRuntime: false, openStartupSettings }).some(matches),
  ).toBe(false);
  const item = buildCommands({ ...options, openStartupSettings }).find(matches)!;
  expect(shown).toEqual([]);
  expect(item.detail).toBe("Panel startup");
  item.run();
  const first = shown[0]!;
  expect(first.open).toBe(true);
  expect(first.tabs).toEqual([...state.tabs, { id: first.activeId, kind: PANEL_LAUNCHER_KIND }]);
  expect(first.requestKind).toBeNull();
  expect(first.startupSettings).toEqual({ tabId: first.activeId, projectPath: "/local", nonce: 1 });
  const second = showStartupSettings({ ...first, activeId: "notes" }, "/local");
  expect(second.tabs).toBe(first.tabs);
  expect(second.activeId).toBe(first.activeId);
  expect(second.startupSettings?.nonce).toBe(2);
});

test("the local palette can show a panel CLI menu before the first terminal exists", () => {
  ensureMiniDom();
  const state = {
    open: false,
    tabs: [{ id: "files", kind: "files" }],
    activeId: null,
    requestKind: null,
    requestNonce: 0,
  };
  const shown: ReturnType<typeof showPanelPicker>[] = [];
  const options = {
    setViewMode: () => {},
    openPanel: () => {
      throw Error("never reinterpret a menu as a panel command");
    },
    toggleSidebar: () => {},
    toggleInspector: () => {},
    openSearch: () => {},
  };
  const openPanelPicker = () => shown.push(showPanelPicker(state));
  const picker = (item: { id: string }) => item.id === "go.panelPicker";
  expect(buildCommands(options).some(picker)).toBe(false);
  expect(buildCommands({ ...options, localRuntime: false, openPanelPicker }).some(picker)).toBe(
    false,
  );
  const command = buildCommands({ ...options, openPanelPicker }).find(picker)!;
  expect(command.label).toContain("CLI");
  expect(shown).toEqual([]);
  command.run();
  const first = shown[0]!;
  expect(first.open).toBe(true);
  expect(first.tabs).toHaveLength(2);
  expect(first.tabs[1]).toEqual({ kind: "terminal", id: first.activeId });
  expect(first.terminalFocus).toEqual({ dockId: first.activeId, picker: true });
  const again = showPanelPicker({ ...first, activeId: "files" });
  expect(again.tabs).toBe(first.tabs);
  expect(again.activeId).toBe(first.activeId);
  expect(again.requestNonce).toBe(2);
  expect(again.terminalFocus).not.toBe(first.terminalFocus);
});

test("terminal palette entries focus existing local panel tabs by id and cannot create a missing tab", () => {
  ensureMiniDom();
  const restore = {
    v: 1,
    activeId: "shell",
    terminals: [
      { id: "shell" },
      { id: "a", panelAppId: "my-panel", name: "Work" },
      { id: "b", panelAppId: "my-panel", name: "Work", packageDigest: "ignore" },
    ],
  };
  const state = {
    open: false,
    tabs: [{ id: "dock", kind: "terminal", restore }],
    activeId: null,
    requestKind: null,
    requestNonce: 1,
  };
  const selected: ReturnType<typeof showPanelTerminal>[] = [];
  const options = {
    setViewMode: () => {},
    openPanel: () => {
      throw new Error("must not create a new panel");
    },
    toggleSidebar: () => {},
    toggleInspector: () => {},
    openSearch: () => {},
    panelTerminals: panelTerminalChoices(state, (target) =>
      selected.push(showPanelTerminal(state, target)),
    ),
  };
  const choices = (localRuntime: boolean) =>
    buildCommands({ ...options, localRuntime }).filter((item) =>
      item.id.startsWith("go.panelTerminal."),
    );
  expect(choices(false)).toHaveLength(0);
  expect(choices(true).map((c) => c.detail)).toEqual(["CLI my-panel · #2", "CLI my-panel · #3"]);
  expect(selected).toHaveLength(0);
  const second = choices(true)[1]!;
  expect(second.label).toContain("Work");
  second.run();
  const shown = selected[0]!;
  expect(shown.tabs).toBe(state.tabs);
  expect(shown.activeId).toBe("dock");
  expect(shown.open).toBe(true);
  expect(shown.terminalFocus).toEqual({ dockId: "dock", id: "b", appId: "my-panel" });
  const closed = { ...state, tabs: [] };
  expect(showPanelTerminal(closed, shown.terminalFocus!)).toBe(closed);
  expect(showPanelTerminal(state, { ...shown.terminalFocus!, appId: "different" })).toBe(state);
});

test("the launcher consumes only a visible return to an existing panel terminal", () => {
  const target = { dockId: "dock", id: "a", appId: "p1" };
  const launcher = { id: "new", kind: PANEL_LAUNCHER_KIND };
  const dock = {
    id: "dock",
    kind: "terminal",
    restore: { v: 1, terminals: [{ id: "a", panelAppId: "p1" }] },
  };
  const state = {
    open: true,
    activeId: "new",
    tabs: [dock, launcher],
    requestNonce: 2,
    requestKind: null,
  };
  const next = returnFromLauncher(state, target);
  expect(next.tabs).toEqual([dock]);
  expect(next.activeId).toBe("dock");
  expect(next.terminalFocus).toBe(target);
  expect(next.requestNonce).toBe(3);
  expect(returnFromLauncher(next, target)).toBe(next);
  for (const stale of [
    { ...state, open: false },
    { ...state, activeId: "dock" },
    { ...state, tabs: [launcher] },
  ]) {
    expect(returnFromLauncher(stale, target)).toBe(stale);
  }
  expect(returnFromLauncher(state, { ...target, appId: "p2" })).toBe(state);
  expect(returnFromLauncher(state, { ...target, id: "b" })).toBe(state);
});

test("CLI search combines localized titles and custom names with exact terminal numbers", () => {
  ensureMiniDom();
  const runs: number[] = [];
  const commands = buildCommands({
    setViewMode: () => {},
    openPanel: () => {},
    toggleSidebar: () => {},
    toggleInspector: () => {},
    openSearch: () => {},
    openPanelPicker: () => {},
    panelApps: [
      { appId: "quant-lab", title: "投资工作台", run: () => {} },
      { appId: "other", title: "CLI #1", run: () => {} },
    ],
    panelTerminals: [1, 10, 11].map((number) => ({
      id: "t" + number,
      appId: number === 11 ? "old-panel" : "quant-lab",
      name: number === 1 ? "每日复盘" : "Review notes",
      number,
      run: () => runs.push(number),
    })),
  });
  const find = (query: string) => filterPaletteCommands(commands, query).map((item) => item.id);
  expect(find("cli 投资工作台")).toEqual(["go.panelTerminal.t1", "go.panelTerminal.t10"]);
  expect(find("CLI #1")).toEqual(["go.panelTerminal.t1"]);
  expect(find("  Cli   投资 #10 ")).toEqual(["go.panelTerminal.t10"]);
  expect(find("CLI 每日复盘")).toEqual(["go.panelTerminal.t1"]);
  expect(find("CLI quant-lab · #10")).toEqual(["go.panelTerminal.t10"]);
  expect(find("CLI #2")).toEqual([]);
  expect(find("CLI Review NOTES #11")).toEqual(["go.panelTerminal.t11"]);
  expect(find("CLI 投资 复盘 quant")).toEqual(["go.panelTerminal.t1"]);
  expect(find("CLI notes  quant")).toEqual(["go.panelTerminal.t10"]);
  expect(find("CLI quant-lab #11")).toEqual([]);
  expect(find("CLI old-panel")).toEqual(["go.panelTerminal.t11"]);
  expect(find("Panel CLI")).toEqual(["go.panelPicker"]);
  expect(find("投资工作台")).toEqual(["go.panel.quant-lab"]);
  expect(runs).toEqual([]);
  filterPaletteCommands(commands, "CLI #10")[0]!.run();
  expect(runs).toEqual([10]);
});

test("CLI @ offers retained terminals from visible conversations in this project only", () => {
  ensureMiniDom();
  const states = Object.fromEntries(
    ["a::one", "a::two", "a::three", "a::archived", "a::pending", "a::cloud:2", "b::foreign"].map(
      (key) => [
        key,
        {
          open: false,
          tabs: [
            {
              id: "dock",
              kind: "terminal",
              restore: { v: 1, activeId: "t", terminals: [{ id: "t", panelAppId: "test-panel" }] },
            },
          ],
          activeId: null,
          requestKind: null,
          requestNonce: 0,
        },
      ],
    ),
  );
  const index = {
    activeSessionId: "one",
    sessions: ["one", "two", "three", "archived", "pending", "cloud:2", "foreign", "unloaded"].map(
      (id) => ({
        id,
        title: "调研 " + id,
        createdAt: 1,
        updatedAt: 1,
        archived: id === "archived",
        pendingFirstRun: id === "pending",
      }),
    ),
  };
  const calls: unknown[][] = [];
  const others = otherPanelTerminals("a", "a::one", index, states, (...args) => calls.push(args));
  expect(others.map((item) => item.owner)).toEqual(["调研 two", "调研 three"]);
  expect(new Set(others.map((item) => item.id)).size).toBe(2);
  const commands = (localRuntime: boolean) =>
    buildCommands({
      setViewMode: () => {},
      openPanel: () => {},
      toggleSidebar: () => {},
      toggleInspector: () => {},
      openSearch: () => {},
      localRuntime,
      otherTerminals: others,
    });
  const all = commands(true);
  expect(filterPaletteCommands(commands(false), "CLI @")).toHaveLength(0);
  expect(filterPaletteCommands(all, "CLI @")).toHaveLength(2);
  expect(filterPaletteCommands(all, "CLI @test-panel")).toHaveLength(2);
  expect(filterPaletteCommands(all, "CLI @test-panel · #1")).toHaveLength(2);
  expect(filterPaletteCommands(all, "CLI @调研 three #1")).toHaveLength(1);
  expect(filterPaletteCommands(all, "CLI @three test-panel #1")).toHaveLength(1);
  expect(filterPaletteCommands(all, "CLI @调研 three #10")).toHaveLength(0);
  expect(filterPaletteCommands(all, "CLI @#1")).toHaveLength(2);
  expect(filterPaletteCommands(all, "CLI @#2")).toHaveLength(0);
  expect(filterPaletteCommands(all, "CLI #1")).toHaveLength(0);
  expect(filterPaletteCommands(all, "CLI test-panel")).toHaveLength(0);
  expect(filterPaletteCommands(all, "").some((item) => item.terminal?.owner)).toBe(false);
  const matches = filterPaletteCommands(all, "cli @调研 three");
  expect(matches).toHaveLength(1);
  expect(matches[0]!.label).toContain("调研 three");
  expect(calls).toEqual([]);
  matches[0]!.run();
  expect(calls).toEqual([["three", "a::three", { dockId: "dock", id: "t", appId: "test-panel" }]]);
});

test("returning to a mounted terminal honors the new picker request in the same commit", async () => {
  ensureMiniDom();
  let visible = false;
  const hook = await renderHook(() => {
    // The retained TerminalPanel consumes its navigation in a child effect,
    // before the owning dock has run its own visibility effect.
    useEffect(() => {
      if (visible) picker.onOpenChange(true);
    }, [visible]);
    const picker = usePanelTerminalPicker("local", visible);
    return picker;
  });
  try {
    for (const next of [true, false, true]) {
      visible = next;
      await hook.rerender();
      expect(hook.result.current.open).toBe(visible);
    }
  } finally {
    await hook.unmount();
  }
});

test("terminal activity survives opening the launcher but stays in its own conversation", async () => {
  ensureMiniDom();
  let owner = "project-a::chat";
  let visible = true;
  const hook = await renderHook(() => usePanelTerminalPicker(owner, visible));
  try {
    const { activity } = hook.result.current;
    expect(activity.read()).toBeNull();
    const changes: (string | null)[] = [];
    const unsubscribe = activity.subscribe(() => changes.push(activity.read()?.active ?? null));
    const cleanup = activity.publish({ active: "one", connections: new Map() });
    visible = false;
    await hook.rerender();
    expect(hook.result.current.activity).toBe(activity);
    const next = activity.publish({
      active: "two",
      connections: new Map([["two", "running" as const]]),
    });
    cleanup();
    expect(activity.read()?.connections.get("two")).toBe("running");
    owner = "project-b::chat";
    await hook.rerender();
    expect(hook.result.current.activity.read()).toBeNull();
    next();
    expect(activity.read()).toBeNull();
    unsubscribe();
    activity.publish({ active: "one", connections: new Map() })();
    expect(changes).toEqual(["one", "two", null]);
    expect(hook.result.current.activity.read()).toBeNull();
  } finally {
    await hook.unmount();
  }
});

test("the terminal picker closes on hide or change of owner and never replays", async () => {
  ensureMiniDom();
  let owner = "project-a::conversation";
  let visible = true;
  const hook = await renderHook(() => usePanelTerminalPicker(owner, visible));
  try {
    expect(hook.result.current.open).toBe(false);
    await act(async () => hook.result.current.onOpenChange(true, "studio"));
    expect(hook.result.current.open).toBe(true);
    expect(hook.result.current.initialFilter).toBe("studio");
    expect(hook.result.current.exact).toBe(false);
    visible = false;
    await hook.rerender();
    expect(hook.result.current.open).toBe(false);
    expect(hook.result.current.initialFilter).toBe("");
    visible = true;
    await hook.rerender();
    expect(hook.result.current.open).toBe(false);
    await act(async () => hook.result.current.onOpenChange(true));
    expect(hook.result.current.open).toBe(true);
    expect(hook.result.current.initialFilter).toBe("");
    await act(async () => hook.result.current.onOpenChange(true, { appId: "studio" }));
    expect(hook.result.current.initialFilter).toBe("studio");
    expect(hook.result.current.exact).toBe(true);
    owner = "project-b::conversation";
    await hook.rerender();
    expect(hook.result.current.open).toBe(false);
    expect(hook.result.current.initialFilter).toBe("");
    expect(hook.result.current.exact).toBe(false);
    owner = "project-a::conversation";
    await hook.rerender();
    expect(hook.result.current.open).toBe(false);
  } finally {
    await hook.unmount();
  }
});

test("task inbox command follows its shared user feature flag", () => {
  ensureMiniDom();
  const options = {
    setViewMode: () => {},
    openPanel: () => {},
    toggleSidebar: () => {},
    toggleInspector: () => {},
    openSearch: () => {},
  };
  expect(
    buildCommands({ ...options, taskInboxEnabled: false }).some(
      (command) => command.id === "go.taskInbox",
    ),
  ).toBe(false);
  let target: string | undefined;
  buildCommands({
    ...options,
    taskInboxEnabled: true,
    setViewMode: (mode) => {
      target = mode;
    },
  })
    .find((command) => command.id === "go.taskInbox")!
    .run();
  expect(target).toBe("task_inbox");
});

test("local panel names may coincide but commands still target distinct IDs", () => {
  ensureMiniDom();
  const opened: string[] = [];
  const panelApps = ["workshop", "review"].map((appId) => ({
    appId,
    title: "Studio",
    run: () => opened.push(appId),
  }));
  const commands = buildCommands({
    panelApps,
    localRuntime: true,
    setViewMode: () => {},
    openPanel: () => {},
    toggleSidebar: () => {},
    toggleInspector: () => {},
    openSearch: () => {},
  });
  const choice = commands.find((command) => command.id === "go.panel.review")!;
  expect(choice.label).toContain("Studio");
  expect(choice.detail).toBe("review");
  expect(opened).toEqual([]);
  choice.run();
  expect(opened).toEqual(["review"]);
});

test("cloud conversations never expose commands that mutate a hidden local transcript or panel", () => {
  ensureMiniDom();
  const commands = buildCommands({
    localRuntime: false,
    panelApps: [{ appId: "studio", title: "Studio", run: () => {} }],
    gitReviewAvailable: true,
    setViewMode: () => {},
    openPanel: () => {},
    toggleSidebar: () => {},
    toggleInspector: () => {},
    openSearch: () => {},
  });
  const ids = commands.map((command) => command.id);
  expect(ids).not.toContain("go.files");
  expect(ids).not.toContain("go.review");
  expect(ids).not.toContain("go.terminal");
  expect(ids).not.toContain("go.panel.studio");
  expect(ids).toContain("search.open");
  expect(ids).toContain("go.settings");
});
