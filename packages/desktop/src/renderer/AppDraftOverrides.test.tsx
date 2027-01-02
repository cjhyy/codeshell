import { workbenchDirectory as view } from "./workbenchDirectory";
import { seedDirectory, mockDirectoryModel } from "./test-utils/directory.fixture";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ensureMiniDom } from "./test-utils/renderHook";
import { connectDesktopSessions, hostAnswers } from "./test-utils/connectSessions.fixture";
import { saveProjects } from "./projects";
import { bucketKey } from "./transcripts";

type SendFn = (
  text: string,
  sendOpts?: { bucket?: string; clientMessageId?: string },
) => Promise<void> | void;

interface ChatProps {
  permissionMode?: string | null;
  onPermissionChange(mode: "default" | "bypass"): void;
  repoStatus?: { clean: boolean; needsTrust?: boolean } | null;
  onGoalToggle(enabled: boolean): void;
  onModelChange(model: unknown, signal: AbortSignal): Promise<void>;
  sendBucket?: string;
  onSend: SendFn;
  activeModelKey?: string | null;
  sessionModelError?: string;
  onModelPickerOpenChange?: (open: boolean) => void;
  modelOptions?: { key: string }[];
}

let chatProps: ChatProps | null = null;
let decideTrust: ((level: "trusted" | "untrusted") => void) | undefined;

mock.module("./ChatView", () => ({
  ChatView(props: ChatProps) {
    chatProps = props;
    return React.createElement("div");
  },
}));

mock.module("./assets/codeshell-dog-icon.png", () => ({ default: "dog.png" }));
mock.module("./app/AppSidebar", () => ({ Sidebar: () => null }));
mock.module("./TopBar", () => ({ TopBar: () => null }));
mock.module("./panels/PanelArea", () => ({ PanelArea: () => null }));
mock.module("./workspace-trust/TrustGate", () => ({
  TrustGate(props: { onDecide: typeof decideTrust }) {
    decideTrust = props.onDecide;
    return null;
  },
}));
mock.module("./shell/SearchBar", () => ({ SearchBar: () => null }));
mock.module("./shell/CommandPalette", () => ({
  CommandPalette: () => null,
  buildCommands: () => [],
}));
mock.module("./shell/SessionSearchModal", () => ({ SessionSearchModal: () => null }));
mock.module("./app/useAppPetSprite", () => ({ usePetSprite: () => "dog.png" }));

class MemoryLocalStorage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }
}

const localStorageMock = new MemoryLocalStorage();
const runCalls: Array<{ text: string; opts: Record<string, unknown> }> = [];
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

function restoreGlobalProperty(
  key: "localStorage" | "window",
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(globalThis, key, descriptor);
    return;
  }
  delete (globalThis as Record<string, unknown>)[key];
}

