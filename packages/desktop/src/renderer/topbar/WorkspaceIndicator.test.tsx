import { afterEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "../components/ui/tooltip";
import { translate, type TFunction } from "../i18n";
import { ensureMiniDom, flushMicrotasks } from "../test-utils/renderHook";
import { useSessionUiAuthority } from "../sessionUiAuthority";
import { ToastProvider } from "../ui/ToastProvider";
import type {
  SessionWorkspace,
  SessionWorkspaceAuthority,
  SessionWorkspaceList,
  SessionWorkspaceWorktreeInfo,
  StreamEventEnvelope,
} from "../../preload/types";

const PopoverTestContext = React.createContext<{
  open: boolean;
  onOpenChange?: (open: boolean) => void;
}>({ open: false });

mock.module("../components/ui/popover", () => ({
  Popover({
    open = false,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children: React.ReactNode;
  }) {
    return (
      <PopoverTestContext.Provider value={{ open, onOpenChange }}>
        {children}
      </PopoverTestContext.Provider>
    );
  },
  PopoverTrigger({
    asChild,
    children,
  }: {
    asChild?: boolean;
    children: React.ReactElement<Record<string, unknown>>;
  }) {
    const { open, onOpenChange } = React.useContext(PopoverTestContext);
    const onClick = (event: unknown) => {
      if (React.isValidElement(children) && typeof children.props.onClick === "function") {
        children.props.onClick(event);
      }
      onOpenChange?.(!open);
    };
    if (asChild && React.isValidElement(children)) {
      return React.cloneElement(children, { "aria-expanded": open, onClick });
    }
    return (
      <button type="button" aria-expanded={open} onClick={onClick}>
        {children}
      </button>
    );
  },
  PopoverContent: React.forwardRef<
    HTMLDivElement,
    React.HTMLAttributes<HTMLDivElement> & { sideOffset?: number }
  >(({ children, sideOffset: _sideOffset, ...props }, ref) => {
    const { open } = React.useContext(PopoverTestContext);
    if (!open) return null;
    return (
      <div ref={ref} {...props}>
        {children}
      </div>
    );
  }),
}));

const {
  WorkspaceIndicator,
  WorkspaceRow,
  cleanupDescription,
  formatWorkspaceDiffSummary,
  normalizeCurrentBranch,
  workspaceCleanupActionState,
  workspaceCleanupDisabledReason,
  workspaceIndicatorText,
  workspaceIsExternal,
  workspaceRowDisabledReason,
} = await import("./WorkspaceIndicator");
// `bun test` shares one module registry across files, and AppCompactSession's
// suite stubs "../TopBar" with an empty div. Re-register the real module so
// these tests render the actual TopBar no matter which suite loaded first.
const realTopBar = await import("../TopBar?real");
mock.module("../TopBar", () => realTopBar);
const { TopBar } = realTopBar;

const t: TFunction = (key, params) => translate("en", key, params);

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sessionAuthority(
  sessionId: string,
  workspace: SessionWorkspace,
  options: { mainRoot?: string; mainRootId?: string } = {},
): SessionWorkspaceAuthority {
  const mainRoot = options.mainRoot ?? `/roots/${sessionId}`;
  return {
    workspace,
    projectId: "project-1",
    mainRootId: options.mainRootId ?? `root-${sessionId}`,
    mainRoot,
    mainRootName: sessionId,
    rootStatus: "ok",
  };
}

function textOf(node: unknown): string {
  const current = node as {
    nodeType?: number;
    data?: string;
    childNodes?: unknown[];
    textContent?: string;
  };
  if (current.nodeType === 3) return current.data ?? current.textContent ?? "";
  const children = Array.from(current.childNodes ?? []);
  if (children.length === 0) return current.textContent ?? "";
  return children.map((child) => textOf(child)).join("");
}

function findElement(
  node: unknown,
  predicate: (node: { tagName?: string; childNodes?: unknown[] }) => boolean,
): { tagName?: string; childNodes?: unknown[] } | null {
  const current = node as { tagName?: string; childNodes?: unknown[] };
  if (predicate(current)) return current;
  for (const child of current.childNodes ?? []) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
}

function clickHostNode(node: unknown): void {
  const props = reactPropsOf(node);
  props.onClick?.({
    type: "click",
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    target: node,
    currentTarget: node,
  });
}

async function enableChangeStats(container: unknown): Promise<void> {
  const toggle = findElement(
    container,
    (node) => node.tagName === "BUTTON" && /^(改动统计|Change stats)$/.test(textOf(node)),
  );
  expect(toggle).not.toBeNull();
  await act(async () => {
    clickHostNode(toggle);
    await flushMicrotasks();
  });
}

let root: Root | null = null;

afterEach(async () => {
  if (!root) return;
  await act(async () => {
    root?.unmount();
    await flushMicrotasks();
  });
  root = null;
});

describe("WorkspaceIndicator helpers", () => {
  test("formats the status-bar workspace label", () => {
    const main: SessionWorkspace = { root: "/repo", kind: "main" };
    const worktree: SessionWorkspace = {
      root: "/repo/.worktrees/feature",
      kind: "worktree",
      worktree: {
        path: "/repo/.worktrees/feature",
        branch: "worktree/feature-session",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };

    expect(workspaceIndicatorText(main, "codeshell")).toBe("main (codeshell)");
    expect(workspaceIndicatorText(main, "codeshell", { mainBranch: "release/2026" })).toBe(
      "⑃ release/2026 (codeshell)",
    );
    expect(workspaceIndicatorText(main, "codeshell", { includeProjectName: false })).toBe("main");
    expect(
      workspaceIndicatorText(main, "codeshell", {
        includeProjectName: false,
        mainBranch: "release/2026",
      }),
    ).toBe("⑃ release/2026");
    expect(workspaceIndicatorText(worktree, "codeshell")).toBe(
      "⑃ worktree/feature-session (codeshell)",
    );
  });

  test("normalizes detached or missing current branches", () => {
    expect(normalizeCurrentBranch("release/2026")).toBe("release/2026");
    expect(normalizeCurrentBranch("HEAD")).toBeNull();
    expect(normalizeCurrentBranch(null)).toBeNull();
  });

  test("formats the diff summary", () => {
    expect(formatWorkspaceDiffSummary(undefined, t)).toBe("checking…");
    expect(
      formatWorkspaceDiffSummary(
        { baseRef: "main", changedFiles: 4, aheadCommits: 2, hasUncommittedChanges: true },
        t,
      ),
    ).toBe("±4 files · ahead 2");
  });

  test("marks only non-selectable rows as disabled for switching", () => {
    const current: SessionWorkspace = { root: "/repo", kind: "main" };
    const mainRow: SessionWorkspaceWorktreeInfo = {
      path: "/repo",
      branch: "main",
      head: "abc123",
      isMain: true,
    };
    const otherRow: SessionWorkspaceWorktreeInfo = {
      path: "/repo/.worktrees/feature",
      branch: "worktree/feature-session",
      head: "def456",
      occupiedByOtherSession: true,
    };

    expect(workspaceRowDisabledReason(mainRow, current, t)).toBe("Current workspace");
    expect(workspaceRowDisabledReason(otherRow, current, t)).toBeNull();
    expect(workspaceRowDisabledReason(otherRow, current, t, true)).toMatch(/running|in progress/i);
  });

  test("marks occupied rows as cleanup-disabled with an explanatory reason", () => {
    const occupiedRow: SessionWorkspaceWorktreeInfo = {
      path: "/repo/.worktrees/feature",
      branch: "worktree/feature-session",
      head: "def456",
      occupiedByOtherSession: true,
      occupiedBySessionIds: ["other-session"],
    };

    expect(workspaceCleanupDisabledReason(occupiedRow)).toMatch(/another session/i);
  });

  test("marks explicit non-managed and detached rows as external", () => {
    expect(
      workspaceIsExternal({
        path: "/repo/.worktrees/external",
        branch: "external/feature",
        head: "abc123",
        isManaged: false,
      }),
    ).toBe(true);
    expect(
      workspaceCleanupDisabledReason({
        path: "/repo/.worktrees/external",
        branch: "external/feature",
        head: "abc123",
        isManaged: false,
      }),
    ).toMatch(/not managed/i);
    expect(
      workspaceIsExternal({
        path: "/repo/.worktrees/detached",
        branch: "",
        head: "abc123",
        isManaged: true,
      }),
    ).toBe(true);
  });
});

describe("WorkspaceRow", () => {
  test("marks the active row and rows owned by this session", () => {
    const activeMain: SessionWorkspaceWorktreeInfo = {
      path: "/repo",
      branch: "release/2026",
      head: "abc123",
      isMain: true,
    };
    const ownedWorktree: SessionWorkspaceWorktreeInfo = {
      path: "/repo/.worktrees/feature",
      branch: "worktree/feature-session",
      head: "def456",
      isManaged: true,
      occupiedBySessionIds: ["session"],
    };

    const activeHtml = renderToStaticMarkup(
      <TooltipProvider>
        <WorkspaceRow
          row={activeMain}
          current={{ root: "/repo", kind: "main" }}
          busy={null}
          sessionId="session"
          mainBranch="release/2026"
          onSwitch={() => {}}
          onCleanup={() => {}}
        />
      </TooltipProvider>,
    );
    const ownedHtml = renderToStaticMarkup(
      <TooltipProvider>
        <WorkspaceRow
          row={ownedWorktree}
          current={{ root: "/repo", kind: "main" }}
          busy={null}
          sessionId="session"
          onSwitch={() => {}}
          onCleanup={() => {}}
        />
      </TooltipProvider>,
    );

    expect(activeHtml).toContain('aria-current="true"');
    expect(activeHtml).toMatch(/release\/2026/);
    expect(activeHtml).toMatch(/当前|Current/);
    expect(ownedHtml).toMatch(/本会话|This session/);
  });

  test("renders occupied cleanup actions disabled with an explanatory tooltip", () => {
    const row: SessionWorkspaceWorktreeInfo = {
      path: "/repo/.worktrees/feature",
      branch: "worktree/feature-session",
      head: "def456",
      occupiedByOtherSession: true,
      occupiedBySessionIds: ["other-session"],
      diff: {
        changedFiles: 0,
        aheadCommits: 0,
        hasUncommittedChanges: false,
      },
    };

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <WorkspaceRow
          row={row}
          current={{ root: "/repo", kind: "main" }}
          busy={null}
          onSwitch={() => {}}
          onCleanup={() => {}}
          cleanupMenuOpen
        />
      </TooltipProvider>,
    );

    const cleanupState = workspaceCleanupActionState(row);

    expect(html).toMatch(/占用中|Occupied/);
    expect(html).toMatch(/another session|另一个会话/i);
    expect(cleanupState).toEqual({
      reason: "This worktree is owned by another session. Cleanup is disabled.",
      detachDisabled: true,
      discardDisabled: true,
    });
  });

  test("renders external badge and disables cleanup actions", () => {
    const row: SessionWorkspaceWorktreeInfo = {
      path: "/repo/.worktrees/external",
      branch: "external/feature",
      head: "def456",
      isManaged: false,
    };

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <WorkspaceRow
          row={row}
          current={{ root: "/repo", kind: "main" }}
          busy={null}
          onSwitch={() => {}}
          onCleanup={() => {}}
          cleanupMenuOpen
        />
      </TooltipProvider>,
    );

    const cleanupState = workspaceCleanupActionState(row);

    expect(html).toMatch(/外部|External/);
    expect(html).toMatch(/Not managed by CodeShell|非 CodeShell 管理/);
    expect(cleanupState.detachDisabled).toBe(true);
    expect(cleanupState.discardDisabled).toBe(true);
  });
});

