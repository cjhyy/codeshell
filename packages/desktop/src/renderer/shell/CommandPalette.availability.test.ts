import { describe, expect, test } from "bun:test";
import { ensureMiniDom } from "../test-utils/renderHook";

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