function installCodeshellStub(): void {
  const unsubscribe = () => undefined;
  const project = {
    id: "repoA",
    name: "Repo A",
    roots: [{ id: "root-a", path: "/tmp/repo-a", name: "Repo A", addedAt: 1 }],
    primaryRootId: "root-a",
    createdAt: 1,
    updatedAt: 1,
    lastOpenedAt: 1,
    revision: 1,
  };
  (window as unknown as { codeshell: Record<string, any>; innerWidth: number }).innerWidth = 1200;
  (window as unknown as { codeshell: Record<string, any> }).codeshell = {
    platform: "linux",
    cloudEnvironment: {
      listBindings: async () => [],
      getSelection: async (localProjectId: string) => ({ localProjectId, bindingId: null }),
      select: async () => undefined,
    },
    log: () => undefined,
    isWindowFullscreen: async () => false,
    onWindowFullscreenChange: () => unsubscribe,
    externalRuntime: {
      available: async () => [],
      models: async () => [],
      onSessionState: () => unsubscribe,
    },
    projectRegistry: {
      list: async () => [project],
      beginLegacyMigration: async () => ({ completed: true }),
      authorizeLegacyMigration: async () => ({ status: "migrated" }),
      completeLegacyMigration: async () => undefined,
      resolveForCwdBatch: async () => [],
      onChanged: () => unsubscribe,
    },
    mobileRemote: {
      updatePermissionModes: async () => undefined,
      notifyApprovalResolved: async () => undefined,
    },
    noRepoCwd: async () => "/tmp",
    configure: async () => undefined,
    registerBrowserSessionBucket: () => undefined,
    setGitPrefs: async () => undefined,
    getProjectGitStatus: async () => ({ branch: "main", entries: [], clean: true }),
    getSessionGitStatus: async () => ({ branch: "main", entries: [], clean: true }),
    getProjectGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
    getSessionWorkspace: async () => ({ root: "/tmp/repo-a", kind: "main" }),
    listSessionWorktrees: async () => ({
      current: { root: "/tmp/repo-a", kind: "main" },
      mainRoot: "/tmp/repo-a",
      worktrees: [
        {
          path: "/tmp/repo-a",
          branch: "main",
          head: "abc123",
          isMain: true,
        },
      ],
    }),
    getSessionWorktreeDiff: async () => ({
      changedFiles: 0,
      aheadCommits: 0,
      hasUncommittedChanges: false,
    }),
    subscribeSession: async () => ({ entries: [], nextSeq: 0 }),
    goalGet: async () => ({ goal: null }),
    listRuns: async () => [],
    onStreamEvent: () => unsubscribe,
    onAutomationSession: () => unsubscribe,
    onMobileSession: () => unsubscribe,
    onApprovalRequest: () => unsubscribe,
    onApprovalResolved: () => unsubscribe,
    onMobileSessionSettings: () => unsubscribe,
    onStatus: () => unsubscribe,
    onAgentLifecycle: () => unsubscribe,
    onWorktreeCleanupSkipped: () => unsubscribe,
    onBrowserAnchorFromPopout: () => unsubscribe,
    onBrowserAnchorRemoveFromPopout: () => unsubscribe,
    onBrowserAnchorUpdateFromPopout: () => unsubscribe,
    syncBrowserAnchors: () => undefined,
    onMenuEvent: () => unsubscribe,
    getSettings: async () => ({}),
    getModelCatalog: async () => [],
    resolveModelMeta: async () => [],
    setBadgeCount: async () => undefined,
    notify: async () => undefined,
    run: async (text: string, opts: Record<string, unknown>) => {
      runCalls.push({ text, opts });
      return { ok: true };
    },
  };
}

let root: Root | null = null;
let restoreWindowProperties: (() => void) | undefined;

let sessions: Awaited<ReturnType<typeof connectDesktopSessions>> | undefined;
async function connect() {
  sessions = await connectDesktopSessions({ capabilities: () => ({ effort: true }) });
}
async function renderApp(): Promise<void> {
  await connect();
  root = createRoot(document.createElement("div"));
  await act(async () => {
    root?.render(<App />);
    await hostAnswers();
  });
}

const { App } = await import("./App");
const { ToastProvider } = await import("./ui/ToastProvider");

