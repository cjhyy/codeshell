import { afterEach, describe, expect, spyOn, test } from "bun:test";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  formatRelative,
  NoRepoSection,
  ProjectGroup,
  sessionMainRootLabel,
  sessionHoverBranch,
  shouldPromptForPrimaryTrust,
  worktreeBranchOf,
} from "./Sidebar";
import { ensureMiniDom, flushMicrotasks } from "./test-utils/renderHook";
import type { TrackedProject } from "./projects";
import type { SessionIndex } from "./transcripts";

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function findElements(node: unknown, tagName: string): any[] {
  const current = node as { tagName?: string; childNodes?: unknown[] };
  return [
    ...(current.tagName === tagName ? [current] : []),
    ...(current.childNodes ?? []).flatMap((child) => findElements(child, tagName)),
  ];
}

function reactChildText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(reactChildText).join("");
  if (value && typeof value === "object" && "props" in value) {
    return reactChildText((value as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}

function buttonWithText(container: HTMLElement, text: string): any {
  return findElements(container, "BUTTON").find(
    (button) => reactChildText(reactPropsOf(button).children) === text,
  );
}

const project: TrackedProject = {
  id: "project-1",
  name: "Project",
  path: "/repo",
  roots: [{ id: "root-1", path: "/repo", name: "repo", addedAt: 1 }],
  primaryRootId: "root-1",
  addedAt: 1,
};

const sessionIndex: SessionIndex = {
  sessions: Array.from({ length: 8 }, (_, index) => ({
    id: `session-${index + 1}`,
    title: `Session ${index + 1}`,
    createdAt: index + 1,
    updatedAt: index + 1,
  })),
  activeSessionId: null,
};

let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
      await flushMicrotasks();
    });
  }
  root = null;
});

function ProjectGroupHarness({
  revealedSessionId,
  ...overrides
}: Partial<React.ComponentProps<typeof ProjectGroup>> = {}) {
  const [collapsed, setCollapsed] = useState(false);
  return React.createElement(ProjectGroup, {
    project,
    index: sessionIndex,
    collapsed,
    isActiveProject: false,
    activeSessionId: null,
    revealedSessionId,
    statusFor: () => undefined,
    onToggle: () => setCollapsed((current) => !current),
    onSelectProject: () => undefined,
    onSelectSession: () => undefined,
    onMenuClick: () => undefined,
    onNewChat: () => undefined,
    onProjectContextMenu: () => undefined,
    onSessionContextMenu: () => undefined,
    onPinSession: () => undefined,
    onArchiveSession: () => undefined,
    ...overrides,
  });
}