test("discard confirmation says what is known about unsaved work", () => {
  const describeDiscard = (diff?: SessionWorkspaceWorktreeInfo["diff"]) =>
    cleanupDescription(
      { row: { path: "/wt", branch: "b", head: "1", diff }, action: "discard" },
      t,
    );
  const clean = { changedFiles: 0, aheadCommits: 0, hasUncommittedChanges: false };
  const texts = [
    describeDiscard(),
    describeDiscard(clean),
    describeDiscard({ ...clean, aheadCommits: 2 }),
    describeDiscard({ ...clean, hasUncommittedChanges: true }),
  ];
  expect(new Set(texts).size).toBe(4);
  expect(texts[0]).toContain("not been checked");
  expect(texts[2]).toContain("2 new commit");
});

describe("WorkspaceIndicator", () => {
  test("shows the active digital-human label", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => ({
        current: mainWorkspace,
        mainRoot: "/repo",
        worktrees: [],
      }),
      listProfiles: async () => [
        {
          name: "seedance",
          label: "Seedance 制片人",
          description: undefined,
          active: true,
          portableMemory: true,
        },
      ],
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });

    expect(textOf(container)).toContain("Seedance 制片人");
    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    const badge = findElement(container, (node) =>
      Boolean(
        (node as { attributes?: Map<string, string> }).attributes?.has("data-active-profile"),
      ),
    );
    expect(badge).not.toBeNull();
    expect(
      findElement(trigger, (node) =>
        Boolean(
          (node as { attributes?: Map<string, string> }).attributes?.has("data-active-profile"),
        ),
      ),
    ).toBeNull();
  });

  test("shows the active digital-human label in a non-git workspace", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/notes", kind: "main" };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: false, current: null, branches: [] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => ({
        current: mainWorkspace,
        mainRoot: "/notes",
        worktrees: [],
      }),
      listProfiles: async () => [
        {
          name: "writer",
          label: "Writer",
          description: undefined,
          active: true,
          portableMemory: false,
        },
      ],
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/notes" projectName="notes" />,
      );
      await flushMicrotasks();
    });

    expect(textOf(container)).toContain("Writer");
    expect(
      findElement(container, (node) =>
        Boolean(
          (node as { attributes?: Map<string, string> }).attributes?.has("data-active-profile"),
        ),
      ),
    ).not.toBeNull();
    expect(findElement(container, (node) => node.tagName === "BUTTON")).toBeNull();
  });

  test("renders no digital-human label when none is active", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => ({
        current: mainWorkspace,
        mainRoot: "/repo",
        worktrees: [],
      }),
      listProfiles: async () => [],
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });

    expect(textOf(container)).not.toContain("Seedance 制片人");
  });

  test("shows a derived missing-root badge without falling back to the current project path", async () => {
    ensureMiniDom();
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: async () => ({
        workspace: { root: "/removed", kind: "main" },
        projectId: "project-1",
        mainRootId: "root-removed",
        mainRoot: "/removed",
        mainRootName: "removed",
        rootStatus: "root_removed",
        rootStatusReason: "root_not_mounted",
        rootStatusMessage: "Session root status root_removed",
      }),
      getSessionGitBranches: async () => {
        throw new Error("root_removed");
      },
      listSessionProfiles: async () => {
        throw new Error("root_removed");
      },
      getSessionWorkspace: async () => {
        throw new Error("must not fall back to current project path");
      },
      listProfiles: async () => {
        throw new Error("must not use project primary");
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator
          sessionId="missing-session"
          projectPath="/current-primary"
          projectName="current-primary"
        />,
      );
      await flushMicrotasks();
    });

    expect(textOf(container)).toMatch(/主目录已移除|Root removed/);
    expect(
      findElement(container, (node) =>
        Boolean(
          (node as { attributes?: Map<string, string> }).attributes?.has(
            "data-session-root-status",
          ),
        ),
      ),
    ).not.toBeNull();
  });

  test("recovers a not-yet-materialized conversation on session start without a false removal badge", async () => {
    ensureMiniDom();
    let onStream: ((event: StreamEventEnvelope) => void) | undefined;
    let authorityCalls = 0;
    const initial = deferred<SessionWorkspaceAuthority>();
    const ready = deferred<SessionWorkspaceAuthority>();
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: () => {
        authorityCalls += 1;
        return authorityCalls === 1 ? initial.promise : ready.promise;
      },
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
      listProfiles: async () => [],
      onStreamEvent: (callback: (event: StreamEventEnvelope) => void) => {
        onStream = callback;
        return () => {
          onStream = undefined;
        };
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator
          sessionId="new-conversation"
          projectPath="/current-primary"
          projectName="current-primary"
          sessionBusy
        />,
      );
      await flushMicrotasks();
    });

    const expectNoRemovalBadge = () => {
      expect(textOf(container)).not.toMatch(/主目录已移除|Root removed/);
      expect(
        findElement(container, (node) =>
          Boolean(
            (node as { attributes?: Map<string, string> }).attributes?.has(
              "data-session-root-status",
            ),
          ),
        ),
      ).toBeNull();
    };
    expectNoRemovalBadge();
    await act(async () => {
      initial.reject(new Error("unknown session"));
      await flushMicrotasks();
    });
    expectNoRemovalBadge();
    await act(async () => {
      onStream?.({
        sessionId: "other-conversation",
        event: { type: "session_started", sessionId: "other-conversation", promptTokens: 0 },
      });
      onStream?.({
        sessionId: "new-conversation",
        event: { type: "text_delta", text: "hello" },
      });
      await flushMicrotasks();
    });
    expect(authorityCalls).toBe(1);
    await act(async () => {
      onStream?.({
        sessionId: "new-conversation",
        event: { type: "session_started", sessionId: "new-conversation", promptTokens: 0 },
      });
      await flushMicrotasks();
    });
    expect(authorityCalls).toBe(2);
    expectNoRemovalBadge();
    await act(async () => {
      ready.resolve(
        sessionAuthority("new-conversation", { root: "/current-primary", kind: "main" }),
      );
      await flushMicrotasks();
    });
    expectNoRemovalBadge();
    expect(textOf(container)).toContain("main");

    await act(async () => {
      root?.unmount();
      root = null;
    });
    expect(onStream).toBeUndefined();
  });

  test("keeps old Session Git, profile, and label bound when the project primary becomes non-Git", async () => {
    ensureMiniDom();
    const calls: string[] = [];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: async (sessionId: string) => {
        calls.push(`authority:${sessionId}`);
        return {
          workspace: { root: "/repo", kind: "main" },
          projectId: "project-1",
          mainRootId: "old-main",
          mainRoot: "/repo",
          mainRootName: "repo",
          rootStatus: "ok",
        };
      },
      getSessionGitBranches: async (sessionId: string) => {
        calls.push(`git:${sessionId}`);
        return { isRepo: true, current: "old-branch", branches: ["old-branch"] };
      },
      listSessionProfiles: async (sessionId: string) => {
        calls.push(`profiles:${sessionId}`);
        return [{ name: "old-profile", label: "Old Profile", active: true }];
      },
      listProfiles: async (cwd: string) => {
        calls.push(`generic-profiles:${cwd}`);
        return [];
      },
      listSessionWorktrees: async () => ({
        current: { root: "/repo", kind: "main" },
        mainRoot: "/repo",
        worktrees: [],
      }),
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="old-session" projectPath="/notes" projectName="notes" />,
      );
      await flushMicrotasks();
    });

    expect(calls).toContain("authority:old-session");
    expect(calls).toContain("git:old-session");
    expect(calls).toContain("profiles:old-session");
    expect(calls.some((call) => call.startsWith("generic-git:"))).toBe(false);
    expect(calls.some((call) => call.startsWith("generic-profiles:"))).toBe(false);
    expect(textOf(container)).toContain("old-branch (repo)");
    expect(textOf(container)).toContain("Old Profile");
  });

  test("uses the real main branch and refreshes after a branch-change event", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    let currentBranch = "release/2026";
    let branchCalls = 0;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => {
        branchCalls += 1;
        return { isRepo: true, current: currentBranch, branches: [currentBranch] };
      },
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => ({
        current: mainWorkspace,
        mainRoot: "/repo",
        worktrees: [],
      }),
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });

    expect(textOf(container)).toContain("⑃ release/2026 (repo)");
    expect(branchCalls).toBe(1);

    currentBranch = "hotfix/branch-label";
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("codeshell:git-branches-changed", { detail: { cwd: "/repo" } }),
      );
      await flushMicrotasks();
    });

    expect(textOf(container)).toContain("⑃ hotfix/branch-label (repo)");
    expect(branchCalls).toBe(2);
  });

  test("can render an icon-only title-bar trigger with the branch on hover", async () => {
    ensureMiniDom();
    const worktree: SessionWorkspace = {
      root: "/repo/.worktrees/feature",
      kind: "worktree",
      worktree: {
        path: "/repo/.worktrees/feature",
        branch: "worktree/feature-session",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
      getSessionWorkspace: async () => worktree,
      listSessionWorktrees: async () => ({ current: worktree, mainRoot: "/repo", worktrees: [] }),
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator
          sessionId="session"
          projectPath="/repo"
          projectName="repo"
          includeProjectNameInLabel={false}
          iconOnly
        />,
      );
      await flushMicrotasks();
    });

    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();
    expect(textOf(trigger)).not.toContain("worktree/feature-session");
    expect(reactPropsOf(trigger).title).toBe("⑃ worktree/feature-session");
    expect(reactPropsOf(trigger)["aria-label"]).toContain("worktree/feature-session");
  });

  test("groups main, managed, and external worktrees in the switcher", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: "release/main", branches: [] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => ({
        current: mainWorkspace,
        mainRoot: "/repo",
        worktrees: [
          {
            path: "/repo",
            branch: "release/main",
            head: "abc123",
            isMain: true,
          },
          {
            path: "/repo/.worktrees/feature",
            branch: "worktree/feature-session",
            head: "def456",
            isManaged: true,
            occupiedBySessionIds: ["session"],
          },
          {
            path: "/repo/.worktrees/detached",
            branch: "",
            head: "baddad",
            isManaged: true,
          },
          {
            path: "/repo/.worktrees/external",
            branch: "external/branch",
            head: "fedcba",
            isManaged: false,
          },
        ],
      }),
      getSessionWorktreeDiff: async () => ({
        changedFiles: 0,
        aheadCommits: 0,
        hasUncommittedChanges: false,
      }),
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();

    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });

    expect(textOf(container)).not.toContain("external/branch");
    const externalToggle = findElement(
      container,
      (node) => node.tagName === "BUTTON" && /外部 worktrees|External worktrees/.test(textOf(node)),
    );
    await act(async () => {
      clickHostNode(externalToggle);
      await flushMicrotasks();
    });
    const text = textOf(container);
    expect(text).toMatch(/当前工作区|Current workspace/);
    expect(text).toContain("CodeShell worktrees");
    expect(text).toMatch(/外部 worktrees|External worktrees/);
    expect(text).toContain("release/main");
    expect(text).toContain("worktree/feature-session");
    expect(text).toMatch(/本会话|This session/);
    expect(text).toContain("external/branch");
    const detachedIndex = Math.max(text.indexOf("游离 HEAD"), text.indexOf("Detached HEAD"));
    const externalGroupIndex = Math.max(
      text.indexOf("外部 worktrees"),
      text.indexOf("External worktrees"),
    );
    expect(detachedIndex).toBeGreaterThan(externalGroupIndex);
  });

  test("rapid session switching keeps the latest workspace state", async () => {
    ensureMiniDom();
    const oldWorkspace: SessionWorkspace = {
      root: "/repo-old/.worktrees/old",
      kind: "worktree",
      worktree: {
        path: "/repo-old/.worktrees/old",
        branch: "worktree/old-session",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    const newWorkspace: SessionWorkspace = {
      root: "/repo-new/.worktrees/new",
      kind: "worktree",
      worktree: {
        path: "/repo-new/.worktrees/new",
        branch: "worktree/new-session",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    const responses: Array<ReturnType<typeof deferred<SessionWorkspace>>> = [];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: null, branches: [] }),
      getSessionWorkspace: () => {
        const next = deferred<SessionWorkspace>();
        responses.push(next);
        return next.promise;
      },
      listSessionWorktrees: async () => ({
        current: newWorkspace,
        mainRoot: "/repo-new",
        worktrees: [],
      }),
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="old-session" projectPath="/repo-old" projectName="old" />,
      );
      await flushMicrotasks();
    });
    expect(responses).toHaveLength(1);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="new-session" projectPath="/repo-new" projectName="new" />,
      );
      await flushMicrotasks();
    });
    expect(responses).toHaveLength(2);

    await act(async () => {
      responses[1].resolve(newWorkspace);
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worktree/new-session");

    await act(async () => {
      responses[0].resolve(oldWorkspace);
      await flushMicrotasks();
    });

    expect(textOf(container)).toContain("worktree/new-session");
    expect(textOf(container)).not.toContain("worktree/old-session");
  });

  test("list loading clears when a current refresh starts during a list refresh", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    const currentWorkspace: SessionWorkspace = {
      root: "/repo/.worktrees/current",
      kind: "worktree",
      worktree: {
        path: "/repo/.worktrees/current",
        branch: "worktree/current-session",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    const listResponse: SessionWorkspaceList = {
      current: mainWorkspace,
      mainRoot: "/repo",
      worktrees: [
        {
          path: "/repo",
          branch: "main",
          head: "abc123",
          isMain: true,
        },
        {
          path: "/repo/.worktrees/feature",
          branch: "worktree/feature-session",
          head: "def456",
          isMain: false,
        },
      ],
    };
    const currentResponses: Array<ReturnType<typeof deferred<SessionWorkspace>>> = [];
    const listResponses: Array<ReturnType<typeof deferred<SessionWorkspaceList>>> = [];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: null, branches: [] }),
      getSessionWorkspace: () => {
        const next = deferred<SessionWorkspace>();
        currentResponses.push(next);
        return next.promise;
      },
      listSessionWorktrees: () => {
        const next = deferred<SessionWorkspaceList>();
        listResponses.push(next);
        return next.promise;
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator
          sessionId="current-session"
          projectPath="/repo"
          projectName="repo"
          sessionBusy={false}
        />,
      );
      await flushMicrotasks();
    });
    expect(currentResponses).toHaveLength(1);

    await act(async () => {
      currentResponses[0].resolve(mainWorkspace);
      await flushMicrotasks();
    });

    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();
    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });
    expect(listResponses).toHaveLength(1);
    expect(textOf(container)).toContain(translate("zh", "topbar.workspace.loading"));

    await act(async () => {
      root?.render(
        <WorkspaceIndicator
          sessionId="current-session"
          projectPath="/repo"
          projectName="repo"
          sessionBusy
        />,
      );
      await flushMicrotasks();
    });
    expect(currentResponses).toHaveLength(2);

    await act(async () => {
      currentResponses[1].resolve(currentWorkspace);
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worktree/current-session");

    await act(async () => {
      listResponses[0].resolve(listResponse);
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain(translate("zh", "topbar.workspace.loading"));
    expect(textOf(container)).toContain("worktree/feature-session");
    expect(textOf(container)).toContain("worktree/current-session");
  });

  test("renders fast rows with checking placeholder and fills diff asynchronously", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    const listResponse: SessionWorkspaceList = {
      current: mainWorkspace,
      mainRoot: "/repo",
      worktrees: [
        {
          path: "/repo/.worktrees/feature",
          branch: "worktree/feature-session",
          head: "def456",
          isMain: false,
          isManaged: true,
        },
      ],
    };
    const diffResponse = deferred<SessionWorkspaceWorktreeInfo["diff"]>();
    let diffCalls = 0;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: null, branches: [] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => listResponse,
      getSessionWorktreeDiff: () => {
        diffCalls += 1;
        return diffResponse.promise;
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();

    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });

    expect(diffCalls).toBe(0);
    expect(textOf(container)).not.toContain(translate("zh", "topbar.workspace.diffChecking"));
    await enableChangeStats(container);
    expect(textOf(container)).toContain("worktree/feature-session");
    expect(textOf(container)).toContain(translate("zh", "topbar.workspace.diffChecking"));
    expect(textOf(container)).not.toMatch(/Dirty|未提交/);

    await act(async () => {
      diffResponse.resolve({
        changedFiles: 2,
        aheadCommits: 1,
        hasUncommittedChanges: true,
      });
      await flushMicrotasks();
    });

    expect(textOf(container)).toMatch(/Dirty|未提交/);
    expect(textOf(container)).toMatch(/2 files|2 文件/);
    expect(textOf(container)).toMatch(/ahead 1|领先 1/);
    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });
    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });
    expect(diffCalls).toBe(1);
    expect(textOf(container)).toMatch(/2 files|2 文件/);
    expect(textOf(container)).not.toContain(translate("zh", "topbar.workspace.diffChecking"));
  });

  test("checks only intersecting rows and ends a failed check", async () => {
    ensureMiniDom();
    const previousObserver = globalThis.IntersectionObserver;
    const observed = new Map<Element, IntersectionObserverCallback>();
    class VisibilityObserver {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(node: Element) {
        observed.set(node, this.callback);
      }
      disconnect() {}
    }
    globalThis.IntersectionObserver = VisibilityObserver as unknown as typeof IntersectionObserver;
    try {
      const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
      const diffCalls: string[] = [];
      (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
        getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: [] }),
        getSessionWorkspace: async () => mainWorkspace,
        listSessionWorktrees: async () => ({
          current: mainWorkspace,
          mainRoot: "/repo",
          worktrees: ["visible", "hidden"].map((name) => ({
            path: `/repo/.worktrees/${name}`,
            branch: `worktree/${name}`,
            head: "abc123",
            isManaged: true,
          })),
        }),
        getSessionWorktreeDiff: async (_sessionId: string, path: string) => {
          diffCalls.push(path);
          throw new Error("Git timed out");
        },
      };
      const container = document.createElement("div");
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <React.StrictMode>
            <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />
          </React.StrictMode>,
        );
        await flushMicrotasks();
      });
      const trigger = findElement(container, (node) => node.tagName === "BUTTON");
      await act(async () => {
        clickHostNode(trigger);
        await flushMicrotasks();
      });
      await enableChangeStats(container);
      expect(observed.size).toBe(2);
      expect(diffCalls).toHaveLength(0);
      const visible = [...observed].find(([node]) => textOf(node).includes("worktree/visible"));
      expect(visible).toBeDefined();
      await act(async () => {
        const [node, notify] = visible!;
        notify(
          [{ target: node, isIntersecting: true }] as IntersectionObserverEntry[],
          {} as IntersectionObserver,
        );
        await flushMicrotasks();
      });
      expect(diffCalls).toEqual(["/repo/.worktrees/visible"]);
      expect(textOf(container)).toContain(translate("zh", "topbar.workspace.diffFailed"));
      expect(textOf(container)).not.toContain(translate("zh", "topbar.workspace.diffChecking"));
      await act(async () => {
        clickHostNode(trigger);
        await flushMicrotasks();
      });
      expect(diffCalls).toHaveLength(1);
    } finally {
      globalThis.IntersectionObserver = previousObserver;
    }
  });

  test("searches folded external worktrees without requesting statistics", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    let diffCalls = 0;
    let worktreeCount = 10;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: [] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => ({
        current: mainWorkspace,
        mainRoot: "/repo",
        worktrees: [
          { path: "/repo", branch: "main", head: "abc123", isMain: true },
          ...Array.from({ length: worktreeCount }, (_, index) => ({
            path: `/worktrees/feature-${index}/repo`,
            branch: `external/feature-${index}`,
            head: "def456",
            isManaged: false,
          })),
        ],
      }),
      getSessionWorktreeDiff: async () => {
        diffCalls += 1;
        return { changedFiles: 0, aheadCommits: 0, hasUncommittedChanges: false };
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      clickHostNode(findElement(container, (node) => node.tagName === "BUTTON"));
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("external/feature-9");
    const input = findElement(container, (node) => node.tagName === "INPUT");
    expect(input).not.toBeNull();
    await act(async () => {
      reactPropsOf(input).onChange({ target: { value: "/FEATURE-9/" } });
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("external/feature-9");
    expect(textOf(container)).not.toContain("external/feature-8");
    expect(diffCalls).toBe(0);
    await act(async () => {
      reactPropsOf(input).onChange({ target: { value: "no-match" } });
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain(translate("zh", "topbar.workspace.noMatches"));
    expect(diffCalls).toBe(0);
    worktreeCount = 3;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("codeshell:git-branches-changed", { detail: { cwd: "/repo" } }),
      );
      await flushMicrotasks();
    });
    const retainedInput = findElement(container, (node) => node.tagName === "INPUT");
    expect(retainedInput).not.toBeNull();
    await act(async () => {
      reactPropsOf(retainedInput).onChange({ target: { value: "" } });
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain(translate("zh", "topbar.workspace.noMatches"));
    expect(textOf(container)).toContain("main");
    expect(diffCalls).toBe(0);
  });

  test("coalesces file events before refreshing visible summaries", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    let diffCalls = 0;
    let listCalls = 0;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: [] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: async () => {
        listCalls += 1;
        return {
          current: mainWorkspace,
          mainRoot: "/repo",
          worktrees: [{ path: "/repo", branch: "main", head: "abc123", isMain: true }],
        };
      },
      getSessionWorktreeDiff: async () => {
        diffCalls += 1;
        return { changedFiles: diffCalls, aheadCommits: 0, hasUncommittedChanges: true };
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      clickHostNode(findElement(container, (node) => node.tagName === "BUTTON"));
      await flushMicrotasks();
    });
    await enableChangeStats(container);
    expect(diffCalls).toBe(1);
    await act(async () => {
      for (let i = 0; i < 10; i += 1) window.dispatchEvent(new Event("codeshell:files-changed"));
      await flushMicrotasks();
    });
    expect(diffCalls).toBe(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      await flushMicrotasks();
    });
    expect(listCalls).toBe(2);
    expect(diffCalls).toBe(2);
    expect(textOf(container)).toMatch(/2 files|2 文件/);
  });

  for (const staleFirst of [true, false]) {
    test(`preserves invalidation when reopening supersedes a list refresh (stale first: ${staleFirst})`, async () => {
      ensureMiniDom();
      const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
      const snapshot: SessionWorkspaceList = {
        current: mainWorkspace,
        mainRoot: "/repo",
        worktrees: [{ path: "/repo", branch: "main", head: "abc123", isMain: true }],
      };
      const lists: ReturnType<typeof deferred<SessionWorkspaceList>>[] = [];
      let diffCalls = 0;
      (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
        getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: [] }),
        getSessionWorkspace: async () => mainWorkspace,
        listSessionWorktrees: () => {
          const response = deferred<SessionWorkspaceList>();
          lists.push(response);
          return response.promise;
        },
        getSessionWorktreeDiff: async () => {
          diffCalls += 1;
          return { changedFiles: diffCalls, aheadCommits: 0, hasUncommittedChanges: true };
        },
      };
      const container = document.createElement("div");
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
        );
        await flushMicrotasks();
      });
      const trigger = findElement(container, (node) => node.tagName === "BUTTON");
      await act(async () => {
        clickHostNode(trigger);
        await flushMicrotasks();
        lists[0].resolve(snapshot);
        await flushMicrotasks();
      });
      await enableChangeStats(container);
      expect(diffCalls).toBe(1);
      await act(async () => {
        window.dispatchEvent(
          new CustomEvent("codeshell:git-branches-changed", { detail: { cwd: "/repo" } }),
        );
        await flushMicrotasks();
      });
      await act(async () => {
        clickHostNode(trigger);
        await flushMicrotasks();
      });
      await act(async () => {
        clickHostNode(trigger);
        await flushMicrotasks();
      });
      expect(lists).toHaveLength(3);
      for (const index of staleFirst ? [1, 2] : [2, 1]) {
        await act(async () => {
          lists[index].resolve(snapshot);
          await flushMicrotasks();
        });
      }
      expect(diffCalls).toBe(2);
      expect(textOf(container)).toMatch(/2 files|2 文件/);
    });
  }

  test("does not toast when an unmounted list request rejects", async () => {
    ensureMiniDom();
    const mainWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    const listResponse = deferred<SessionWorkspaceList>();
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: null, branches: [] }),
      getSessionWorkspace: async () => mainWorkspace,
      listSessionWorktrees: () => listResponse.promise,
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ToastProvider>
          <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />
        </ToastProvider>,
      );
      await flushMicrotasks();
    });
    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();

    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });

    await act(async () => {
      root?.render(
        <ToastProvider>
          <div />
        </ToastProvider>,
      );
      await flushMicrotasks();
    });

    await act(async () => {
      listResponse.reject(new Error("cancelled by unmount"));
      await flushMicrotasks();
    });

    expect(textOf(container)).not.toContain("Workspace action failed");
    expect(textOf(container)).not.toContain("工作区操作失败");
  });

  test("ignores a stale list rejection after the session and repo change", async () => {
    ensureMiniDom();
    const listResponses: Array<
      ReturnType<typeof deferred<SessionWorkspaceList>> & { sessionId: string; cwd: string }
    > = [];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: null, branches: [] }),
      getSessionWorkspace: async (_sessionId: string, cwd: string) => ({ root: cwd, kind: "main" }),
      listSessionWorktrees: (sessionId: string, cwd: string) => {
        const next = deferred<SessionWorkspaceList>();
        listResponses.push({ ...next, sessionId, cwd });
        return next.promise;
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ToastProvider>
          <WorkspaceIndicator sessionId="old-session" projectPath="/repo-old" projectName="old" />
        </ToastProvider>,
      );
      await flushMicrotasks();
    });

    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();
    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });
    expect(listResponses).toHaveLength(1);

    await act(async () => {
      root?.render(
        <ToastProvider>
          <WorkspaceIndicator sessionId="new-session" projectPath="/repo-new" projectName="new" />
        </ToastProvider>,
      );
      await flushMicrotasks();
    });
    expect(listResponses).toHaveLength(2);

    await act(async () => {
      listResponses[0].reject(new Error("old list failed"));
      await flushMicrotasks();
    });

    await act(async () => {
      listResponses[1].resolve({
        current: { root: "/repo-new", kind: "main" },
        mainRoot: "/repo-new",
        worktrees: [
          {
            path: "/repo-new/.worktrees/new",
            branch: "worktree/new-session",
            head: "def456",
            isManaged: true,
          },
        ],
      });
      await flushMicrotasks();
    });

    expect(textOf(container)).toContain("worktree/new-session");
    expect(textOf(container)).not.toContain("old list failed");
    expect(textOf(container)).not.toContain("Workspace action failed");
    expect(textOf(container)).not.toContain("工作区操作失败");
  });

  test("clears old rows and ignores stale diff after the session changes", async () => {
    ensureMiniDom();
    const newList = deferred<SessionWorkspaceList>();
    const diffResponses: Array<
      ReturnType<typeof deferred<SessionWorkspaceWorktreeInfo["diff"]>> & {
        sessionId: string;
        path: string;
      }
    > = [];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: null, branches: [] }),
      getSessionWorkspace: async (_sessionId: string, cwd: string) => ({ root: cwd, kind: "main" }),
      listSessionWorktrees: (sessionId: string) => {
        if (sessionId === "old-session") {
          return Promise.resolve({
            current: { root: "/repo", kind: "main" },
            mainRoot: "/repo",
            worktrees: [
              {
                path: "/repo/.worktrees/shared",
                branch: "worktree/old-session",
                head: "abc123",
                isManaged: true,
              },
            ],
          } satisfies SessionWorkspaceList);
        }
        return newList.promise;
      },
      getSessionWorktreeDiff: (sessionId: string, path: string) => {
        const next = deferred<SessionWorkspaceWorktreeInfo["diff"]>();
        diffResponses.push({ ...next, sessionId, path });
        return next.promise;
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="old-session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();

    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });
    await enableChangeStats(container);
    expect(textOf(container)).toContain("worktree/old-session");
    expect(diffResponses).toHaveLength(1);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="new-session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("worktree/old-session");

    await act(async () => {
      diffResponses[0].resolve({
        changedFiles: 9,
        aheadCommits: 3,
        hasUncommittedChanges: true,
      });
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toMatch(/Dirty|未提交/);
    expect(textOf(container)).not.toMatch(/9 files|9 文件/);

    await act(async () => {
      newList.resolve({
        current: { root: "/repo", kind: "main" },
        mainRoot: "/repo",
        worktrees: [
          {
            path: "/repo/.worktrees/shared",
            branch: "worktree/new-session",
            head: "def456",
            isManaged: true,
          },
        ],
      });
      await flushMicrotasks();
    });

    expect(textOf(container)).toContain("worktree/new-session");
    expect(textOf(container)).not.toContain("worktree/old-session");
  });

  test("switching to an existing worktree updates the chip and current row despite a main branch probe", async () => {
    ensureMiniDom();
    let workspace: SessionWorkspace = { root: "/repo", kind: "main" };
    const nextWorkspace: SessionWorkspace = {
      root: "/repo/.worktrees/feature",
      kind: "worktree",
      worktree: {
        path: "/repo/.worktrees/feature",
        branch: "worktree/feature",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    const worktrees: SessionWorkspaceWorktreeInfo[] = [
      { path: "/repo", branch: "main", head: "abc123", isMain: true },
      {
        path: "/repo/.worktrees/feature",
        branch: "worktree/feature",
        head: "def456",
        isManaged: true,
      },
    ];
    const switched = deferred<SessionWorkspaceList>();
    const requests: unknown[][] = [];
    let gitProbeCalls = 0;
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: async () =>
        sessionAuthority("session", workspace, { mainRoot: "/repo", mainRootId: "root-main" }),
      getSessionGitBranches: async () => {
        gitProbeCalls += 1;
        return { isRepo: true, current: "main", branches: ["main"] };
      },
      listSessionWorktrees: async () => ({ current: workspace, mainRoot: "/repo", worktrees }),
      getSessionWorktreeDiff: async () => undefined,
      switchSessionWorkspace: (...args: unknown[]) => {
        requests.push(args);
        return switched.promise;
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    const trigger = () => findElement(container, (node) => node.tagName === "BUTTON");
    expect(textOf(trigger())).toContain("main");

    await act(async () => {
      clickHostNode(trigger());
      await flushMicrotasks();
    });
    const feature = findElement(
      container,
      (node) => node.tagName === "BUTTON" && textOf(node).includes("worktree/feature"),
    );
    expect(feature).not.toBeNull();
    await act(async () => {
      clickHostNode(feature);
      await flushMicrotasks();
    });
    expect(requests).toEqual([["session", "/repo", "/repo/.worktrees/feature"]]);

    await act(async () => {
      workspace = nextWorkspace;
      switched.resolve({ current: nextWorkspace, mainRoot: "/repo", worktrees });
      await flushMicrotasks();
    });
    expect(textOf(trigger())).toContain("worktree/feature");
    expect(textOf(trigger())).not.toContain("main");
    expect(reactPropsOf(trigger())["aria-expanded"]).toBe(false);
    expect(
      findElement(container, (node) => reactPropsOf(node)["aria-current"] === "true"),
    ).toBeNull();

    await act(async () => {
      clickHostNode(trigger());
      await flushMicrotasks();
    });
    expect(gitProbeCalls).toBeGreaterThan(1);
    expect(textOf(trigger())).toContain("worktree/feature");
    const currentRow = findElement(
      container,
      (node) => node.tagName === "BUTTON" && reactPropsOf(node)["aria-current"] === "true",
    );
    expect(textOf(currentRow)).toContain("worktree/feature");
    expect(textOf(currentRow)).not.toContain("main");
    const mainRow = findElement(
      container,
      (node) =>
        node.tagName === "BUTTON" &&
        textOf(node).includes("main") &&
        reactPropsOf(node)["aria-current"] === undefined,
    );
    expect(mainRow).not.toBeNull();
  });

  test("a repeated switch while a workspace mutation is pending sends only one request", async () => {
    ensureMiniDom();
    const workspace: SessionWorkspace = { root: "/repo", kind: "main" };
    const requests: unknown[][] = [];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: [] }),
      getSessionWorkspace: async () => workspace,
      listSessionWorktrees: async () => ({
        current: workspace,
        mainRoot: "/repo",
        worktrees: [
          { path: "/repo", branch: "main", head: "abc123", isMain: true },
          {
            path: "/repo/.worktrees/feature",
            branch: "worktree/feature",
            head: "def456",
            isManaged: true,
          },
          {
            path: "/repo/.worktrees/other",
            branch: "worktree/other",
            head: "fed654",
            isManaged: true,
          },
        ],
      }),
      getSessionWorktreeDiff: async () => undefined,
      switchSessionWorkspace: (...args: unknown[]) => {
        requests.push(args);
        return new Promise(() => {});
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    await act(async () => {
      clickHostNode(findElement(container, (node) => node.tagName === "BUTTON"));
      await flushMicrotasks();
    });
    const rowButton = (branch: string) =>
      findElement(
        container,
        (node) =>
          node.tagName === "BUTTON" &&
          textOf(node).includes(branch) &&
          reactPropsOf(node)["aria-current"] === undefined,
      );
    const feature = rowButton("worktree/feature");
    expect(feature).not.toBeNull();
    // Both activations land before React re-renders with the busy state, the
    // way a repeated Enter in the New worktree dialog does.
    await act(async () => {
      clickHostNode(feature);
      clickHostNode(feature);
      await flushMicrotasks();
    });
    await act(async () => {
      clickHostNode(rowButton("worktree/other"));
      await flushMicrotasks();
    });

    expect(requests).toEqual([["session", "/repo", "/repo/.worktrees/feature"]]);
  });

  test("refreshes the current workspace when workspace:changed targets this session", async () => {
    ensureMiniDom();
    let changed: ((event: { sessionId: string }) => void) | undefined;
    let currentCalls = 0;
    const workspaces: SessionWorkspace[] = [
      { root: "/repo", kind: "main" },
      {
        root: "/repo/.worktrees/feature",
        kind: "worktree",
        worktree: {
          path: "/repo/.worktrees/feature",
          branch: "worktree/feature",
          baseRef: "main",
          createdBy: "codeshell",
        },
      },
    ];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionGitBranches: async () => ({ isRepo: true, current: null, branches: [] }),
      getSessionWorkspace: async () => workspaces[Math.min(currentCalls++, workspaces.length - 1)]!,
      listSessionWorktrees: async () => ({
        current: workspaces[Math.min(currentCalls, workspaces.length - 1)]!,
        mainRoot: "/repo",
        worktrees: [],
      }),
      getSessionWorktreeDiff: async () => undefined,
      onWorkspaceChanged: (cb: (event: { sessionId: string }) => void) => {
        changed = cb;
        return () => {
          changed = undefined;
        };
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("main");
    expect(currentCalls).toBe(1);

    await act(async () => {
      changed?.({ sessionId: "other-session" });
      await flushMicrotasks();
    });
    expect(currentCalls).toBe(1);

    await act(async () => {
      changed?.({ sessionId: "session" });
      await flushMicrotasks();
    });

    expect(currentCalls).toBe(2);
    expect(textOf(container)).toContain("worktree/feature");
  });

  test("keeps same-authority current visible while workspace:changed refreshes", async () => {
    ensureMiniDom();
    let changed: ((event: { sessionId: string }) => void) | undefined;
    let authorityCalls = 0;
    const refresh = deferred<SessionWorkspaceAuthority>();
    const initialWorkspace: SessionWorkspace = {
      root: "/repo/.worktrees/initial",
      kind: "worktree",
      worktree: {
        path: "/repo/.worktrees/initial",
        branch: "worktree/initial",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    const refreshedWorkspace: SessionWorkspace = {
      root: "/repo/.worktrees/refreshed",
      kind: "worktree",
      worktree: {
        path: "/repo/.worktrees/refreshed",
        branch: "worktree/refreshed",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: () => {
        authorityCalls += 1;
        return authorityCalls === 1
          ? Promise.resolve(
              sessionAuthority("session", initialWorkspace, {
                mainRoot: "/repo",
                mainRootId: "root-main",
              }),
            )
          : refresh.promise;
      },
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
      onWorkspaceChanged: (callback: (event: { sessionId: string }) => void) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo" projectName="repo" />,
      );
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worktree/initial");

    await act(async () => {
      changed?.({ sessionId: "session" });
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worktree/initial");

    await act(async () => {
      refresh.resolve(
        sessionAuthority("session", refreshedWorkspace, {
          mainRoot: "/repo",
          mainRootId: "root-main",
        }),
      );
      await flushMicrotasks();
    });
    expect(authorityCalls).toBe(2);
    expect(textOf(container)).toContain("worktree/refreshed");
    expect(textOf(container)).not.toContain("worktree/initial");
  });

  test("fails closed without inventing root removal when authority refresh is unavailable", async () => {
    ensureMiniDom();
    let changed: ((event: { sessionId: string }) => void) | undefined;
    let authorityCalls = 0;
    const refresh = deferred<SessionWorkspaceAuthority>();
    const initialWorkspace: SessionWorkspace = { root: "/repo", kind: "main" };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: () => {
        authorityCalls += 1;
        return authorityCalls !== 2
          ? Promise.resolve(
              sessionAuthority("session", initialWorkspace, {
                mainRoot: "/repo",
                mainRootId: "root-main",
              }),
            )
          : refresh.promise;
      },
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
      onWorkspaceChanged: (callback: (event: { sessionId: string }) => void) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator
          sessionId="session"
          projectPath="/repo"
          projectName="repo"
          sharedProfileLabel="Old profile"
        />,
      );
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("main");

    await act(async () => {
      changed?.({ sessionId: "session" });
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("main");

    await act(async () => {
      refresh.reject(new Error("authority offline"));
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toMatch(/主目录已移除|Root removed/);
    expect(textOf(container)).not.toContain("authority offline");
    expect(textOf(container)).not.toContain("main");
    expect(textOf(container)).not.toContain("Old profile");
    expect(
      findElement(container, (node) =>
        Boolean(
          (node as { attributes?: Map<string, string> }).attributes?.has(
            "data-session-root-status",
          ),
        ),
      ),
    ).toBeNull();
    const retry = findElement(container, (node) => node.tagName === "BUTTON");
    expect(textOf(container)).toContain("工作区状态不可用");
    expect(textOf(retry)).toContain("重试");
    await act(async () => {
      clickHostNode(retry);
      await flushMicrotasks();
    });
    expect(authorityCalls).toBe(3);
    expect(textOf(container)).toContain("main");
    expect(textOf(container)).not.toContain("重试");
  });

  test("authority identity changes clear rows and invalidate old diffs", async () => {
    ensureMiniDom();
    let changed: ((event: { sessionId: string }) => void) | undefined;
    let authorityCalls = 0;
    let listCalls = 0;
    const authorityRefresh = deferred<SessionWorkspaceAuthority>();
    const newList = deferred<SessionWorkspaceList>();
    const oldDiff = deferred<SessionWorkspaceWorktreeInfo["diff"]>();
    const initialWorkspace: SessionWorkspace = { root: "/repo-a", kind: "main" };
    const refreshedWorkspace: SessionWorkspace = {
      root: "/repo-b/.worktrees/new",
      kind: "worktree",
      worktree: {
        path: "/repo-b/.worktrees/new",
        branch: "worktree/new-authority",
        baseRef: "main",
        createdBy: "codeshell",
      },
    };
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: () => {
        authorityCalls += 1;
        return authorityCalls === 1
          ? Promise.resolve(
              sessionAuthority("session", initialWorkspace, {
                mainRoot: "/repo-a",
                mainRootId: "root-a",
              }),
            )
          : authorityRefresh.promise;
      },
      getSessionGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
      listSessionWorktrees: () => {
        listCalls += 1;
        if (listCalls === 1) {
          return Promise.resolve({
            current: initialWorkspace,
            mainRoot: "/repo-a",
            worktrees: [
              {
                path: "/repo-a/.worktrees/old",
                branch: "worktree/old-authority",
                head: "abc123",
                isManaged: true,
              },
            ],
          } satisfies SessionWorkspaceList);
        }
        return newList.promise;
      },
      getSessionWorktreeDiff: (_sessionId: string, path: string) =>
        path.startsWith("/repo-a/") ? oldDiff.promise : Promise.resolve(undefined),
      onWorkspaceChanged: (callback: (event: { sessionId: string }) => void) => {
        changed = callback;
        return () => {
          changed = undefined;
        };
      },
    };
    const container = document.createElement("div");
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <WorkspaceIndicator sessionId="session" projectPath="/repo-a" projectName="repo-a" />,
      );
      await flushMicrotasks();
    });
    const trigger = findElement(container, (node) => node.tagName === "BUTTON");
    expect(trigger).not.toBeNull();
    await act(async () => {
      clickHostNode(trigger);
      await flushMicrotasks();
    });
    await enableChangeStats(container);
    expect(textOf(container)).toContain("worktree/old-authority");

    await act(async () => {
      changed?.({ sessionId: "session" });
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worktree/old-authority");

    await act(async () => {
      authorityRefresh.resolve(
        sessionAuthority("session", refreshedWorkspace, {
          mainRoot: "/repo-b",
          mainRootId: "root-b",
        }),
      );
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worktree/new-authority");
    expect(textOf(container)).not.toContain("worktree/old-authority");
    expect(listCalls).toBe(2);

    await act(async () => {
      oldDiff.resolve({ changedFiles: 9, aheadCommits: 3, hasUncommittedChanges: true });
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toMatch(/9 files|9 文件/);

    await act(async () => {
      newList.resolve({
        current: refreshedWorkspace,
        mainRoot: "/repo-b",
        worktrees: [
          {
            path: "/repo-b/.worktrees/new",
            branch: "worktree/new-authority",
            head: "def456",
            isManaged: true,
          },
        ],
      });
      await flushMicrotasks();
    });
    expect(textOf(container)).toContain("worktree/new-authority");
    expect(textOf(container)).not.toContain("worktree/old-authority");
  });
});

describe("TopBar workspace label", () => {
  test("shows a retry for the parent authority failure with no path, then restores the switcher", async () => {
    ensureMiniDom();
    const request = deferred<SessionWorkspaceAuthority>();
    const lookups: string[] = [];
    const probes: string[] = [];
    (window as unknown as { codeshell: Record<string, unknown> }).codeshell = {
      getSessionWorkspaceAuthority: async (id: string) => {
        lookups.push(id);
        return lookups.length === 1
          ? request.promise
          : sessionAuthority(id, { root: "/bound", kind: "main" }, { mainRoot: "/bound" });
      },
      getSessionGitBranches: async (id: string) => {
        probes.push(id);
        return { isRepo: true, current: "recovered", branches: ["recovered"] };
      },
    };
    const noop = () => {};
    function Header() {
      const authority = useSessionUiAuthority({
        sessionId: "engine-a",
        projectId: "project-1",
        projectPrimaryRoot: "/not-the-binding",
        projectPrimaryRootId: "primary",
        projectAuthorityVersion: "v1",
        noRepoCwd: null,
        allowProjectFallback: false,
      });
      return (
        <TopBar
          projectName="Project"
          projectPath={authority.mainRoot}
          workspaceAuthority={authority}
          sessionId="engine-a"
          sessionTitle={null}
          busy={false}
          sidebarCollapsed={false}
          onToggleSidebar={noop}
          panelOpen={false}
          onTogglePanel={noop}
          isMac={false}
          isFullscreen={false}
        />
      );
    }
    const container = document.createElement("div");
    root = createRoot(container);
    await act(async () => {
      root?.render(<Header />);
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("重试");
    await act(async () => {
      request.reject(new Error("private IPC detail"));
      await flushMicrotasks();
    });
    expect(lookups).toEqual(["engine-a"]);
    expect(probes).toEqual([]);
    expect(textOf(container)).not.toMatch(/private IPC detail|主目录已移除|目录缺失/);
    const retry = findElement(
      container,
      (node) => node.tagName === "BUTTON" && textOf(node).includes("重试"),
    );
    expect(retry).not.toBeNull();
    expect(textOf(retry)).toContain("工作区状态不可用");
    expect(t("topbar.workspace.authorityUnavailable")).toContain("Retry");
    await act(async () => {
      clickHostNode(retry);
      await flushMicrotasks();
    });
    expect(textOf(container)).not.toContain("重试");
    expect(lookups.every((id) => id === "engine-a")).toBe(true);
    expect(probes).toEqual(["engine-a"]);
    expect(
      findElement(container, (node) => reactPropsOf(node).title === "⑃ recovered"),
    ).not.toBeNull();
  });

  test.each([
    ["dir_missing", "目录缺失"],
    ["root_removed", "主目录已移除"],
    ["root_replaced", "目录身份已变更"],
  ] as const)("distinguishes a confirmed %s from a lookup failure", (rootStatus, label) => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="Project"
        projectPath={null}
        sessionId="engine-a"
        workspaceAuthority={{ rootStatus }}
        sessionTitle={null}
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );
    expect(html).toContain(label);
    expect(html).toContain(`data-session-root-status="${rootStatus}"`);
    expect(html).not.toContain("重试");
  });

  test("does not repeat the project name in the adjacent workspace chip", () => {
    // The TopBar chip renders WorkspaceIndicator, which now hides itself until
    // an async git-repo probe resolves — so static markup can't exercise the
    // chip. The invariant under test is the label helper: on main it omits the
    // repo name (the header already shows it), so no "main (codeshell)".
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle={null}
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );
    expect(html).toContain(">CodeShell<");
    expect(html.match(/>codeshell</g)).toHaveLength(1);

    const label = workspaceIndicatorText({ root: "/repo/codeshell", kind: "main" }, "codeshell", {
      includeProjectName: false,
    });
    expect(label).toBe("main");
    expect(label).not.toContain("main (codeshell)");
  });

  test("renders context selection as an icon button in the title bar", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle="Context selection"
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
        contextSelectionAvailable
        onSelectContext={() => {}}
      />,
    );

    expect(html).toContain('data-context-action="open"');
    expect(html).toContain('aria-label="转发到新会话"');
    expect(html).not.toContain(">转发到新会话<");
  });

  test("renders the current Session digital human as an identity badge", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle="Checkout"
        workspaceProfile="product-manager"
        workspaceProfiles={[
          { name: "product-manager", label: "产品经理" },
          { name: "ui-designer", label: "UI 设计师" },
        ]}
        onWorkspaceProfileChange={() => {}}
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );

    expect(html).toContain('data-session-profile="true"');
    expect(html).toContain("产品经理");
    expect(html).not.toContain('role="combobox"');
    expect(html).toContain('aria-label="查看当前数字人：产品经理"');
    expect(html).not.toContain('data-session-actions="true"');
  });

  test("the status dot advertises no popover when there is nothing to show", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle="Checkout"
        busy={false}
        tasks={null}
        activeGoal={null}
        statusAvailable
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );
    // Idle with no goal and no tasks: hovering used to open a card saying only
    // "空闲". The dot's own colour + tooltip already carry that.
    expect(html).toContain('title="空闲"');
    expect(html).not.toContain('aria-haspopup="dialog"');
  });

  test("the status dot keeps its popover while a run is in flight", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle="Checkout"
        busy
        tasks={null}
        activeGoal={null}
        statusAvailable
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );
    expect(html).toContain('aria-haspopup="dialog"');
  });

  test("keeps the identity visible when a digital human is bound", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle="Checkout"
        workspaceProfile="product-manager"
        workspaceProfiles={[{ name: "product-manager", label: "产品经理" }]}
        onWorkspaceProfileChange={() => {}}
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );
    // Menu actions are exercised with real Radix in the browser fixture.
    expect(html).toContain("产品经理");
    expect(html).toContain('data-session-profile="true"');
  });

  test("hides digital-human controls when no profiles and none bound", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle="Checkout"
        workspaceProfile={null}
        workspaceProfiles={[]}
        onWorkspaceProfileChange={() => {}}
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );
    // App passes empty props on non-chat views, so the whole pill disappears
    // instead of lingering as a disabled control.
    expect(html).not.toContain('data-session-profile="true"');
    expect(html).not.toContain('data-session-actions="true"');
  });

  test("downloading profiles adds a menu action without turning ordinary Sessions into roles", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        sessionId="session"
        sessionTitle="Ordinary conversation"
        workspaceProfiles={[{ name: "product-manager", label: "产品经理" }]}
        onWorkspaceProfileChange={() => {}}
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );

    expect(html).not.toContain('data-session-profile="true"');
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain("选择数字人");
    expect(html).toContain('aria-label="会话操作"');
  });

  test("keeps a session's profile selectable after it leaves the library", () => {
    const html = renderToStaticMarkup(
      <TopBar
        projectName="codeshell"
        projectPath="/repo/codeshell"
        sessionId="session"
        sessionTitle="Checkout"
        workspaceProfile="retired-human"
        workspaceProfiles={[{ name: "ui-designer", label: "UI 设计师" }]}
        onWorkspaceProfileChange={() => {}}
        busy={false}
        sidebarCollapsed={false}
        onToggleSidebar={() => {}}
        panelOpen={false}
        onTogglePanel={() => {}}
        isMac={false}
        isFullscreen={false}
      />,
    );

    // A dangling binding must stay visible on the trigger, otherwise the user
    // cannot see what to switch away from.
    expect(html).toContain("retired-human");
  });
});