describe("App send draft overrides", () => {
  afterAll(() => {
    mock.restore();
    restoreGlobalProperty("localStorage", originalLocalStorageDescriptor);
    restoreGlobalProperty("window", originalWindowDescriptor);
  });

  afterEach(async () => {
    restore();
    if (root) {
      await act(async () => {
        root?.unmount();
        await hostAnswers();
      });
      root = null;
    }
    sessions?.dispose();
    sessions = undefined;
    restoreWindowProperties?.();
    restoreWindowProperties = undefined;
    restoreGlobalProperty("localStorage", originalLocalStorageDescriptor);
  });

  let restore: () => void, model: string;
  beforeEach(() => {
    view.disconnect();
    model = "default-model";
    restore = mockDirectoryModel(() => model);
    ensureMiniDom();
    const testWindow = window;
    const windowProperties = ["codeshell", "localStorage", "innerWidth"].map(
      (key) => [key, Object.getOwnPropertyDescriptor(testWindow, key)] as const,
    );
    restoreWindowProperties = () => {
      for (const [key, descriptor] of windowProperties) {
        if (descriptor) Object.defineProperty(testWindow, key, descriptor);
        else delete (testWindow as unknown as Record<string, unknown>)[key];
      }
    };
    for (const target of [globalThis, window]) {
      Object.defineProperty(target, "localStorage", {
        value: localStorageMock,
        configurable: true,
        writable: true,
      });
    }
    installCodeshellStub();
    chatProps = null;
    runCalls.length = 0;
    localStorageMock.clear();
    saveProjects([
      {
        id: "repoA",
        name: "Repo A",
        path: "/tmp/repo-a",
        roots: [{ id: "root-a", path: "/tmp/repo-a", name: "Repo A", addedAt: 1 }],
        primaryRootId: "root-a",
        addedAt: 1,
      },
    ]);
  });

  test("a draft reads its Git status again once the user decided about trust", async () => {
    let trusted = false;
    (window as unknown as { codeshell: Record<string, any> }).codeshell.getProjectGitStatus =
      async () => ({ branch: "main", entries: [], clean: trusted, needsTrust: !trusted });
    localStorageMock.setItem("codeshell.activeRepoId", "repoA");
    await renderApp();
    expect(chatProps!.repoStatus).toMatchObject({ clean: false, needsTrust: true });
    trusted = true;
    await act(async () => {
      decideTrust!("trusted");
      await hostAnswers();
    });
    expect(chatProps!.repoStatus).toMatchObject({ clean: true, needsTrust: false });
  });

  test("passes the rendered session bucket to ChatView send callbacks", async () => {
    const repoId = "repoA";
    const sessionA = "session-a";
    const sessionB = "session-b";
    localStorageMock.setItem(
      "codeshell.repos",
      JSON.stringify([{ id: repoId, name: "Repo A", path: "/tmp/repo-a", addedAt: 1 }]),
    );
    localStorageMock.setItem("codeshell.activeRepoId", repoId);
    localStorageMock.setItem(
      "codeshell.view",
      JSON.stringify({ viewMode: "chat", sidebarCollapsed: true, inspectorCollapsed: false }),
    );
    seedDirectory(repoId, {
      activeSessionId: sessionA,
      sessions: [
        { id: sessionA, title: "A", createdAt: 1, updatedAt: 2 },
        { id: sessionB, title: "B", createdAt: 1, updatedAt: 1 },
      ],
    });

    await renderApp();

    expect(chatProps).not.toBeNull();
    expect(chatProps!.sendBucket).toBe(bucketKey(repoId, sessionA));

    await chatProps!.onSend("from A");

    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]!.text).toBe("from A");
    expect(runCalls[0]!.opts).toMatchObject({
      cwd: "/tmp/repo-a",
      sessionId: sessionA,
    });
    expect(runCalls[0]!.opts.sessionId).not.toBe(sessionB);
  });

  test("first send from a draft reads goal, permission, and model from the draft bucket", async () => {
    const repoId = "repoA";

    localStorageMock.setItem(
      "codeshell.repos",
      JSON.stringify([{ id: repoId, name: "Repo A", path: "/tmp/repo-a", addedAt: 1 }]),
    );
    localStorageMock.setItem("codeshell.activeRepoId", repoId);
    localStorageMock.setItem(
      "codeshell.view",
      JSON.stringify({ viewMode: "chat", sidebarCollapsed: true, inspectorCollapsed: false }),
    );
    await renderApp();
    await act(async () => {
      chatProps!.onPermissionChange("bypass");
      chatProps!.onGoalToggle(true);
      await chatProps!.onModelChange(
        { key: "draft-model", label: "Draft", provider: "openai" },
        new AbortController().signal,
      );
      await hostAnswers();
    });
    expect(chatProps).not.toBeNull();
    await chatProps!.onSend("draft goal");

    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]!.text).toBe("draft goal");
    expect(runCalls[0]!.opts).toMatchObject({
      cwd: "/tmp/repo-a",
      permissionMode: "bypassPermissions",
      goal: "draft goal",
      model: "draft-model",
    });
    expect(typeof runCalls[0]!.opts.sessionId).toBe("string");
  });
  test("a damaged settings file is named once until it is repaired, and a project's leaves the user's models usable", async () => {
    localStorageMock.setItem("codeshell.activeRepoId", "repoA");
    localStorageMock.setItem(
      "codeshell.view",
      JSON.stringify({ viewMode: "chat", sidebarCollapsed: true, inspectorCollapsed: false }),
    );
    const damaged = (file: string) => async () => {
      throw new Error(`DamagedFileError: ${file} is damaged: not an object. Repair it. (-32603)`);
    };
    const bridge = window.codeshell as unknown as Record<string, unknown>;
    bridge.getModelCatalog = async () => [
      { id: "fixture-provider", displayName: "Fixture", modelPresets: [] },
    ];
    bridge.getConfigurationSettings = damaged("/tmp/repo-a/.code-shell/settings.json");
    bridge.getSettings = async () => ({
      defaults: { text: "user-default" },
      modelConnections: [
        { id: "user-default", catalogId: "fixture-provider", tag: "text", model: "user-default" },
      ],
    });
    const notices: { message: string; detail: string }[] = [];
    bridge.log = (name: string, notice: (typeof notices)[number]) => {
      if (name === "ui.toast.error") notices.push(notice);
    };
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root?.render(
        <ToastProvider>
          <App />
        </ToastProvider>,
      );
      await hostAnswers();
    });
    const models = () => chatProps!.modelOptions!.map((option) => option.key);
    expect(models()).toContain("user-default");
    expect(notices).toHaveLength(1);
    expect(notices[0]!.message).toContain("/tmp/repo-a/.code-shell/settings.json");

    // Coming back to the window reads both files again.
    const visit = () =>
      act(async () => {
        window.dispatchEvent(new Event("focus"));
        await hostAnswers();
      });
    const userSettings = bridge.getSettings;
    const projectSettings = bridge.getConfigurationSettings;
    bridge.getSettings = damaged("/home/.code-shell/settings.json");
    await visit();
    await visit();
    expect(models()).not.toContain("user-default");
    expect(notices).toHaveLength(2);
    expect(notices[1]!.message).toContain("/home/.code-shell/settings.json");
    expect(notices[1]!.detail).toContain("Repair it.");

    // A file that was repaired is named again when it breaks again.
    bridge.getSettings = userSettings;
    bridge.getConfigurationSettings = async () => ({});
    await visit();
    expect(models()).toContain("user-default");
    bridge.getConfigurationSettings = projectSettings;
    await visit();
    expect(notices).toHaveLength(3);
    expect(notices[2]!.message).toContain("/tmp/repo-a/.code-shell/settings.json");
  });

  describe("a new chat's permission", () => {
    async function openDraft(user: object, project: object): Promise<void> {
      localStorageMock.setItem("codeshell.activeRepoId", "repoA");
      localStorageMock.setItem(
        "codeshell.view",
        JSON.stringify({ viewMode: "chat", sidebarCollapsed: true, inspectorCollapsed: false }),
      );
      const bridge = window.codeshell as unknown as Record<string, unknown>;
      bridge.getSettings = async () => user;
      bridge.getConfigurationSettings = async () => project;
      await renderApp();
    }

    test("the composer inherits visible text connections when a project adds an image model", async () => {
      const bridge = window.codeshell as unknown as Record<string, unknown>;
      bridge.getModelCatalog = async () => [
        { id: "fixture-provider", displayName: "Fixture", modelPresets: [] },
      ];
      await openDraft(
        {
          defaults: { text: "user-default" },
          modelConnections: ["user-default", "hidden"].map((id) => ({
            id,
            catalogId: "fixture-provider",
            tag: "text",
            model: id,
          })),
        },
        {
          modelConnections: [
            { id: "image", catalogId: "fixture-provider", tag: "image", model: "image" },
          ],
          hiddenModelConnectionIds: ["hidden"],
        },
      );
      const keys = chatProps!.modelOptions!.map((option) => option.key);
      expect(keys).toContain("user-default");
      expect(keys).not.toContain("hidden");
      expect(keys).not.toContain("image");
    });

    test("shows the default, and sends only a level the user picked", async () => {
      await openDraft({}, { permissions: { defaultMode: "bypassPermissions" } });
      expect(chatProps!.permissionMode).toBe("bypass");
      await chatProps!.onSend("left at the default");
      expect(runCalls.map(({ opts }) => "permissionMode" in opts)).toEqual([false]);
    });

    test("sends a picked level even when it is also the default", async () => {
      await openDraft({ permissions: { defaultMode: "default" } }, {});
      expect(chatProps!.permissionMode).toBe("default");
      await act(async () => {
        chatProps!.onPermissionChange("default");
        await hostAnswers();
      });
      await chatProps!.onSend("picked by hand");
      expect(runCalls.map(({ opts }) => opts.permissionMode)).toEqual(["default"]);
    });

    test("shows the layer the Host takes the default from", async () => {
      await openDraft({ permissionMode: "bypass" }, { permissions: { defaultMode: "plan" } });
      expect(chatProps!.permissionMode).toBe("plan");
    });
  });
  describe("a bound digital-human Session's effort", () => {
    const sessionId = "continued";
    const highWriter = {
      name: "writer",
      label: "Writer",
      active: true,
      runtime: { id: "native", model: "writer-model", effort: "high" },
    };

    async function renderBound(
      row: Record<string, unknown>,
      listProfiles: (() => Promise<unknown[]>) | undefined,
    ): Promise<void> {
      const summary = {
        id: sessionId,
        engineSessionId: sessionId,
        title: "Bound",
        createdAt: 1,
        updatedAt: 1,
        ...row,
      };
      localStorageMock.setItem("codeshell.activeRepoId", "repoA");
      localStorageMock.setItem(
        "codeshell.view",
        JSON.stringify({ viewMode: "chat", sidebarCollapsed: true, inspectorCollapsed: false }),
      );
      seedDirectory("repoA", { activeSessionId: sessionId, sessions: [summary] });
      const bridge = window.codeshell as unknown as Record<string, unknown>;
      bridge.getModelCatalog = async () => [
        { id: "fixture-provider", displayName: "Fixture", modelPresets: [] },
      ];
      bridge.getConfigurationSettings = async () => ({
        defaults: { text: "project-default" },
        modelConnections: ["project-default", "writer-model"].map((id) => ({
          id,
          catalogId: "fixture-provider",
          tag: "text",
          model: id,
        })),
      });
      bridge.getSessionWorkspaceAuthority = async () => ({
        sessionId,
        projectId: "repoA",
        mainRoot: "/tmp/repo-a",
        workspace: { root: "/tmp/repo-a", kind: "main" },
        mainRootId: "root-a",
        rootStatus: "ok",
      });
      model = "writer-model";
      if (listProfiles) bridge.listProfiles = listProfiles;
      await renderApp();
      // Past the navigation debounce that gates secondary reads.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 245));
        await hostAnswers();
      });
      expect(chatProps!.sendBucket).toBe(bucketKey("repoA", sessionId));
    }

    async function sendNow(text: string): Promise<unknown> {
      let sent: unknown;
      await act(async () => {
        sent = await chatProps!.onSend(text);
        await hostAnswers();
      });
      return sent;
    }

    test("waits for the list with the draft kept, then sends the same model with its effort", async () => {
      let accept!: (value: unknown[]) => void;
      const list = new Promise<unknown[]>((resolve) => (accept = resolve));
      await renderBound({ modelSource: "profile" }, () => list);
      expect(chatProps!.activeModelKey).toBe("writer-model");
      expect(chatProps!.sessionModelError).toBeTruthy();
      expect(await sendNow("too early")).toBe(false);
      expect(runCalls).toHaveLength(0);
      await act(async () => {
        accept([highWriter]);
        await hostAnswers();
      });
      expect(chatProps!.sessionModelError).toBeUndefined();
      await sendNow("after load");
      expect(runCalls.map(({ text, opts }) => [text, opts.model, opts.effort])).toEqual([
        ["after load", "writer-model", "high"],
      ]);
    });

    test("a failed read sends nothing; reopening the model picker recovers the effort", async () => {
      let calls = 0;
      await renderBound({ modelSource: "profile" }, async () => {
        if (++calls === 1) throw new Error("simulated failure");
        return [highWriter];
      });
      expect(chatProps!.sessionModelError).toBeTruthy();
      expect(await sendNow("after failure")).toBe(false);
      expect(runCalls).toHaveLength(0);
      await act(async () => {
        chatProps!.onModelPickerOpenChange!(true);
        await hostAnswers();
      });
      expect(calls).toBe(2);
      await sendNow("after retry");
      expect(runCalls.map(({ text, opts }) => [text, opts.model, opts.effort])).toEqual([
        ["after retry", "writer-model", "high"],
      ]);
    });

    for (const [label, row, listProfiles] of [
      [
        "a manually chosen source",
        { modelSource: "session" },
        () => new Promise<unknown[]>(() => {}),
      ],
      ["a legacy row without a source", {}, () => new Promise<unknown[]>(() => {})],
      ["a host without the profile list", { modelSource: "profile" }, undefined],
    ] as const) {
      test(`${label} sends at once without a profile effort`, async () => {
        await renderBound(row, listProfiles);
        await sendNow("now");
        expect(runCalls.map(({ opts }) => [opts.model, opts.effort])).toEqual([
          ["writer-model", undefined],
        ]);
      });
    }
  });
});