describe("Sidebar current session actions", () => {
  test("a visually unchanged cold row selects with the latest runtime readiness", async () => {
    ensureMiniDom();
    Object.assign(window, {
      codeshell: { getProjectGitStatus: async () => ({}) },
    });
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    const selected: string[] = [];
    const resetRuntime: string[] = [];
    const render = async (runtimeReady: boolean) => {
      await act(async () => {
        root?.render(
          React.createElement(ProjectGroupHarness, {
            onSelectSession: (id) => {
              if (!runtimeReady) resetRuntime.push(id);
              selected.push(id);
            },
          }),
        );
        await flushMicrotasks();
      });
    };
    await render(false);
    const coldRow = buttonWithText(container, "Session 8");
    const coldRowProps = reactPropsOf(coldRow);
    await render(true);
    const readyRow = buttonWithText(container, "Session 8");
    // Callback refreshes must not undo the expensive row's memoization.
    expect(readyRow === coldRow).toBe(true);
    expect(reactPropsOf(readyRow) === coldRowProps).toBe(true);
    await act(async () => {
      reactPropsOf(readyRow).onClick();
      await flushMicrotasks();
    });
    expect(selected).toEqual(["session-8"]);
    expect(resetRuntime).toEqual([]);
  });

  test("optional local actions disappear and return when runtime authority changes", async () => {
    ensureMiniDom();
    Object.assign(window, {
      codeshell: { getProjectGitStatus: async () => ({}) },
    });
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    const actions: string[] = [];
    const render = async (localRuntime: boolean, revision: string) => {
      await act(async () => {
        root?.render(
          React.createElement(ProjectGroupHarness, {
            localRuntime,
            onPinSession: (id) => actions.push(`pin:${revision}:${id}`),
            onArchiveSession: (id) => actions.push(`archive:${revision}:${id}`),
            onSessionContextMenu: (_event, session) =>
              actions.push(`menu:${revision}:${session.id}`),
          }),
        );
        await flushMicrotasks();
      });
    };
    const actionButton = (label: string) =>
      findElements(container, "BUTTON").find(
        (button) => reactPropsOf(button)["aria-label"] === label,
      );
    const row = () => findElements(container, "LI")[0];
    await render(true, "initial");
    expect(Boolean(actionButton("置顶 Session"))).toBe(true);
    expect(Boolean(actionButton("归档"))).toBe(true);
    await act(async () => {
      reactPropsOf(actionButton("归档")).onClick({ stopPropagation: () => undefined });
      await flushMicrotasks();
    });
    expect(Boolean(buttonWithText(container, "确认"))).toBe(true);
    await render(false, "remote");
    expect(Boolean(actionButton("置顶 Session"))).toBe(false);
    expect(Boolean(actionButton("归档"))).toBe(false);
    expect(Boolean(buttonWithText(container, "确认"))).toBe(false);
    let prevented = false;
    await act(async () => {
      reactPropsOf(row()).onContextMenu({ preventDefault: () => (prevented = true) });
      await flushMicrotasks();
    });
    expect(prevented).toBe(true);
    expect(actions).toEqual([]);
    await render(true, "restored");
    expect(Boolean(buttonWithText(container, "确认"))).toBe(false);
    await render(true, "current");
    await act(async () => {
      reactPropsOf(actionButton("置顶 Session")).onClick({ stopPropagation: () => undefined });
      reactPropsOf(actionButton("归档")).onClick({ stopPropagation: () => undefined });
      reactPropsOf(row()).onContextMenu({ preventDefault: () => undefined });
      await flushMicrotasks();
    });
    await act(async () => {
      reactPropsOf(buttonWithText(container, "确认")).onClick({ stopPropagation: () => undefined });
      await flushMicrotasks();
    });
    expect(actions).toEqual([
      "pin:current:session-8",
      "menu:current:session-8",
      "archive:current:session-8",
    ]);
  });
});

describe("Sidebar relative time", () => {
  const now = Date.UTC(2026, 6, 16, 12, 0, 0);

  test("uses the selected UI language", () => {
    expect(formatRelative(now - 3 * 60_000, "zh", now)).toContain("3分钟");
    expect(formatRelative(now - 3 * 60_000, "en", now)).toContain("3m");
    expect(formatRelative(now - 3 * 60_000, "en", now)).not.toContain("分");
  });

  test("clamps future timestamps to the present", () => {
    expect(formatRelative(now + 60_000, "en", now)).toBe("now");
  });
});

describe("Sidebar worktree marker", () => {
  test("shows the worktree branch in the session hover title", () => {
    const branch = worktreeBranchOf({
      root: "/repo/.worktrees/feature",
      kind: "worktree",
      worktree: {
        path: "/repo/.worktrees/feature",
        branch: "worktree/feature-session",
        baseRef: "main",
        createdBy: "codeshell",
      },
    });

    expect(branch).toBe("worktree/feature-session");
    expect(sessionHoverBranch(branch, "main")).toBe("worktree/feature-session");
  });

  test("falls back to the project branch for ordinary Sessions", () => {
    expect(worktreeBranchOf({ root: "/repo", kind: "main" })).toBeUndefined();
    expect(sessionHoverBranch(undefined, "main")).toBe("main");
  });

  test("uses the Session main-root label instead of the project's new primary", () => {
    const switched: TrackedProject = {
      id: "project-1",
      name: "Project",
      path: "/notes",
      roots: [
        { id: "old-main", path: "/repo", name: "repo", addedAt: 1 },
        { id: "new-primary", path: "/notes", name: "notes", addedAt: 2 },
      ],
      primaryRootId: "new-primary",
      addedAt: 1,
    };

    expect(
      sessionMainRootLabel(switched, {
        mainRootId: "old-main",
        mainRootName: "repo",
      }),
    ).toBe("repo");
  });
});

describe("Sidebar project root trust", () => {
  test("requires TrustGate again for unknown and explicitly untrusted secondary roots", () => {
    expect(shouldPromptForPrimaryTrust("trusted")).toBe(false);
    expect(shouldPromptForPrimaryTrust("unknown")).toBe(true);
    expect(shouldPromptForPrimaryTrust("untrusted")).toBe(true);
  });
});

