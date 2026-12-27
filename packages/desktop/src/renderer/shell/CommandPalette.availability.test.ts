import { describe, expect, test } from "bun:test";
import { act } from "react";
import { ensureMiniDom, renderHook } from "../test-utils/renderHook";
import {
  panelTerminalChoices,
  showPanelTerminal,
  usePanelTerminalPicker,
} from "../panels/panelTerminalNavigation";

// App suites mock the canonical palette module; use the actual registry here.
const { buildCommands } = await import("./CommandPalette?workspace-availability");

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

test("the terminal picker closes on hide or change of owner and never replays", async () => {
  ensureMiniDom();
  let owner = "project-a::conversation";
  let visible = true;
  const hook = await renderHook(() => usePanelTerminalPicker(owner, visible));
  try {
    expect(hook.result.current.open).toBe(false);
    await act(async () => hook.result.current.onOpenChange(true));
    expect(hook.result.current.open).toBe(true);
    visible = false;
    await hook.rerender();
    expect(hook.result.current.open).toBe(false);
    visible = true;
    await hook.rerender();
    expect(hook.result.current.open).toBe(false);
    await act(async () => hook.result.current.onOpenChange(true));
    expect(hook.result.current.open).toBe(true);
    owner = "project-b::conversation";
    await hook.rerender();
    expect(hook.result.current.open).toBe(false);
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