describe("Sidebar project session visibility", () => {
  test("the project-less group stays when empty and starts a project-less chat", async () => {
    ensureMiniDom();
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    let started = 0;
    await act(async () => {
      root?.render(
        React.createElement(NoRepoSection, {
          sessions: [],
          onNewChat: () => started++,
          activeSessionId: null,
          statusFor: () => undefined,
          onSelectSession: () => undefined,
          onSessionContextMenu: () => undefined,
          onPinSession: () => undefined,
          onArchiveSession: () => undefined,
        }),
      );
      await flushMicrotasks();
    });
    const text = (tag: string) =>
      findElements(container, tag).map((node) => reactChildText(reactPropsOf(node).children));
    expect([...text("SPAN"), ...text("P")]).toEqual(["对话", "还没有对话"]);
    await act(async () => reactPropsOf(findElements(container, "BUTTON")[0]).onClick());
    expect(started).toBe(1);
  });

  test("renders an announced Session beyond the compact list while its chat is inactive", async () => {
    ensureMiniDom();
    Object.assign(window, {
      codeshell: { getProjectGitStatus: async () => ({ branch: "main" }) },
    });
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(ProjectGroupHarness, { revealedSessionId: "session-1" }));
      await flushMicrotasks();
    });
    expect(buttonWithText(container, "Session 1")).toBeDefined();
    expect(buttonWithText(container, "Session 8")).toBeDefined();
    expect(buttonWithText(container, "Session 4")).toBeUndefined();
    expect(buttonWithText(container, "展开显示3")).toBeDefined();
  });

  test("returns to the compact session list after the project is closed and reopened", async () => {
    ensureMiniDom();
    Object.assign(window, {
      codeshell: {
        getProjectGitStatus: async () => ({ branch: "main" }),
      },
    });

    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(React.createElement(ProjectGroupHarness));
      await flushMicrotasks();
    });

    expect(buttonWithText(container, "Session 4")).toBeDefined();
    expect(buttonWithText(container, "Session 3")).toBeUndefined();
    expect(buttonWithText(container, "展开显示3")).toBeDefined();

    await act(async () => {
      reactPropsOf(buttonWithText(container, "展开显示3")).onClick();
      await flushMicrotasks();
    });
    expect(buttonWithText(container, "Session 1")).toBeDefined();
    expect(buttonWithText(container, "展开显示3")).toBeUndefined();

    await act(async () => {
      reactPropsOf(buttonWithText(container, "Project")).onClick();
      await flushMicrotasks();
    });
    expect(buttonWithText(container, "Session 8")).toBeUndefined();

    await act(async () => {
      reactPropsOf(buttonWithText(container, "Project")).onClick();
      await flushMicrotasks();
    });
    expect(buttonWithText(container, "Session 4")).toBeDefined();
    expect(buttonWithText(container, "Session 3")).toBeUndefined();
    expect(buttonWithText(container, "展开显示3")).toBeDefined();
  });

  test("project branch hovers share pending and recent reads, and a branch change supersedes both", async () => {
    ensureMiniDom();
    const clock = spyOn(performance, "now");
    let now = 10_000;
    clock.mockImplementation(() => now);
    const requests: Array<ReturnType<typeof Promise.withResolvers<{ branch: string }>>> = [];
    Object.assign(window, {
      codeshell: {
        getProjectGitStatus: () => {
          const request = Promise.withResolvers<{ branch: string }>();
          requests.push(request);
          return request.promise;
        },
      },
    });
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    try {
      await act(async () => {
        root?.render(React.createElement(ProjectGroupHarness));
      });
      expect(requests).toHaveLength(0);
      const rows = findElements(container, "LI");
      const focus = (i: number) => reactPropsOf(rows[i]).onFocus();
      focus(0);
      focus(1);
      expect(requests).toHaveLength(1);
      await act(async () => {
        requests[0].resolve({ branch: "main" });
      });
      focus(1);
      expect(requests).toHaveLength(1);
      const branchChanged = (cwd: string) =>
        window.dispatchEvent(
          new CustomEvent("codeshell:git-branches-changed", { detail: { cwd } }),
        );
      branchChanged("/other");
      expect(requests).toHaveLength(1);
      branchChanged("/repo");
      expect(requests).toHaveLength(2);
      branchChanged("/repo");
      expect(requests).toHaveLength(3);
      await act(async () => {
        requests[1].resolve({ branch: "obsolete" });
      });
      focus(0);
      expect(requests).toHaveLength(3);
      await act(async () => {
        requests[2].resolve({ branch: "next" });
      });
      now += 2_001;
      focus(0);
      expect(requests).toHaveLength(4);
      await act(async () => {
        requests[3].reject(new Error("temporary failure"));
      });
      focus(1);
      expect(requests).toHaveLength(5);
      await act(async () => {
        requests[4].resolve({ branch: "next" });
      });
    } finally {
      clock.mockRestore();
    }
  });

  test("workspace changes refresh only their visible session, including back-to-back events", async () => {
    ensureMiniDom();
    const authority: string[] = [];
    const git: string[] = [];
    const listeners = new Set<(sessionId: string) => void>();
    Object.assign(window, {
      codeshell: {
        getSessionWorkspaceAuthority: async (sessionId: string) => {
          authority.push(sessionId);
          return { workspace: { root: "/repo", kind: "main" }, rootStatus: "ok" };
        },
        getSessionGitStatus: async (id: string) => {
          git.push(id);
          return { branch: "main" };
        },
      },
    });
    const index = {
      ...sessionIndex,
      sessions: sessionIndex.sessions.map((s) => ({ ...s, engineSessionId: s.id })),
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        React.createElement(ProjectGroupHarness, { index, workspaceListeners: listeners }),
      );
    });
    expect(authority).toHaveLength(5);
    expect(git).toHaveLength(5);
    authority.length = git.length = 0;
    await act(async () => {
      for (const id of ["hidden", "session-4", "session-4", "session-4", "session-8"]) {
        for (const refresh of listeners) refresh(id);
      }
    });
    expect(authority).toEqual(["session-4", "session-8", "session-4"]);
    expect(git.sort()).toEqual(["session-4", "session-8"]);
    // A row with its own branch never requests the project fallback on focus.
    expect(reactPropsOf(findElements(container, "LI")[0]).onFocus).toBeUndefined();
    await act(async () => root?.unmount());
    root = null;
    expect(listeners.size).toBe(0);
  });

  test("probes an old Session's Git branch through the Session-scoped API", async () => {
    ensureMiniDom();
    const calls: string[] = [];
    Object.assign(window, {
      codeshell: {
        getSessionWorkspaceAuthority: async (sessionId: string) => {
          calls.push(`authority:${sessionId}`);
          return {
            workspace: { root: "/repo", kind: "main" },
            projectId: "project-1",
            mainRootId: "root-1",
            mainRoot: "/repo",
            mainRootName: "repo",
            rootStatus: "ok",
          };
        },
        getSessionGitStatus: async (sessionId: string) => {
          calls.push(`git:${sessionId}`);
          return { branch: "old-main", entries: [], clean: true };
        },
        getProjectGitStatus: async () => {
          calls.push("generic-git");
          return { branch: "new-primary", entries: [], clean: true };
        },
      },
    });
    const boundIndex: SessionIndex = {
      sessions: [
        {
          id: "ui-session",
          engineSessionId: "engine-old",
          title: "Old Session",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      activeSessionId: null,
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);

    await act(async () => {
      root?.render(
        React.createElement(ProjectGroup, {
          project,
          index: boundIndex,
          collapsed: false,
          isActiveProject: false,
          activeSessionId: null,
          statusFor: () => undefined,
          onToggle: () => undefined,
          onSelectProject: () => undefined,
          onSelectSession: () => undefined,
          onMenuClick: () => undefined,
          onNewChat: () => undefined,
          onProjectContextMenu: () => undefined,
          onSessionContextMenu: () => undefined,
          onPinSession: () => undefined,
          onArchiveSession: () => undefined,
        }),
      );
      await flushMicrotasks();
    });

    expect(calls).toContain("authority:engine-old");
    expect(calls).toContain("git:engine-old");
  });

  test("shows a root_removed badge and repairs through sessionId plus Main-resolved targetRootId", async () => {
    ensureMiniDom();
    const calls: unknown[][] = [];
    const multiRootProject: TrackedProject = {
      ...project,
      path: "/current-primary",
      roots: [
        { id: "root-primary", path: "/current-primary", name: "current-primary", addedAt: 1 },
        { id: "root-other", path: "/other", name: "other", addedAt: 2 },
      ],
      primaryRootId: "root-primary",
    };
    Object.assign(window, {
      codeshell: {
        getProjectGitStatus: async () => ({ branch: "main", entries: [], clean: true }),
        getSessionWorkspaceAuthority: async (sessionId: string) =>
          sessionId === "engine-missing-dir"
            ? {
                workspace: { root: "/other", kind: "main" },
                projectId: project.id,
                mainRootId: "root-other",
                mainRoot: "/other",
                mainRootName: "other",
                rootStatus: "dir_missing",
                rootStatusReason: "directory_missing",
                rootStatusMessage: "Session main root directory is missing",
              }
            : {
                workspace: { root: "/removed", kind: "main" },
                projectId: project.id,
                mainRootId: "root-removed",
                mainRoot: "/removed",
                mainRootName: "removed",
                rootStatus: "root_removed",
                rootStatusReason: "root_not_mounted",
                rootStatusMessage: "Session main root is no longer mounted",
              },
        getSessionGitStatus: async () => {
          throw new Error("missing roots must not reach Git");
        },
        projectRegistry: {
          migrateSessionMainRoot: async (sessionId: string, targetRootId: string) => {
            calls.push([sessionId, targetRootId]);
          },
        },
      },
    });
    const index: SessionIndex = {
      sessions: [
        {
          id: "ui-session-dir",
          engineSessionId: "engine-missing-dir",
          title: "Missing Directory Session",
          createdAt: 2,
          updatedAt: 2,
        },
        {
          id: "ui-session",
          engineSessionId: "engine-missing",
          title: "Missing Session",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      activeSessionId: null,
    };
    const container = document.createElement("div") as unknown as HTMLElement;
    root = createRoot(container);

    await act(async () => {
      root?.render(
        React.createElement(ProjectGroup, {
          project: multiRootProject,
          index,
          collapsed: false,
          isActiveProject: false,
          activeSessionId: null,
          statusFor: () => undefined,
          onToggle: () => undefined,
          onSelectProject: () => undefined,
          onSelectSession: () => undefined,
          onMenuClick: () => undefined,
          onNewChat: () => undefined,
          onProjectContextMenu: () => undefined,
          onSessionContextMenu: () => undefined,
          onPinSession: () => undefined,
          onArchiveSession: () => undefined,
        }),
      );
      await flushMicrotasks();
    });

    expect(
      findElements(container, "SPAN").some(
        (span) => reactPropsOf(span)["data-session-root-status"] === "root_removed",
      ),
    ).toBe(true);
    expect(
      findElements(container, "SPAN").some(
        (span) => reactPropsOf(span)["data-session-root-status"] === "dir_missing",
      ),
    ).toBe(true);
    const repair = buttonWithText(container, "修复");
    expect(repair).toBeDefined();
    await act(async () => {
      reactPropsOf(repair).onClick({ stopPropagation: () => undefined });
      await flushMicrotasks();
    });
    expect(calls).toEqual([["engine-missing-dir", "root-primary"]]);
  });
});

test("cloud rows never probe local roots or reuse a colliding local repair action", async () => {
  ensureMiniDom();
  const calls: string[] = [];
  Object.assign(window, {
    codeshell: {
      getProjectGitStatus: async () => {
        calls.push("project-git");
        return {};
      },
      getSessionWorkspaceAuthority: async () => {
        calls.push("local-authority");
        return {
          workspace: { root: "/removed", kind: "main" },
          mainRootId: "removed",
          rootStatus: "root_removed",
          rootStatusMessage: "Local root removed",
        };
      },
      getSessionGitStatus: async () => {
        calls.push("session-git");
        return {};
      },
    },
  });
  const container = document.createElement("div");
  root = createRoot(container);
  const common = {
    project,
    index: {
      sessions: [
        { id: "ui", engineSessionId: "collision", title: "History", createdAt: 1, updatedAt: 1 },
      ],
      activeSessionId: null,
    },
    collapsed: false,
    isActiveProject: true,
    activeSessionId: null,
    statusFor: () => undefined,
    onToggle: () => {},
    onSelectProject: () => {},
    onSelectSession: () => {},
    onMenuClick: () => {},
    onNewChat: () => {},
    onProjectContextMenu: () => {},
    onSessionContextMenu: () => {},
    onPinSession: () => {},
    onArchiveSession: () => {},
  };
  await act(async () => {
    root?.render(React.createElement(ProjectGroup, common));
    await flushMicrotasks();
  });
  expect(calls).toContain("local-authority");
  calls.length = 0;
  await act(async () => {
    root?.render(
      React.createElement(ProjectGroup, {
        ...common,
        localRuntime: false,
        index: {
          ...common.index,
          sessions: [{ ...common.index.sessions[0]!, id: "cloud:binding:collision" }],
        },
      }),
    );
    await flushMicrotasks();
  });
  expect(calls).toEqual([]);
  expect(buttonWithText(container, "修复")).toBeUndefined();
  expect(
    findElements(container, "SPAN").some((span) => reactPropsOf(span)["data-session-root-status"]),
  ).toBe(false);
});
