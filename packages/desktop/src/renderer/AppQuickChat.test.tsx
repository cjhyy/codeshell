import { externalRuntimeModelEntries } from "../main/__fixtures__/external-runtime-models.js";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ApprovalRequestEnvelope, ApprovalResolvedEnvelope, InputAttachmentMeta } from "../preload/types";
import type { Message } from "./types";
import { resetExternalRuntimeSessions } from "./externalRuntimeRun";
import { stubPetSpriteAssets } from "./test-utils/stubPetSpriteAssets";
import { ensureMiniDom, flushMicrotasks } from "./test-utils/renderHook";
import { I18nProvider } from "./i18n/I18nProvider";
import type { PermissionMode } from "./chat/PermissionPill";
import type { ModelOption } from "./chat/ModelPill";
import type { SessionIndex } from "./transcripts";
import {
  __resetProjectSnapshotForTest,
  loadProjects,
  saveProjects,
  type TrackedProject,
} from "./projects";
import { compactSidebarSessions, sortSidebarSessions } from "./sidebarSessionVisibility";
import {
  type ExternalRuntimeModelEntry,
  type ExternalRuntimeModelKind,
} from "../shared/external-runtime-models";

interface QuickChatPanelProps {
  sessionId: string;
  creationNonce: string;
  messages: Message[];
  busy: boolean;
  creationStatus: "creating" | "ready" | "error";
  contextMode: "full" | "blank";
  sourceTitle?: string;
  copiedEventCount?: number;
  draft: string;
  attachments: unknown[];
  permissionMode: PermissionMode;
  modelOptions: ModelOption[];
  activeModelKey: string | null;
  onPermissionChange: (mode: PermissionMode) => void;
  onModelChange: (option: ModelOption) => void;
  onDraftChange: (next: React.SetStateAction<string>) => void;
  onAttachmentsChange: (next: React.SetStateAction<unknown[]>) => void;
  onSend: (
    text: string,
    opts?: { attachments?: Array<Record<string, unknown>>; displayText?: string },
  ) => void;
  onStop: () => void;
  onRetry: () => void;
  onUseBlank: () => void;
  onAskUserAnswer?: (
    requestId: string,
    answer: string,
    skip?: boolean,
    origin?: { bucket?: string; engineSessionId?: string },
  ) => void | Promise<void>;
  pendingApproval?: ApprovalRequestEnvelope | null;
  onApprovalDecide?: (decision: "approve" | "deny", reason?: string) => void;
}

interface ChatProps {
  variant?: "main" | "quickChat";
  messages: Message[];
  awaitingHydration?: boolean;
  sendBucket?: string;
  busy: boolean;
  draft: string;
  permissionMode: PermissionMode | null;
  activeModelKey: string | null;
  goalEnabled: boolean;
  onGoalToggle: (enabled: boolean) => void;
  modelOptions: ModelOption[];
  onModelPickerOpenChange?: (open: boolean) => void;
  onPermissionChange: (mode: PermissionMode) => void;
  onModelChange: (option: ModelOption, signal: AbortSignal) => void | boolean | Promise<void | boolean>;
  onDraftChange: (text: string) => void;
  onSend: (
    text: string,
    opts?: { bucket?: string; suppressGoal?: boolean },
  ) => Promise<void> | void;
  onAskUserAnswer?: (
    requestId: string,
    answer: string,
    skip?: boolean,
    origin?: { bucket?: string; engineSessionId?: string },
  ) => void | Promise<void>;
  pendingApproval?: ApprovalRequestEnvelope | null;
  onApprovalDecide?: (decision: "approve" | "deny", reason?: string) => void;
}

interface SidebarProps {
  sessions: Record<string, SessionIndex>;
  activeSessionId: string | null;
  collapsedProjects: Set<string>;
  onNewConversation: () => void;
  onNewConversationForProject: (projectId: string | null) => void;
  onToggleProject: (projectId: string) => void;
  onSelectSession: (repoId: string | null, sessionId: string) => void;
}

interface PanelAreaProps {
  bucket: string;
  projectPath?: string | null;
  engineSessionId?: string | null;
  busy?: boolean;
  tabs: Array<{ id: string; kind: string }>;
  setTabs: React.Dispatch<React.SetStateAction<Array<{ id: string; kind: string }>>>;
  setActiveId: React.Dispatch<React.SetStateAction<string | null>>;
  builtinPanelAppHost?: {
    getService(appId: string):
      | {
          ensure(context: Record<string, unknown>): void;
          release(context: Record<string, unknown>): void;
          render(context: Record<string, unknown>): React.ReactNode;
        }
      | undefined;
  };
}

let chatProps: ChatProps | null = null;
const orchardPresentation: ExternalRuntimeModelEntry = {
  key: "external-runtime/codex-app-server/orchard/orchard-spark",
  label: "Orchard",
  provider: "orchard",
  kind: "codex",
  maxContextTokens: 100_000,
  presentationRevision: "fixture-orchard-approval",
};

function selectMainModel(option: ModelOption, signal = new AbortController().signal) {
  return chatProps?.onModelChange(
    option.key === orchardPresentation.key ? orchardPresentation : option,
    signal,
  );
}

let topBarProps: Record<string, any> | null = null;
let sidebarProps: SidebarProps | null = null;
const quickChatProps = new Map<string, QuickChatPanelProps>();
const panelAreaProps = new Map<string, PanelAreaProps>();
const panelMountCounts = new Map<string, number>();
const panelUnmountCounts = new Map<string, number>();
const QUICK_CHAT_PANEL_APP_ID = "codeshell.panel-app.quick-chat";

function MockQuickChatPanelLifecycle({
  panel,
  tab,
}: {
  panel: PanelAreaProps;
  tab: { id: string; kind: string };
}) {
  const service = panel.builtinPanelAppHost?.getService(QUICK_CHAT_PANEL_APP_ID);
  const serviceRef = React.useRef(service);
  serviceRef.current = service;
  const context = {
    panelId: "quick-chat",
    tabId: tab.id,
    bucket: panel.bucket,
    cwd: panel.projectPath ?? null,
    engineSessionId: panel.engineSessionId ?? null,
    busy: panel.busy ?? false,
    visible: true,
    foregroundVisible: true,
  };

  React.useEffect(() => {
    serviceRef.current?.ensure(context);
    return () => serviceRef.current?.release(context);
  }, [panel.bucket, panel.projectPath, tab.id, Boolean(service)]);

  return service?.render(context) ?? null;
}

mock.module("./ChatView", () => ({
  ChatView(props: ChatProps) {
    chatProps = props;
    const variant = props.variant ?? "main";
    return (
      <div data-testid="chat" data-chat-variant={variant}>
        <span data-composer-control="model" />
        <span data-composer-control="voice" />
        <span data-composer-control="permission">
          当前对话权限：
          {props.permissionMode === "plan"
            ? "计划模式"
            : props.permissionMode === "bypass"
              ? "完全访问权限"
              : "默认权限"}
        </span>
        {variant === "main" && <span data-composer-control="goal" />}
        {variant === "main" && <span data-composer-control="context-usage" />}
      </div>
    );
  },
}));

mock.module("./panels/QuickChatPanel", () => ({
  QuickChatPanel(props: QuickChatPanelProps) {
    quickChatProps.set(props.sessionId, props);
    React.useEffect(
      () => () => {
        quickChatProps.delete(props.sessionId);
      },
      [props.sessionId],
    );
    return <div data-session-id={props.sessionId} />;
  },
}));

mock.module("./panels/PanelArea", () => ({
  PanelArea(props: PanelAreaProps) {
    React.useEffect(() => {
      panelMountCounts.set(props.bucket, (panelMountCounts.get(props.bucket) ?? 0) + 1);
      return () => {
        panelUnmountCounts.set(props.bucket, (panelUnmountCounts.get(props.bucket) ?? 0) + 1);
      };
    }, [props.bucket]);
    panelAreaProps.set(props.bucket, props);
    return (
      <div data-bucket={props.bucket}>
        {props.tabs
          .filter((tab) => tab.kind === "quickChat")
          .map((tab) => (
            <MockQuickChatPanelLifecycle key={tab.id} panel={props} tab={tab} />
          ))}
      </div>
    );
  },
}));

mock.module("./app/AppSidebar", () => ({
  Sidebar(props: SidebarProps) {
    sidebarProps = props;
    return <div data-testid="sidebar" />;
  },
}));
mock.module("./workspace-trust/TrustGate", () => ({ TrustGate: () => null }));
mock.module("./shell/SearchBar", () => ({ SearchBar: () => <div data-testid="search" /> }));
mock.module("./shell/CommandPalette", () => ({
  CommandPalette: () => <div data-testid="palette" />,
  buildCommands: () => [],
}));
mock.module("./shell/SessionSearchModal", () => ({
  SessionSearchModal: () => <div data-testid="session-search" />,
}));
mock.module("./app/useAppPetSprite", () => ({ usePetSprite: () => "dog.png" }));
// petSprite.ts imports its sprites as modules. Vite resolves those through a
// loader; the test runtime parses them as JavaScript and throws before any
// test runs. Stub the asset files rather than petSprite itself, so this suite
// does not hand a stubbed module to petSprite's own tests.
stubPetSpriteAssets();

// AppCompactSession's suite stubs "./TopBar" with an empty div for the whole
// process, and re-registering the real module does not help once another file
// has evaluated App — App keeps the binding it resolved then. Rather than race
// the registry, own the stub here and expose the one control this suite drives,
// so the test no longer depends on which file loaded TopBar first.
mock.module("./TopBar", () => ({
  TopBar: (props: Record<string, any>) => {
    topBarProps = props;
    return (
      <div data-testid="topbar">
        {props.panelAvailable === true && (
          <button type="button" data-panel-action="toggle" onClick={props.onTogglePanel} />
        )}
      </div>
    );
  },
}));

const { App } = await import("./App");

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

function reactPropsOf(node: unknown): Record<string, any> {
  const current = node as Record<string, any>;
  const key = Object.keys(current).find((name) => name.startsWith("__reactProps$"));
  return key ? current[key] : {};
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

const localStorageMock = new MemoryLocalStorage();
const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

let root: Root | null = null;
let previousProjects: TrackedProject[] | null = null;
let container: HTMLElement | null = null;
const streamListeners = new Set<(env: any) => void>();
let approvalListener: ((env: ApprovalRequestEnvelope) => void) | null = null;
let approvalResolvedListener: ((env: ApprovalResolvedEnvelope) => void) | null = null;
let lifecycleListener:
  | ((env: { type: "restarted" | "gave_up" | "exited"; code?: number }) => void)
  | null = null;
let listDiskSessionsCalls = 0;
let deleteSessionCalls: string[] = [];
let cleanupQuickChatSessionCalls: string[] = [];
let claimQuickChatSessionCalls: string[] = [];
let activeQuickChatClaims = new Map<string, string>();
let cancelCalls: Array<string | undefined> = [];
let approveCalls: unknown[][] = [];
let badgeCounts: number[] = [];
let waitingTakeovers: unknown[] = [];
let waitingPanels: unknown[] = [];
let takeoversChanged: (() => void) | null = null;
let forkSessionCalls: Array<Record<string, unknown>> = [];
let getSessionTranscriptCalls: string[] = [];
let runCalls: Array<{ prompt: string; opts: Record<string, unknown> }> = [];
let markAttachmentsSentCalls: Array<Record<string, unknown>> = [];
let browserSessionRegistrations: Array<Record<string, unknown>> = [];
let configureCalls: Array<Record<string, unknown>> = [];
let externalRuntimeStopCalls: string[] = [];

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

function seedApp(options: {
  withNormalSession: boolean;
  withSecondSession?: boolean;
  withSecondProject?: boolean;
  panelTabs: Array<{ id: string; kind: string }>;
  sidebarCollapsed?: boolean;
  startInDraft?: boolean;
  savedTranscript?: Record<string, unknown>;
  modelOverrides?: Record<string, string>;
}): string {
  const hasActiveSession = options.withNormalSession && !options.startInDraft;
  const bucket = hasActiveSession ? "repoA::session-a" : "repoA::_none_";
  previousProjects ??= loadProjects();
  __resetProjectSnapshotForTest();
  // App initializes from Main's V2 projection; the legacy localStorage entry
  // below alone would make isolated tests wait for an unrelated migration.
  saveProjects([
    {
      id: "repoA",
      name: "Repo A",
      path: "/tmp/repo-a",
      roots: [{ id: "root-a", path: "/tmp/repo-a", name: "Repo A", addedAt: 1 }],
      primaryRootId: "root-a",
      addedAt: 1,
    },
    ...(options.withSecondProject
      ? [
          {
            id: "repoB",
            name: "Repo B",
            path: "/tmp/repo-b",
            roots: [{ id: "root-b", path: "/tmp/repo-b", name: "Repo B", addedAt: 1 }],
            primaryRootId: "root-b",
            addedAt: 1,
          },
        ]
      : []),
  ]);
  if (options.withSecondProject) {
    localStorageMock.setItem(
      "codeshell.sessionIndex.repoB",
      JSON.stringify({
        activeSessionId: "session-c",
        sessions: [
          {
            id: "session-c",
            engineSessionId: "engine-c",
            title: "Session C",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    );
    localStorageMock.setItem(
      "codeshell.panelState.repoB::session-c",
      JSON.stringify({
        open: true,
        tabs: [{ id: "browser-c", kind: "browser" }],
        activeId: "browser-c",
      }),
    );
  }
  localStorageMock.setItem(
    "codeshell.repos",
    JSON.stringify([{ id: "repoA", name: "Repo A", path: "/tmp/repo-a", addedAt: 1 }]),
  );
  localStorageMock.setItem("codeshell.activeRepoId", "repoA");
  localStorageMock.setItem(
    "codeshell.view",
    JSON.stringify({
      viewMode: "chat",
      sidebarCollapsed: options.sidebarCollapsed ?? true,
      inspectorCollapsed: false,
    }),
  );
  localStorageMock.setItem(
    "codeshell.sessionIndex.repoA",
    JSON.stringify({
      activeSessionId: hasActiveSession ? "session-a" : null,
      sessions: options.withNormalSession
        ? [
            {
              id: "session-a",
              engineSessionId: "engine-a",
              title: "Session A",
              createdAt: 1,
              updatedAt: 2,
            },
            ...(options.withSecondSession
              ? [
                  {
                    id: "session-b",
                    engineSessionId: "engine-b",
                    title: "Session B",
                    createdAt: 1,
                    updatedAt: 1,
                  },
                ]
              : []),
          ]
        : [],
    }),
  );
  localStorageMock.setItem(
    `codeshell.panelState.${bucket}`,
    JSON.stringify({
      open: true,
      tabs: options.panelTabs,
      activeId: options.panelTabs[0]?.id ?? null,
    }),
  );
  if (hasActiveSession && options.savedTranscript) {
    localStorageMock.setItem(
      "codeshell.transcript.repoA.session-a",
      JSON.stringify(options.savedTranscript),
    );
  }
  if (options.modelOverrides) {
    localStorageMock.setItem("codeshell.overrides.model", JSON.stringify(options.modelOverrides));
  }
  return bucket;
}

function installCodeshellStub(
  listDiskSessions: (opts?: { sessionId?: string }) => Promise<any>,
  forkSession: (params: Record<string, unknown>) => Promise<any>,
  getSessionTranscript: (sessionId: string) => Promise<any> = async () => [],
  subscribeSession: (sessionId: string, sinceSeq?: number) => Promise<any> = async () => ({
    events: [],
    nextSeq: 1,
  }),
  goalGet: (sessionId: string) => Promise<any> = async () => ({ ok: true, goal: null }),
  getSettings: () => Promise<Record<string, unknown>> = async () => ({}),
  externalRuntimeKinds: string[] = [],
  modelCatalog: Array<Record<string, unknown>> = [],
  externalRuntimeModels?: () => Promise<ExternalRuntimeModelEntry[]>,
): void {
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
  (window as unknown as { innerWidth: number }).innerWidth = 1200;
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
    configure: async (payload: Record<string, unknown>) => {
      configureCalls.push(payload);
    },
    externalRuntime: {
      available: async () => externalRuntimeKinds,
      models:
        externalRuntimeModels ??
        (async () =>
          externalRuntimeModelEntries(externalRuntimeKinds as ExternalRuntimeModelKind[])),
      modelInfo: async (key: string) => key === orchardPresentation.key ? orchardPresentation : undefined,
      stop: async (sessionId: string) => {
        externalRuntimeStopCalls.push(sessionId);
      },
      // Must return an unsubscribe fn: useRunController registers this in an
      // effect, and React calls the return value on cleanup.
      onSessionState: (_cb: (payload: { sessionId: string; active: boolean }) => void) => () => {},
    },
    markAttachmentsSent: async (payload: Record<string, unknown>) => {
      markAttachmentsSentCalls.push(payload);
      return { ok: true };
    },
    registerBrowserSessionBucket: (payload: Record<string, unknown>) => {
      browserSessionRegistrations.push(payload);
    },
    setGitPrefs: async () => undefined,
    getProjectGitStatus: async () => ({ branch: "main", entries: [], clean: true }),
    getSessionGitStatus: async () => ({ branch: "main", entries: [], clean: true }),
    getProjectGitBranches: async () => ({ isRepo: true, current: "main", branches: ["main"] }),
    getSessionWorkspaceAuthority: async () => ({
      workspace: { root: "/tmp/repo-a", kind: "main" },
      projectId: "repoA",
      mainRootId: "root-a",
      mainRoot: "/tmp/repo-a",
      mainRootName: "Repo A",
      rootStatus: "ok",
    }),
    getSessionWorkspace: async () => ({ root: "/tmp/repo-a", kind: "main" }),
    listSessionWorktrees: async () => ({
      current: { root: "/tmp/repo-a", kind: "main" },
      mainRoot: "/tmp/repo-a",
      worktrees: [{ path: "/tmp/repo-a", branch: "main", head: "abc123", isMain: true }],
    }),
    getSessionWorktreeDiff: async () => ({
      changedFiles: 0,
      aheadCommits: 0,
      hasUncommittedChanges: false,
    }),
    getSessionTranscript: async (sessionId: string) => {
      getSessionTranscriptCalls.push(sessionId);
      return getSessionTranscript(sessionId);
    },
    subscribeSession,
    goalGet,
    listRuns: async () => [],
    listDiskSessions: async (opts) => {
      listDiskSessionsCalls += 1;
      return listDiskSessions(opts);
    },
    deleteSession: async (sessionId: string) => {
      deleteSessionCalls.push(sessionId);
    },
    claimQuickChatSession: async (sessionId: string, claimId: string) => {
      claimQuickChatSessionCalls.push(sessionId);
      activeQuickChatClaims.set(sessionId, claimId);
    },
    isQuickChatClaimActive: async (sessionId: string, claimId: string) => {
      return activeQuickChatClaims.get(sessionId) === claimId;
    },
    forkSession: async (params: Record<string, unknown>) => {
      forkSessionCalls.push(params);
      return forkSession(params);
    },
    cleanupQuickChatSession: async (sessionId: string, claimId: string) => {
      cleanupQuickChatSessionCalls.push(sessionId);
      if (activeQuickChatClaims.get(sessionId) === claimId) {
        activeQuickChatClaims.delete(sessionId);
      }
      return { deleted: true };
    },
    cancel: async (sessionId?: string) => {
      cancelCalls.push(sessionId);
    },
    approve: async (...args: unknown[]) => {
      approveCalls.push(args);
    },
    run: async (prompt: string, opts: Record<string, unknown>) => {
      runCalls.push({ prompt, opts });
      return new Promise(() => undefined);
    },
    onStreamEvent: (listener: (env: any) => void) => {
      streamListeners.add(listener);
      return () => streamListeners.delete(listener);
    },
    onAutomationSession: () => unsubscribe,
    onMobileSession: () => unsubscribe,
    onApprovalRequest: (listener: (env: ApprovalRequestEnvelope) => void) => {
      approvalListener = listener;
      return unsubscribe;
    },
    onApprovalResolved: (listener: (env: ApprovalResolvedEnvelope) => void) => {
      approvalResolvedListener = listener;
      return () => {
        approvalResolvedListener = null;
      };
    },
    onMobileSessionSettings: () => unsubscribe,
    onStatus: () => unsubscribe,
    onAgentLifecycle: (listener: typeof lifecycleListener) => {
      lifecycleListener = listener;
      return unsubscribe;
    },
    onWorktreeCleanupSkipped: () => unsubscribe,
    onBrowserAnchorFromPopout: () => unsubscribe,
    onBrowserAnchorRemoveFromPopout: () => unsubscribe,
    onBrowserAnchorUpdateFromPopout: () => unsubscribe,
    syncBrowserAnchors: () => undefined,
    onMenuEvent: () => unsubscribe,
    getSettings,
    getConfigurationSettings: async () => getSettings(),
    updateSettings: async () => undefined,
    updateConfigurationSettings: async () => undefined,
    getModelCatalog: async () => modelCatalog,
    resolveModelMeta: async () => [],
    setBadgeCount: async (count: number) => {
      badgeCounts.push(count);
    },
    pendingNotices: {
      browserTakeovers: async () => waitingTakeovers,
      panelConfirmations: async () => waitingPanels,
      revealPanelConfirmation: async () => true,
      onChanged: (listener: () => void) => {
        takeoversChanged = listener;
        return () => {
          if (takeoversChanged === listener) takeoversChanged = null;
        };
      },
    },
    notify: async () => undefined,
    compactSession: async () => undefined,
  };
}

async function flushApp(waitMs = 0): Promise<void> {
  await act(async () => {
    await flushMicrotasks();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    await flushMicrotasks();
  });
}

async function mountApp(options: {
  withNormalSession: boolean;
  withSecondSession?: boolean;
  withSecondProject?: boolean;
  panelTabs: Array<{ id: string; kind: string }>;
  sidebarCollapsed?: boolean;
  startInDraft?: boolean;
  savedTranscript?: Record<string, unknown>;
  modelOverrides?: Record<string, string>;
  persistedModel?: { provider: string; model?: string; modelConnectionId?: string };
  listDiskSessions?: (opts?: { sessionId?: string }) => Promise<any>;
  forkSession?: (params: Record<string, unknown>) => Promise<any>;
  getSessionTranscript?: (sessionId: string) => Promise<any>;
  subscribeSession?: (sessionId: string, sinceSeq?: number) => Promise<any>;
  goalGet?: (sessionId: string) => Promise<any>;
  settings?: Record<string, unknown>;
  projectSettings?: Record<string, unknown>;
  externalRuntimeKinds?: string[];
  modelCatalog?: Array<Record<string, unknown>>;
  externalRuntimeModels?: () => Promise<ExternalRuntimeModelEntry[]>;
}): Promise<string> {
  ensureMiniDom();
  Object.defineProperty(globalThis, "localStorage", {
    value: localStorageMock,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, "localStorage", {
    value: localStorageMock,
    configurable: true,
    writable: true,
  });
  const bucket = seedApp(options);
  installCodeshellStub(
    options.listDiskSessions ??
      (async (opts) => ({
        sessions: opts?.sessionId
          ? [{
              id: opts.sessionId,
              ...(options.persistedModel ?? { provider: "openai", modelConnectionId: "default-model" }),
            }]
          : [],
        nextCursor: null,
      })),
    options.forkSession ??
      (async (params) => ({
        sessionId: params.targetSessionId,
        mode: "full",
        forkedFrom: {
          sessionId: params.sourceSessionId,
          mode: "full",
          sourceEventCount: 0,
          createdAt: 1,
        },
        workspace: { root: "/tmp/repo-a", kind: "main" },
        copiedEventCount: 0,
      })),
    options.getSessionTranscript,
    options.subscribeSession,
    options.goalGet,
    async () => options.settings ?? {},
    options.externalRuntimeKinds,
    options.modelCatalog,
    options.externalRuntimeModels,
  );
  if (options.projectSettings) {
    window.codeshell.getConfigurationSettings = async () => options.projectSettings!;
  }
  if (options.withSecondProject) {
    const list = window.codeshell.projectRegistry.list;
    window.codeshell.projectRegistry.list = async () => [
      ...(await list()),
      {
        id: "repoB",
        name: "Repo B",
        primaryRootId: "root-b",
        roots: [{ id: "root-b", path: "/tmp/repo-b", name: "Repo B", addedAt: 1 }],
        createdAt: 1,
        updatedAt: 1,
        lastOpenedAt: 1,
        revision: 1,
      },
    ];
  }
  // These lifecycle tests start from a mounted dock. Resolve its lazy module
  // before rendering so project navigation cannot race a cold module load.
  await import("./app/SessionPanelDock");
  container = document.createElement("div");
  root = createRoot(container);
  await act(async () => {
    // Match the real desktop root: the provider keeps t stable across renders,
    // so unrelated UI updates do not tear down in-flight IPC subscriptions.
    root?.render(
      <I18nProvider>
        <App />
      </I18nProvider>,
    );
    await flushMicrotasks();
  });
  await flushApp();
  return bucket;
}

function currentQuickPanels(): QuickChatPanelProps[] {
  return Array.from(quickChatProps.values());
}

function emitStream(sessionId: string, event: Record<string, unknown>): void {
  if (streamListeners.size === 0) throw new Error("stream listener was not registered");
  for (const listener of [...streamListeners]) listener({ sessionId, event });
}

function emitApproval(env: ApprovalRequestEnvelope): void {
  if (!approvalListener) throw new Error("approval listener was not registered");
  approvalListener(env);
}

function emitLifecycle(env: { type: "restarted" | "gave_up" | "exited"; code?: number }): void {
  if (!lifecycleListener) throw new Error("lifecycle listener was not registered");
  lifecycleListener(env);
}

function approvalEnvelope(
  sessionId: string,
  requestId: string,
  toolName = "Bash",
): ApprovalRequestEnvelope {
  return {
    sessionId,
    requestId,
    request: {
      toolName,
      args:
        toolName === "__ask_user__"
          ? { question: `question-${requestId}`, optionsOnly: false }
          : { command: `echo ${requestId}` },
      description: `request-${requestId}`,
    },
  } as ApprovalRequestEnvelope;
}

afterAll(() => {
  mock.restore();
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
      await flushMicrotasks();
    });
  }
  root = null;
  container = null;
  streamListeners.clear();
  approvalListener = null;
  approvalResolvedListener = null;
  lifecycleListener = null;
  listDiskSessionsCalls = 0;
  deleteSessionCalls = [];
  cleanupQuickChatSessionCalls = [];
  claimQuickChatSessionCalls = [];
  activeQuickChatClaims = new Map();
  cancelCalls = [];
  approveCalls = [];
  badgeCounts = [];
  waitingTakeovers = [];
  waitingPanels = [];
  takeoversChanged = null;
  forkSessionCalls = [];
  getSessionTranscriptCalls = [];
  runCalls = [];
  markAttachmentsSentCalls = [];
  browserSessionRegistrations = [];
  configureCalls = [];
  externalRuntimeStopCalls = [];
  resetExternalRuntimeSessions();
  chatProps = null;
  topBarProps = null;
  sidebarProps = null;
  quickChatProps.clear();
  panelAreaProps.clear();
  panelMountCounts.clear();
  panelUnmountCounts.clear();
  __resetProjectSnapshotForTest();
  if (previousProjects) saveProjects(previousProjects);
  previousProjects = null;
  localStorageMock.clear();
  restoreGlobalProperty("localStorage", originalLocalStorageDescriptor);
  restoreGlobalProperty("window", originalWindowDescriptor);
});

describe("App quick-chat integration", () => {
  test("retains the prior project dock while the next runtime resolves without admitting its saved panels", async () => {
    const ownerBucket = await mountApp({
      withNormalSession: true,
      withSecondProject: true,
      sidebarCollapsed: false,
      panelTabs: [{ id: "browser-a", kind: "browser" }],
    });
    expect(panelMountCounts.get(ownerBucket)).toBe(1);
    let resolveSelection!: (value: { localProjectId: string; bindingId: null }) => void;
    const pendingSelection = new Promise<{ localProjectId: string; bindingId: null }>((resolve) => {
      resolveSelection = resolve;
    });
    window.codeshell.cloudEnvironment.getSelection = (projectId: string) =>
      projectId === "repoB"
        ? pendingSelection
        : Promise.resolve({ localProjectId: projectId, bindingId: null });
    await act(async () => {
      sidebarProps!.onSelectSession("repoB", "session-c");
      await flushMicrotasks();
    });
    await flushApp();
    expect(panelUnmountCounts.get(ownerBucket) ?? 0).toBe(0);
    expect(panelMountCounts.get(ownerBucket)).toBe(1);
    expect(panelAreaProps.get(ownerBucket)?.hidden).toBe(true);
    expect(panelMountCounts.has("repoB::session-c")).toBe(false);
    await act(async () => {
      resolveSelection({ localProjectId: "repoB", bindingId: null });
      await flushMicrotasks();
    });
    await flushApp();
    expect(panelMountCounts.get("repoB::session-c")).toBe(1);
    await act(async () => {
      sidebarProps!.onSelectSession("repoA", "session-a");
      await flushMicrotasks();
    });
    await flushApp();
    expect(panelUnmountCounts.get(ownerBucket) ?? 0).toBe(0);
    expect(panelMountCounts.get(ownerBucket)).toBe(1);
    expect(panelAreaProps.get(ownerBucket)?.hidden).toBe(false);
  });

  test("retains an existing browser dock across a same-project session round trip", async () => {
    const ownerBucket = await mountApp({
      withNormalSession: true,
      withSecondSession: true,
      sidebarCollapsed: false,
      panelTabs: [{ id: "browser-a", kind: "browser" }],
    });
    expect(panelMountCounts.get(ownerBucket)).toBe(1);
    await act(async () => {
      await sidebarProps!.onSelectSession("repoA", "session-b");
      await flushMicrotasks();
    });
    await flushApp();
    expect(panelUnmountCounts.get(ownerBucket) ?? 0).toBe(0);
    expect(panelMountCounts.get(ownerBucket)).toBe(1);
    await act(async () => {
      await sidebarProps!.onSelectSession("repoA", "session-a");
      await flushMicrotasks();
    });
    await flushApp();
    expect(panelUnmountCounts.get(ownerBucket) ?? 0).toBe(0);
    expect(panelMountCounts.get(ownerBucket)).toBe(1);
    expect(panelAreaProps.get(ownerBucket)?.tabs).toEqual([{ id: "browser-a", kind: "browser" }]);
  });

  test("forwards a failed workspace lookup and retry to the visible desktop header", async () => {
    await mountApp({ withNormalSession: true, panelTabs: [] });
    expect(topBarProps?.sessionId).toBe("engine-a");
    expect(topBarProps?.projectPath).toBe("/tmp/repo-a");
    const original = window.codeshell.getSessionWorkspaceAuthority;
    const calls: string[] = [];
    window.codeshell.getSessionWorkspaceAuthority = async (id) => {
      calls.push(id);
      if (calls.length === 1) throw new Error("authority offline");
      return original(id);
    };
    await act(async () => {
      emitStream("engine-a", { type: "session_started", sessionId: "engine-a" });
      await flushMicrotasks();
    });
    expect(topBarProps?.projectPath).toBeNull();
    expect(topBarProps?.workspaceAuthority).toMatchObject({
      rootStatus: "unavailable",
      configurationAvailable: false,
      workspaceRoot: null,
    });
    expect(topBarProps?.onWorkspaceProfileChange).toBeUndefined();
    await act(async () => {
      await topBarProps!.workspaceAuthority.retryWorkspaceAuthority();
    });
    expect(calls).toEqual(["engine-a", "engine-a"]);
    expect(topBarProps?.projectPath).toBe("/tmp/repo-a");
  });

  test("new draft chats use the explicit external default and composer changes remain session-local", async () => {
    const settings = {
      sessionDefaults: { model: "codex/gpt-6.1-sol" },
      defaults: { text: "native-model" },
    };
    await mountApp({ withNormalSession: true, startInDraft: true, panelTabs: [], settings });
    expect(chatProps?.activeModelKey).toBe("codex/gpt-6.1-sol");
    await act(async () => {
      selectMainModel({
        key: "claude-code/sonnet",
        label: "Sonnet",
        provider: "claude-code",
      });
      await flushMicrotasks();
    });
    expect(chatProps?.activeModelKey).toBe("claude-code/sonnet");
    expect(settings.sessionDefaults.model).toBe("codex/gpt-6.1-sol");
    expect(settings.defaults.text).toBe("native-model");
    await act(async () => window.dispatchEvent(new Event("codeshell:settings-changed")));
    await flushApp();
    expect(chatProps?.activeModelKey).toBe("claude-code/sonnet");
    expect(configureCalls.some((call) => String(call.model ?? "").startsWith("codex/"))).toBe(
      false,
    );
  });

  test("saved per-session models take precedence over a changed new-chat default", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      modelOverrides: { "repoA::session-a": "claude-code/sonnet" },
      persistedModel: { provider: "claude-code", model: "claude-code/sonnet" },
      settings: {
        sessionDefaults: { model: "codex/gpt-6.1-sol" },
        defaults: { text: "native-model" },
      },
    });
    expect(chatProps?.activeModelKey).toBe("claude-code/sonnet");
  });

  test("clearing a project override preserves the user external default across settings refresh", async () => {
    await mountApp({
      withNormalSession: true,
      startInDraft: true,
      panelTabs: [],
      settings: {
        sessionDefaults: { model: "codex/gpt-6.1-sol" },
        defaults: { text: "native-model" },
      },
      projectSettings: { sessionDefaults: {}, defaults: { image: "image-only" } },
    });
    expect(chatProps?.activeModelKey).toBe("codex/gpt-6.1-sol");
    await act(async () => window.dispatchEvent(new Event("codeshell:settings-changed")));
    await flushApp();
    expect(chatProps?.activeModelKey).toBe("codex/gpt-6.1-sol");
  });

  test("loads native choices before runtime discovery and preserves selection when models refresh", async () => {
    let finishDiscovery!: (models: ExternalRuntimeModelEntry[]) => void;
    let requested = 0;
    let discoveredModels = new Promise<ExternalRuntimeModelEntry[]>((resolve) => {
      finishDiscovery = resolve;
    });
    const entries = externalRuntimeModelEntries(["codex"]);
    const oldModel = entries.find((entry) => entry.key === "codex/gpt-5.6-sol")!;
    const newModel = entries.find((entry) => entry.key === "codex/gpt-6-astra")!;
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      startInDraft: true,
      externalRuntimeModels: () => {
        requested++;
        return discoveredModels;
      },
      settings: {
        defaults: { text: oldModel.key },
        modelConnections: [
          { id: "native-model", tag: "text", catalogId: "native-provider", model: "native-1" },
        ],
      },
      modelCatalog: [
        {
          id: "native-provider",
          displayName: "Native Provider",
          modelPresets: [{ value: "native-1", label: "Native 1" }],
        },
      ],
    });

    expect(chatProps?.modelOptions.map((option) => option.key)).toEqual([
      "native-model",
      oldModel.key,
    ]);
    expect(chatProps?.activeModelKey).toBe(oldModel.key);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(requested).toBe(0);
    await act(async () => chatProps?.onModelPickerOpenChange?.(true));
    expect(requested).toBe(1);
    await act(async () => finishDiscovery([oldModel]));
    expect(chatProps?.modelOptions.map((option) => option.key)).toEqual([
      "native-model",
      oldModel.key,
    ]);

    discoveredModels = Promise.resolve([newModel, oldModel]);
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(chatProps?.modelOptions.map((option) => option.key)).toEqual([
      "native-model",
      newModel.key,
      oldModel.key,
    ]);
    expect(chatProps?.activeModelKey).toBe(oldModel.key);
    expect(localStorageMock.getItem("codeshell.overrides.model")).toBeNull();
  });

  test("does not rebind an external runtime session to the renderer browser bucket", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      modelOverrides: { "repoA::session-a": "codex/gpt-5.6-sol" },
      persistedModel: { provider: "codex", model: "codex/gpt-5.6-sol" },
    });

    expect(chatProps?.activeModelKey).toBe("codex/gpt-5.6-sol");
    expect(browserSessionRegistrations).toEqual([]);
  });

  test("migrates a saved 0.8.0 Codex model before rendering or sending", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      modelOverrides: { "repoA::session-a": "codex/gpt-5.1-codex-max" },
      persistedModel: { provider: "codex", model: "codex/gpt-5.1-codex-max" },
    });

    expect(chatProps?.activeModelKey).toBe("codex/gpt-5.6-sol");
    expect(JSON.parse(localStorageMock.getItem("codeshell.overrides.model") ?? "{}")).toEqual({
      "repoA::session-a": "codex/gpt-5.6-sol",
    });
  });

  test("switches external to native without configuring the worker with an external key", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      externalRuntimeKinds: ["codex"],
      modelOverrides: { "repoA::session-a": "codex/gpt-5.6-sol" },
      persistedModel: { provider: "codex", model: "codex/gpt-5.6-sol" },
    });
    if (!chatProps) throw new Error("main chat controls were not rendered");

    await act(async () => {
      selectMainModel({ key: "native-model", label: "Native", provider: "test" });
      await flushMicrotasks();
    });

    expect(externalRuntimeStopCalls).toEqual(["session-a"]);
    expect(configureCalls).toEqual([{ sessionId: "session-a", model: "native-model" }]);
    const index = JSON.parse(
      localStorageMock.getItem("codeshell.sessionIndex.repoA") ?? "null",
    ) as { sessions: Array<{ id: string; engineSessionId?: string }> };
    expect(index.sessions.find((session) => session.id === "session-a")?.engineSessionId).toBe(
      "session-a",
    );
  });

  test("selecting an external model does not send its key to native configure", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      externalRuntimeKinds: ["codex"],
      settings: { defaults: { text: "native-model" } },
    });
    if (!chatProps) throw new Error("main chat controls were not rendered");

    await act(async () => {
      selectMainModel({
        key: "codex/gpt-5.6-sol",
        label: "Codex",
        provider: "Codex",
      });
      await flushMicrotasks();
    });

    expect(configureCalls).toEqual([]);
    expect(externalRuntimeStopCalls).toEqual([]);
  });

  test("keeps a main-composer model change local to its session", async () => {
    await mountApp({
      withNormalSession: true,
      withSecondSession: true,
      panelTabs: [],
      sidebarCollapsed: false,
      settings: { defaults: { text: "default-model" } },
    });
    if (!chatProps || !sidebarProps) throw new Error("main chat controls were not rendered");
    expect(chatProps.activeModelKey).toBe("default-model");

    await act(async () => {
      selectMainModel({
        key: "session-a-model",
        label: "Session A model",
        provider: "test",
      });
      await flushMicrotasks();
    });
    expect(chatProps?.activeModelKey).toBe("session-a-model");

    await act(async () => {
      sidebarProps?.onSelectSession("repoA", "session-b");
      await flushMicrotasks();
    });
    await flushApp();

    expect(chatProps?.sendBucket).toBe("repoA::session-b");
    expect(chatProps?.activeModelKey).toBe("default-model");
    expect(JSON.parse(localStorageMock.getItem("codeshell.overrides.model") ?? "{}")).toEqual({
      "repoA::session-a": "session-a-model",
      "repoA::session-b": "default-model",
    });
  });

  test("moves same-tick composer callbacks to the draft bucket when starting a new conversation", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      sidebarCollapsed: false,
    });
    if (!chatProps || !sidebarProps) throw new Error("main chat controls were not rendered");
    const previousChat = chatProps;
    expect(previousChat.sendBucket).toBe("repoA::session-a");

    await act(async () => {
      sidebarProps?.onNewConversation();
      previousChat.onDraftChange("fresh draft");
      await flushMicrotasks();
    });

    expect(chatProps?.sendBucket).toBe("repoA::_none_");
    expect(chatProps?.draft).toBe("fresh draft");
  });

  test("materializes a draft when its panel is opened without sending a message", async () => {
    await mountApp({
      withNormalSession: true,
      startInDraft: true,
      panelTabs: [],
    });
    if (!chatProps) throw new Error("draft chat controls were not rendered");
    expect(chatProps.sendBucket).toBe("repoA::_none_");
    const panelButton = findElement(
      container,
      (node) => reactPropsOf(node)["data-panel-action"] === "toggle",
    );
    expect(panelButton).not.toBeNull();
    expect(runCalls).toEqual([]);

    await act(async () => {
      chatProps?.onDraftChange("keep this draft");
      reactPropsOf(panelButton).onClick();
      await flushMicrotasks();
    });
    await flushApp();

    const index = JSON.parse(
      localStorageMock.getItem("codeshell.sessionIndex.repoA") ?? "null",
    ) as { activeSessionId: string | null };
    expect(index.activeSessionId).not.toBeNull();
    const sessionBucket = `repoA::${index.activeSessionId}`;
    expect(chatProps?.sendBucket).toBe(sessionBucket);
    expect(chatProps?.draft).toBe("keep this draft");
    expect(panelAreaProps.get(sessionBucket)?.engineSessionId).toBe(index.activeSessionId);
    expect(runCalls).toEqual([]);
  });

  test("routes a same-tick send after new conversation away from the previous session", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      sidebarCollapsed: false,
    });
    if (!chatProps || !sidebarProps) throw new Error("main chat controls were not rendered");
    const previousChat = chatProps;

    await act(async () => {
      sidebarProps?.onNewConversation();
      void previousChat.onSend("fresh send", { bucket: previousChat.sendBucket });
      await flushMicrotasks();
    });

    expect(runCalls).toHaveLength(1);
    const nextIndex = JSON.parse(
      localStorageMock.getItem("codeshell.sessionIndex.repoA") ?? "null",
    ) as { activeSessionId: string | null };
    expect(nextIndex.activeSessionId).not.toBeNull();
    expect(runCalls[0]?.opts).toEqual(
      expect.objectContaining({
        bucket: `repoA::${nextIndex.activeSessionId}`,
        sessionId: nextIndex.activeSessionId,
      }),
    );
  });

  test.each(["global", "project"] as const)(
    "%s new conversation reveals its collapsed project and first sent Session",
    async (entry) => {
      await mountApp({
        withNormalSession: true,
        panelTabs: [],
        sidebarCollapsed: false,
      });
      if (!chatProps || !sidebarProps) throw new Error("main chat controls were not rendered");
      const previousChat = chatProps;
      const index = sidebarProps.sessions.repoA!;
      localStorageMock.setItem(
        "codeshell.sessionIndex.repoA",
        JSON.stringify({
          ...index,
          sessions: [
            ...index.sessions,
            ...Array.from({ length: 5 }, (_, i) => ({
              id: `pinned-${i}`,
              title: `Pinned ${i}`,
              createdAt: 1,
              updatedAt: 10 - i,
              pinned: true,
            })),
          ],
        }),
      );
      await act(async () => {
        sidebarProps?.onToggleProject("repoA");
        sidebarProps?.onToggleProject("unrelated");
        await flushMicrotasks();
      });
      expect(sidebarProps.collapsedProjects.has("repoA")).toBe(true);

      await act(async () => {
        if (entry === "global") sidebarProps?.onNewConversation();
        else sidebarProps?.onNewConversationForProject("repoA");
        await flushMicrotasks();
      });
      expect([...sidebarProps.collapsedProjects]).toEqual(["unrelated"]);
      expect(sidebarProps.activeSessionId).toBeNull();
      expect(sidebarProps.sessions.repoA!.sessions).toHaveLength(6);

      await act(async () => {
        void previousChat.onSend("visible new session", { bucket: previousChat.sendBucket });
        await flushMicrotasks();
      });
      await flushApp();

      const sessionId = sidebarProps.activeSessionId;
      expect(sessionId).not.toBeNull();
      expect(sessionId).not.toBe("session-a");
      expect([...sidebarProps.collapsedProjects]).toEqual(["unrelated"]);
      expect(runCalls).toHaveLength(1);
      expect(runCalls[0]?.opts.sessionId).toBe(sessionId);
      const visible = compactSidebarSessions(
        sortSidebarSessions(sidebarProps.sessions.repoA!.sessions),
        sessionId,
        false,
        5,
      );
      expect(visible.some((session) => session.id === sessionId)).toBe(true);
      expect(visible.find((session) => session.id === sessionId)?.title).toBe(
        "visible new session",
      );
    },
  );

  test("routes a stale draft callback to the existing session after local runtime selection", async () => {
    await mountApp({
      withNormalSession: true,
      startInDraft: true,
      panelTabs: [],
      sidebarCollapsed: false,
    });
    if (!chatProps || !sidebarProps) throw new Error("main chat controls were not rendered");
    const previousChat = chatProps;
    expect(previousChat.sendBucket).toBe("repoA::_none_");

    await act(async () => {
      sidebarProps?.onSelectSession("repoA", "session-a");
      // Main must authorize local runtime selection before navigation completes.
      // A callback captured from the draft still follows the newly active bucket.
      await flushMicrotasks();
      expect(previousChat.onSend("selected send", { bucket: previousChat.sendBucket })).toBe(false);
      await flushMicrotasks();
    });

    expect(runCalls).toHaveLength(0);
    await flushApp();
    await act(async () => {
      void previousChat.onSend("selected send", { bucket: previousChat.sendBucket });
      await flushMicrotasks();
    });
    expect(runCalls).toHaveLength(1);
    expect(runCalls[0]?.opts).toEqual(
      expect.objectContaining({
        bucket: "repoA::session-a",
        sessionId: "engine-a",
      }),
    );
  });

  test("blocks a stale cached runtime during and after an ambiguous native identity read", async () => {
    const disk = deferred<any>();
    const starts: unknown[] = [];
    const modelKey = "codex/gpt-5.6-sol";
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      modelOverrides: { "repoA::session-a": modelKey },
      settings: { sessionDefaults: { model: modelKey } },
      listDiskSessions: (opts) =>
        opts?.sessionId ? disk.promise : Promise.resolve({ sessions: [], nextCursor: null }),
    });
    Object.assign(window.codeshell.externalRuntime, { start: async (payload: unknown) => starts.push(payload) });
    const sendBeforeDisk = chatProps!.onSend;
    expect(sendBeforeDisk("private draft")).toBe(false);
    await act(async () => {
      disk.resolve({ sessions: [{ id: "engine-a", provider: "openai" }], nextCursor: null });
      await flushMicrotasks();
    });
    expect(sendBeforeDisk("private draft")).toBe(false);
    expect(runCalls).toEqual([]);
    expect(starts).toEqual([]);
    await act(async () => {
      selectMainModel({ key: "native-model", label: "Native", provider: "test" });
      await flushMicrotasks();
    });
    await act(async () => {
      void sendBeforeDisk("private draft");
      await flushMicrotasks();
    });
    expect(runCalls.map(({ prompt }) => prompt)).toEqual(["private draft"]);
    expect(starts).toEqual([]);
  });

  test.each(["", "external-runtime/codex-app-server/orchard/orchard-spark", "missing", "error"])(
    "requires a new confirmation after A → B → A (%s)",
    async (model) => {
      const disk = deferred<any>();
      const starts: unknown[] = [];
      const sends: unknown[] = [];
      const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
      let aReads = 0;
      await mountApp({
        withNormalSession: true,
        withSecondSession: true,
        panelTabs: [],
        sidebarCollapsed: false,
        listDiskSessions: async (opts) => {
          if (opts?.sessionId === "engine-a") {
            if (++aReads > 1) return disk.promise;
            return { sessions: [{ id: "engine-a", provider: "codex", model: orchard }], nextCursor: null };
          }
          return {
            sessions: opts?.sessionId === "engine-b"
              ? [{ id: "engine-b", provider: "openai", modelConnectionId: "native-model" }]
              : [],
            nextCursor: null,
          };
        },
      });
      Object.assign(window.codeshell.externalRuntime, {
        start: async (payload: unknown) => starts.push(payload),
        send: async (payload: unknown) => sends.push(payload),
      });
      expect(chatProps?.activeModelKey).toBe(orchard);
      await act(async () => {
        await sidebarProps!.onSelectSession("repoA", "session-b");
        await flushMicrotasks();
      });
      expect(chatProps?.activeModelKey).toBe("native-model");
      await act(async () => {
        await sidebarProps!.onSelectSession("repoA", "session-a");
        await flushMicrotasks();
      });
      expect(aReads).toBe(2);
      const composer = chatProps!;
      await act(async () => composer.onDraftChange("private follow-up"));
      const attempted = composer.onSend("private follow-up", { bucket: composer.sendBucket });
      await flushApp();
      expect(starts).toEqual([]);
      expect(sends).toEqual([]);
      expect(attempted).toBe(false);
      expect(runCalls).toEqual([]);
      expect(chatProps?.draft).toBe("private follow-up");
      await act(async () => {
        if (model === "error") disk.reject(new Error("read failed"));
        else disk.resolve({
          sessions: model === "missing"
            ? [{ id: "engine-b", provider: "openai", modelConnectionId: "native-model" }]
            : [{ id: "engine-a", provider: "openai", model }],
          nextCursor: null,
        });
        await flushMicrotasks();
      });
      expect(chatProps!.onSend("private follow-up")).toBe(false);
      await act(async () => {
        selectMainModel({ key: "native-model", label: "Native", provider: "test" });
        await flushMicrotasks();
      });
      await act(async () => {
        void chatProps!.onSend("private follow-up");
        await flushMicrotasks();
      });
      expect(runCalls.map(({ prompt, opts }) => [prompt, opts.model, opts.bucket])).toEqual([
        ["private follow-up", "native-model", "repoA::session-a"],
      ]);
      expect(starts).toEqual([]);
      expect(sends).toEqual([]);
    },
  );

  test("rechecks a pending external launch and waits to consume the revisited bucket's queue", async () => {
    const disk = deferred<any>();
    const starting = deferred<any>();
    const starts: unknown[] = [];
    const sends: unknown[] = [];
    const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
    let aReads = 0;
    await mountApp({
      withNormalSession: true,
      withSecondSession: true,
      panelTabs: [],
      sidebarCollapsed: false,
      listDiskSessions: async ({ sessionId } = {}) => {
        if (sessionId === "engine-a") {
          if (++aReads > 1) return disk.promise;
          return { sessions: [{ id: "engine-a", provider: "codex", model: orchard }], nextCursor: null };
        }
        return { sessions: sessionId ? [{ id: sessionId, modelConnectionId: "native-model" }] : [], nextCursor: null };
      },
    });
    Object.assign(window.codeshell.externalRuntime, {
      start: (payload: unknown) => {
        starts.push(payload);
        return starting.promise;
      },
      send: async (payload: unknown) => sends.push(payload),
    });
    await act(async () => chatProps!.onDraftChange("pending launch draft"));
    let pending: ReturnType<NonNullable<typeof chatProps>["onSend"]>;
    await act(async () => {
      pending = chatProps!.onSend("pending launch draft");
      chatProps!.onDraftChange("");
      await flushMicrotasks();
    });
    expect(starts).toHaveLength(1);
    for (const id of ["session-b", "session-a"]) {
      await act(async () => {
        await sidebarProps!.onSelectSession("repoA", id);
        await flushMicrotasks();
      });
    }
    await act(async () => {
      chatProps!.onQueueInput!("queued on A", { clientMessageId: "revisit-queued" });
      starting.resolve({ kind: "codex", runtimeSessionId: "fixture", tools: [] });
      await pending;
      await flushMicrotasks();
    });
    expect(runCalls).toEqual([]);
    expect(sends).toEqual([]);
    expect(chatProps?.queuedInputCount).toBe(1);
    expect(chatProps?.draft).toBe("pending launch draft");

    await act(async () => {
      disk.resolve({ sessions: [{ id: "engine-a", provider: "openai", model: "" }], nextCursor: null });
      await flushMicrotasks();
    });
    expect(runCalls).toEqual([]);
    expect(chatProps?.queuedInputCount).toBe(1);
    await act(async () => {
      selectMainModel({ key: "native-model", label: "Native", provider: "test" });
      await flushMicrotasks();
    });
    expect(runCalls.map(({ prompt, opts }) => [prompt, opts.bucket, opts.clientMessageId])).toEqual([
      ["queued on A", "repoA::session-a", "revisit-queued"],
    ]);
    expect(chatProps?.draft).toBe("pending launch draft");
    expect(starts).toHaveLength(1);
    expect(sends).toEqual([]);
  });

  test.each(["same model", "native model", "immediate submit"] as const)(
    "resumes a model-blocked attachment in FIFO order after explicit selection (%s)",
    async (mode) => {
      const start = deferred<any>();
      const completion = deferred<void>();
      const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
      const sent: Array<{ text: string; clientMessageId: string; attachments?: InputAttachmentMeta[] }> = [];
      const file: InputAttachmentMeta = {
        id: "attachment-A",
        kind: "file",
        path: "owner-A.pdf",
        absPath: "/tmp/repo-a/owner-A.pdf",
        sessionId: "session-a",
        origin: "picker",
        size: 15,
        sha256: "ec5cb841d768ed1b95347d14c7772296f937674e499b466698d848f75e5da7c15",
        createdAt: 1,
      };
      const revisit = deferred<any>();
      let aReads = 0;
      const orchardRow = { id: "engine-a", provider: "codex", model: orchard };
      await mountApp({
        withNormalSession: true,
        withSecondSession: true,
        panelTabs: [],
        sidebarCollapsed: false,
        listDiskSessions: async ({ sessionId } = {}) => {
          if (sessionId === "session-a" && mode === "same model")
            return { sessions: [{ ...orchardRow, id: sessionId }], nextCursor: null };
          if (sessionId === "engine-a") {
            if (++aReads === 2) return revisit.promise;
            return { sessions: [orchardRow], nextCursor: null };
          }
          return {
            sessions: sessionId ? [{ id: sessionId, modelConnectionId: "native-model" }] : [],
            nextCursor: null,
          };
        },
      });
      Object.assign(window.codeshell.externalRuntime, {
        start: () => start.promise,
        send: async (payload: (typeof sent)[number]) => {
          sent.push(payload);
          if (payload.clientMessageId === "old-A") await completion.promise;
          return { ok: true, reason: "completed", text: "" };
        },
      });
      Object.assign(window.codeshell, {
        run: async (prompt: string, opts: Record<string, unknown>) => {
          runCalls.push({ prompt, opts });
          if (opts.clientMessageId === "old-A") await completion.promise;
          return { reason: "completed", text: "" };
        },
        steer: async () => ({ result: { accepted: false } }),
        unsteer: async () => ({ result: { removed: true } }),
      });
      await act(async () => chatProps!.onDraftChange("old text"));
      let launch: ReturnType<NonNullable<typeof chatProps>["onSend"]>;
      await act(async () => {
        launch = chatProps!.onSend("old text", { clientMessageId: "old-A", attachments: [file] });
        chatProps!.onDraftChange("");
        await flushMicrotasks();
      });
      for (const id of ["session-b", "session-a"]) {
        await act(async () => {
          await sidebarProps!.onSelectSession("repoA", id);
          await flushMicrotasks();
        });
      }
      await act(async () => {
        chatProps!.onDraftChange("new draft");
        revisit.resolve({ sessions: [orchardRow], nextCursor: null });
        await flushMicrotasks();
      });
      await act(async () => {
        start.resolve({ kind: "codex", runtimeSessionId: "fixture", tools: [] });
        await launch;
        await flushMicrotasks();
      });
      expect(chatProps?.activeModelKey).toBe(orchard);
      expect(chatProps?.queuedInputCount).toBe(1);
      expect(sent).toEqual([]);
      expect(runCalls).toEqual([]);

      const select = (key: string) => selectMainModel({ key, label: key, provider: "test" });
      await act(async () => {
        await sidebarProps!.onSelectSession("repoA", "session-b");
        await flushMicrotasks();
      });
      await act(async () => {
        select("native-model");
        await flushMicrotasks();
      });
      expect(sent).toEqual([]);
      expect(runCalls).toEqual([]);
      await act(async () => {
        await sidebarProps!.onSelectSession("repoA", "session-a");
        await flushMicrotasks();
      });
      expect(chatProps?.draft).toBe("new draft");
      const target = mode === "same model" ? orchard : "native-model";
      const submitNew = () => chatProps!.onSend("new draft", { clientMessageId: "new-A" });
      await act(async () => {
        await select(target);
        if (mode === "immediate submit") {
          void submitNew();
          void submitNew();
        }
        await flushMicrotasks();
      });
      const delivered = () => target === orchard
        ? sent.map(({ text, clientMessageId, attachments }) => [text, clientMessageId, attachments])
        : runCalls.map(({ prompt, opts }) => [prompt, opts.clientMessageId, opts.attachments]);
      const old = ["old text", "old-A", [file]];
      const newDraft = ["new draft", "new-A", undefined];
      expect(delivered()).toEqual([old]);
      if (mode !== "immediate submit") {
        expect(chatProps?.draft).toBe("new draft");
        await act(async () => {
          void submitNew();
          await flushMicrotasks();
        });
      }
      expect(delivered()).toEqual([old]);
      expect(chatProps?.queuedInputCount).toBe(1);
      await act(async () => {
        completion.resolve();
        await flushMicrotasks();
      });
      expect(delivered()).toEqual([old, newDraft]);
      expect(chatProps?.queuedInputCount).toBe(0);
    },
  );

  test.each([
    "start rejection",
    "first launch failure result",
    "send rejection",
    "send failure result",
    "unknown delivery",
    "stopped launch",
    "superseded launch",
  ] as const)("keeps undelivered direct drafts without replaying dispatched turns (%s)", async (mode) => {
    const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
    const setup = deferred<any>();
    const sent: Array<{ text: string; clientMessageId: string }> = [];
    let startCalls = 0;
    const isFirst = mode === "first launch failure result";
    await mountApp({
      withNormalSession: !isFirst,
      startInDraft: isFirst,
      panelTabs: [],
      settings: { sessionDefaults: { model: orchard } },
      listDiskSessions: async ({ sessionId } = {}) => ({
        sessions: sessionId ? [{ id: sessionId, provider: "codex", model: orchard }] : [],
        nextCursor: null,
      }),
    });
    Object.assign(window.codeshell.externalRuntime, {
      start: () => ++startCalls === 1
        ? setup.promise
        : Promise.resolve({ kind: "codex", runtimeSessionId: "fixture", tools: [] }),
      send: async (payload: (typeof sent)[number]) => {
        sent.push(payload);
        if (mode === "send rejection") throw new Error("send connection reset");
        if (mode === "send failure result") return { ok: false, reason: "external_runtime_error" };
        if (mode === "unknown delivery") return { ok: false, reason: "unknown" };
        return { ok: true };
      },
    });
    await act(async () => chatProps!.onDraftChange("unsent direct text"));
    let first: ReturnType<NonNullable<typeof chatProps>["onSend"]>;
    await act(async () => {
      first = chatProps!.onSend("unsent direct text", { clientMessageId: "direct-A" });
      chatProps!.onDraftChange("");
      await flushMicrotasks();
    });
    expect(startCalls).toBe(1);
    if (mode === "stopped launch") {
      await act(async () => { chatProps!.onStop(); });
    }
    if (mode === "superseded launch") {
      await act(async () => { void chatProps!.onSend("successor", { clientMessageId: "new-A" }); });
    }
    await act(async () => {
      if (isFirst) setup.resolve({ ok: false, text: "cannot open this project" });
      else if (mode === "start rejection" || mode.endsWith("launch")) setup.reject(new Error("cannot open this project"));
      else setup.resolve({ kind: "codex", runtimeSessionId: "fixture", tools: [] });
      await first;
      await flushMicrotasks();
    });
    if (isFirst || mode === "start rejection") {
      expect(sent).toEqual([]);
      expect(markAttachmentsSentCalls).toEqual([]);
      expect(chatProps?.draft).toBe("unsent direct text");
      await act(async () => {
        await chatProps!.onSend("unsent direct text");
        await flushMicrotasks();
      });
      expect(sent.map(({ clientMessageId }) => clientMessageId)).toEqual(["direct-A"]);
    } else {
      expect(chatProps?.queuedInputCount).toBe(0);
      expect(chatProps?.draft).toBe("");
      const ids = mode === "stopped launch" ? [] : [mode === "superseded launch" ? "new-A" : "direct-A"];
      expect(sent.map(({ clientMessageId }) => clientMessageId)).toEqual(ids);
    }
  });

  test.each(["queued", "removed", "editable"] as const)("preserves later input during a direct start failure (%s)", async (later) => {
    const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
    const setup = deferred<never>();
    const sent: Array<{ text: string; clientMessageId: string }> = [];
    let starts = 0;
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      settings: { sessionDefaults: { model: orchard } },
      listDiskSessions: async ({ sessionId } = {}) => ({
        sessions: sessionId ? [{ id: sessionId, provider: "codex", model: orchard }] : [],
        nextCursor: null,
      }),
    });
    Object.assign(window.codeshell.externalRuntime, {
      start: () => ++starts === 1
        ? setup.promise
        : Promise.resolve({ kind: "codex", runtimeSessionId: "fixture", tools: [] }),
      send: async (item: (typeof sent)[number]) => {
        sent.push(item);
        return { ok: true };
      },
    });
    await act(async () => { chatProps!.onDraftChange("first draft"); });
    await act(async () => {
      void chatProps!.onSend("first draft", { clientMessageId: "first-A" });
      chatProps!.onDraftChange("");
      await flushMicrotasks();
    });
    expect(starts).toBe(1);
    expect(chatProps?.busy).toBe(true);
    if (later === "removed") {
      await act(async () => {
        chatProps!.onQueueInput?.("later draft", { clientMessageId: "later-A" });
      });
      expect(chatProps?.queuedInputCount).toBe(1);
      await act(async () => { chatProps!.onRemoveQueuedInput?.(0); });
    }
    await act(async () => {
      if (later === "queued") chatProps!.onQueueInput?.("later draft", { clientMessageId: "later-A" });
      if (later === "editable") chatProps!.onDraftChange("still writing");
      setup.reject(new Error("dir_missing"));
      await flushMicrotasks();
    });
    expect(sent).toEqual([]);
    expect(starts).toBe(1);
    expect(chatProps?.queuedInputCount).toBe(later === "removed" ? 0 : later === "editable" ? 1 : 2);
    expect(chatProps?.draft).toBe(later === "removed" ? "first draft" : later === "editable" ? "still writing" : "");
    await act(async () => {
      if (later === "removed") await chatProps!.onSend("first draft");
      else await selectMainModel({ key: orchard, label: "Orchard", provider: "test" });
    });
    await flushApp();
    expect(sent.map(({ text, clientMessageId }) => [text, clientMessageId])).toEqual(
      later === "queued" ? [["first draft", "first-A"], ["later draft", "later-A"]] : [["first draft", "first-A"]],
    );
  });

  test.each([
    "same without revisit",
    "same after revisit",
    "native after revisit",
    "remove restored head",
    "same after canceled lookup",
    "native after old approval lookup",
  ] as const)(
    "locks a restored PDF again when its retry fails before sending (%s)",
    async (mode) => {
      const orchard = "external-runtime/codex-app-server/orchard/orchard-spark";
      const initial = deferred<any>();
      const failed = deferred<any>();
      const sent: Array<{ text: string; clientMessageId: string; attachments?: InputAttachmentMeta[] }> = [];
      let startCalls = 0;
      const file: InputAttachmentMeta = {
        id: "picker-A",
        sessionId: "session-a",
        kind: "file",
        origin: "picker",
        path: "owner-A.pdf",
        absPath: "/tmp/repo-a/owner-A.pdf",
        size: 0,
        sha256: "",
        createdAt: 1,
      };
      await mountApp({
        sidebarCollapsed: false,
        withNormalSession: true,
        withSecondSession: true,
        panelTabs: [],
        listDiskSessions: async ({ sessionId } = {}) => ({
          sessions: sessionId
            ? [sessionId === "engine-b"
              ? { id: sessionId, provider: "openai", modelConnectionId: "native-model" }
              : { id: sessionId, provider: "codex", model: orchard }]
            : [],
          nextCursor: null,
        }),
      });
      Object.assign(window.codeshell.externalRuntime, {
        start: () => {
          switch (++startCalls) {
            case 1: return initial.promise;
            case 2: return failed.promise;
            default: return Promise.resolve({ kind: "codex", runtimeSessionId: "fixture", tools: [] });
          }
        },
        send: async (payload: (typeof sent)[number]) => {
          sent.push(payload);
          return { ok: true, reason: "completed", text: "" };
        },
      });
      Object.assign(window.codeshell, {
        run: async (prompt: string, opts: Record<string, unknown>) => {
          runCalls.push({ prompt, opts });
          return { reason: "completed", text: "" };
        },
      });
      const select = (key: string) => selectMainModel({ key, label: key, provider: "test" });
      const switchTo = async (id: string) => {
        await act(async () => {
          await sidebarProps!.onSelectSession("repoA", id);
          await flushMicrotasks();
        });
      };
      await act(async () => chatProps!.onDraftChange("old PDF draft"));
      let first: ReturnType<NonNullable<typeof chatProps>["onSend"]>;
      await act(async () => {
        first = chatProps!.onSend("old PDF draft", { clientMessageId: "old", attachments: [file] });
        chatProps!.onDraftChange("");
        await flushMicrotasks();
      });
      await switchTo("session-b");
      await switchTo("session-a");
      await act(async () => chatProps!.onDraftChange("second text"));
      await act(async () => {
        initial.resolve({ kind: "codex", runtimeSessionId: "fixture", tools: [] });
        await first;
      });
      expect(chatProps?.queuedInputCount).toBe(1);
      await act(async () => {
        expect(await select(orchard)).toBe(true);
        await flushMicrotasks();
        void chatProps!.onSend("second text", { clientMessageId: "second" });
        chatProps!.onDraftChange("still editing");
      });
      expect(startCalls).toBe(2);
      expect(chatProps?.busy).toBe(true);
      expect(chatProps?.onGuideQueuedInput).toBeUndefined();
      expect(chatProps?.onForceSend).toBeUndefined();
      expect(typeof chatProps?.onStop).toBe("function");
      if (mode.endsWith("after revisit")) {
        await switchTo("session-b");
        await act(async () => { select("native-model"); });
        await switchTo("session-a");
      }
      await act(async () => {
        failed.reject(new Error("dir_missing"));
        await flushMicrotasks();
      });
      expect(sent).toEqual([]);
      expect(runCalls).toEqual([]);
      expect(markAttachmentsSentCalls).toEqual([]);
      expect(chatProps?.draft).toBe("still editing");
      expect(chatProps?.queuedInputCount).toBe(2);

      if (mode === "same after canceled lookup" || mode === "native after old approval lookup") {
        const modelInfo = window.codeshell.externalRuntime.modelInfo;
        const delayed = deferred<ExternalRuntimeModelEntry>();
        const lookup = mock((_key: string) => delayed.promise);
        window.codeshell.externalRuntime.modelInfo = lookup;
        const menu = new AbortController();
        const before = localStorageMock.getItem("codeshell.overrides.model");
        let selection: ReturnType<typeof selectMainModel>;
        await act(async () => {
          selection = selectMainModel(orchardPresentation, menu.signal);
          await flushMicrotasks();
        });
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(lookup.mock.calls[0]?.[0]).toBe(orchard);
        expect(chatProps?.activeModelKey).toBe(orchard);
        expect(sent).toEqual([]);
        expect(runCalls).toEqual([]);
        if (mode === "same after canceled lookup") menu.abort();
        await act(async () => {
          delayed.resolve(
            mode === "same after canceled lookup"
              ? orchardPresentation
              : { ...orchardPresentation, presentationRevision: "reapproved" },
          );
          expect(await selection).toBe(false);
          await flushMicrotasks();
        });
        expect(localStorageMock.getItem("codeshell.overrides.model")).toBe(before);
        expect(chatProps?.queuedInputCount).toBe(2);
        expect(markAttachmentsSentCalls).toEqual([]);
        expect(sent).toEqual([]);
        expect(runCalls).toEqual([]);
        window.codeshell.externalRuntime.modelInfo = modelInfo;
      }

      const removed = mode === "remove restored head";
      const native = mode.startsWith("native") || removed;
      await act(async () => {
        if (removed) chatProps!.onRemoveQueuedInput?.(0);
        expect(await select(native ? "native-model" : orchard)).toBe(true);
      });
      await flushApp();
      const deliveries = native
        ? runCalls.map(({ prompt, opts }) => [prompt, opts.clientMessageId, opts.attachments])
        : sent.map(({ text, clientMessageId, attachments }) => [text, clientMessageId, attachments]);
      const old = ["old PDF draft", "old", [file]];
      const queued = ["second text", "second", undefined];
      expect(deliveries).toEqual(removed ? [queued] : [old, queued]);
      expect(markAttachmentsSentCalls).toHaveLength(removed ? 0 : 1);
      expect(chatProps?.draft).toBe("still editing");
    },
  );

  test("marks an existing session as awaiting hydration after it is selected from draft", async () => {
    const diskTranscript = deferred<any>();
    await mountApp({
      withNormalSession: true,
      startInDraft: true,
      panelTabs: [],
      sidebarCollapsed: false,
      getSessionTranscript: () => diskTranscript.promise,
    });
    if (!sidebarProps) throw new Error("sidebar was not rendered");

    await act(async () => {
      sidebarProps?.onSelectSession("repoA", "session-a");
      await flushMicrotasks();
    });

    expect(chatProps?.sendBucket).toBe("repoA::session-a");
    expect(chatProps?.messages).toEqual([]);
    expect(chatProps?.awaitingHydration).toBe(true);
  });

  test("restores busy when the remount snapshot contains an unfinished turn", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      subscribeSession: async () => ({
        events: [
          {
            seq: 1,
            event: { type: "stream_request_start", messageId: "assistant-running" },
          },
        ],
        nextSeq: 2,
      }),
    });

    expect(chatProps?.messages).toEqual([
      expect.objectContaining({ kind: "assistant", id: "assistant-running" }),
    ]);
    expect(chatProps?.busy).toBe(true);
  });

  test("external Goal sends establish the top-bar projection and restore paused goals across sessions", async () => {
    const objective = "Complete the fund research";
    const modelKey = "codex/gpt-5.6-sol";
    const starts: Array<Record<string, any>> = [];
    const sends: Array<Record<string, any>> = [];
    const goalGetCalls: string[] = [];
    let canonical: {
      goal: string;
      goalId: string;
      revision: number;
      paused: boolean;
    } | null = null;
    await mountApp({
      withNormalSession: true,
      withSecondSession: true,
      panelTabs: [],
      sidebarCollapsed: false,
      externalRuntimeKinds: ["codex"],
      modelOverrides: { "repoA::session-a": modelKey, "repoA::session-b": modelKey },
      persistedModel: { provider: "codex", model: modelKey },
      goalGet: async (sessionId) => {
        goalGetCalls.push(sessionId);
        return sessionId === "session-a" && canonical
          ? { ok: true, ...canonical }
          : { ok: true, goal: null };
      },
    });
    Object.assign(window.codeshell.externalRuntime, {
      start: async (payload: Record<string, any>) => {
        starts.push(payload);
        return { kind: "codex", runtimeSessionId: "provider-thread", tools: [] };
      },
      send: async (payload: Record<string, any>) => {
        sends.push(payload);
        if (payload.goal) {
          canonical = { goal: payload.goal, goalId: "external-goal", revision: 1, paused: false };
          emitStream(payload.sessionId, {
            type: "goal_set",
            objective: canonical.goal,
            goalId: canonical.goalId,
            revision: canonical.revision,
            paused: false,
            replaced: false,
          });
        }
        return { ok: true, streamed: true };
      },
    });
    Object.assign(window.codeshell, {
      goalUpdate: async (sessionId: string, update: Record<string, any>) => {
        expect(sessionId).toBe("session-a");
        expect(update).toEqual({
          paused: true,
          expectedGoalId: "external-goal",
          expectedRevision: 1,
        });
        canonical = { ...canonical!, paused: true, revision: 2 };
        return { ok: true, updated: true, ...canonical };
      },
    });

    expect(topBarProps?.activeGoal).toBeNull();
    await act(async () => chatProps!.onGoalToggle(true));
    expect(chatProps?.goalEnabled).toBe(true);
    await act(async () => {
      await chatProps!.onSend(objective);
      await flushMicrotasks();
    });
    await flushApp(30);
    expect(sends[0]).toMatchObject({ sessionId: "session-a", text: objective, goal: objective });
    expect(starts[0]?.hasGoal).toBe(true);
    // Main reads the Session brief and related Sessions from the persisted
    // catalog; the renderer never assembles those instructions or the goal.
    expect(starts[0]?.developerInstructions).toBeUndefined();
    expect(chatProps?.goalEnabled).toBe(false);
    expect(topBarProps?.activeGoal).toMatchObject({
      objective,
      goalId: "external-goal",
      paused: false,
    });
    expect(runCalls).toHaveLength(0);

    await act(async () => {
      await chatProps!.onSend("Check the evidence");
      await flushMicrotasks();
    });
    expect(sends[1]).toMatchObject({ text: "Check the evidence" });
    expect(sends[1]).not.toHaveProperty("goal");
    expect(sends[1]).not.toHaveProperty("disableGoal");
    // The legacy fixture's engine-a binding is repaired to session-a on its
    // first send, so the related-session instructions may also refresh.
    expect(starts.every((start) => start.hasGoal === true)).toBe(true);
    expect(topBarProps?.activeGoal.goalId).toBe("external-goal");

    await act(async () => {
      await chatProps!.onSend("Only summarize this reply", { suppressGoal: true });
      await flushMicrotasks();
    });
    expect(sends[2]).toMatchObject({ text: "Only summarize this reply", disableGoal: true });
    expect(sends[2]).not.toHaveProperty("goal");
    expect(starts.at(-1)?.hasGoal).toBe(false);
    expect(topBarProps?.activeGoal).toMatchObject({ goalId: "external-goal", paused: false });

    await act(async () => {
      topBarProps!.onGoalPausedChange(true);
      await flushMicrotasks();
    });
    expect(topBarProps?.activeGoal).toMatchObject({
      goalId: "external-goal",
      revision: 2,
      paused: true,
    });
    await act(async () => {
      sidebarProps!.onSelectSession("repoA", "session-b");
      await flushMicrotasks();
    });
    expect(topBarProps?.activeGoal).toBeNull();
    await act(async () => {
      sidebarProps!.onSelectSession("repoA", "session-a");
      await flushMicrotasks();
    });
    await flushApp();
    expect(goalGetCalls).toContain("session-a");
    expect(topBarProps?.activeGoal).toMatchObject({
      objective,
      goalId: "external-goal",
      revision: 2,
      paused: true,
    });
    await act(async () => {
      await chatProps!.onSend("Answer a separate question");
      await flushMicrotasks();
    });
    expect(starts.at(-1)?.hasGoal).toBe(false);
    expect(sends[3]).not.toHaveProperty("goal");
    expect(sends[3]).not.toHaveProperty("disableGoal");
    expect(starts.at(-1)?.developerInstructions ?? "").not.toContain(objective);
    expect(runCalls).toHaveLength(0);
  });

  test("a rejected late answer cannot overwrite an externally cancelled question or publish success", async () => {
    await mountApp({ withNormalSession: true, panelTabs: [] });
    const requestId = "external-approval-expired-answer";
    const mirrors: unknown[] = [];
    window.codeshell.mobileRemote.notifyApprovalResolved = async (payload) => {
      mirrors.push(payload);
    };
    window.codeshell.approve = async () => {
      throw new Error("This prompt is no longer pending in this window.");
    };
    await act(async () => {
      emitApproval({
        ...approvalEnvelope("engine-a", requestId, "__ask_user__"),
        source: "external-runtime",
      });
      await flushMicrotasks();
    });
    const staleAnswer = chatProps!.onAskUserAnswer!;
    await act(async () => {
      approvalResolvedListener!({ sessionId: "engine-a", requestId, approved: false });
      await flushMicrotasks();
      await Promise.resolve(staleAnswer(requestId, "late answer")).catch(() => {});
      await flushMicrotasks();
    });
    expect(chatProps?.messages).toContainEqual(
      expect.objectContaining({ requestId, answer: "问题已取消" }),
    );
    expect(chatProps?.messages).not.toContainEqual(
      expect.objectContaining({ requestId, answer: "late answer" }),
    );
    expect(mirrors).toEqual([]);
  });

  test("two sessions' questions with one request id are each answered in their own session", async () => {
    await mountApp({
      withNormalSession: true,
      withSecondSession: true,
      sidebarCollapsed: false,
      panelTabs: [],
    });
    const requestId = "shared-question";
    await act(async () => {
      emitApproval(approvalEnvelope("engine-a", requestId, "__ask_user__"));
      emitApproval(approvalEnvelope("engine-b", requestId, "__ask_user__"));
      await flushMicrotasks();
    });
    await flushApp();
    const answerA = chatProps!.onAskUserAnswer!;
    await act(async () => {
      await answerA(requestId, "for A", undefined, {
        bucket: chatProps!.sendBucket,
        engineSessionId: "engine-a",
      });
      await flushMicrotasks();
    });
    await act(async () => {
      await sidebarProps!.onSelectSession("repoA", "session-b");
      await flushMicrotasks();
    });
    await flushApp();
    expect(chatProps!.sendBucket).toBe("repoA::session-b");
    expect(chatProps!.messages).toContainEqual(
      expect.objectContaining({ kind: "ask_user", requestId, engineSessionId: "engine-b" }),
    );
    expect(
      chatProps!.messages.find((message) => message.kind === "ask_user")?.answer,
    ).toBeUndefined();
    await act(async () => {
      await chatProps!.onAskUserAnswer!(requestId, "for B", undefined, {
        bucket: chatProps!.sendBucket,
        engineSessionId: "engine-b",
      });
      await flushMicrotasks();
    });
    expect(
      approveCalls.map((args) => {
        const submission = args[0] as { sessionId?: string; requestId: string; answer?: string };
        return [submission.sessionId, submission.requestId, submission.answer];
      }),
    ).toEqual([
      ["engine-a", requestId, "for A"],
      ["engine-b", requestId, "for B"],
    ]);
    expect(chatProps!.messages).toContainEqual(
      expect.objectContaining({ requestId, answer: "for B" }),
    );
    // Session A's next question in the same run stays open beside its answered one.
    await act(async () => {
      emitApproval(approvalEnvelope("engine-a", "next-question", "__ask_user__"));
      await sidebarProps!.onSelectSession("repoA", "session-a");
      await flushMicrotasks();
    });
    await flushApp();
    const asked = chatProps!.messages.filter((message) => message.kind === "ask_user");
    expect(asked.map((message) => [message.requestId, message.answer])).toEqual([
      [requestId, "for A"],
      ["next-question", undefined],
    ]);
  });

  test("an answer that does not say whose question it is is refused when two sessions share the id", async () => {
    await mountApp({ withNormalSession: true, withSecondSession: true, panelTabs: [] });
    const requestId = "ambiguous-question";
    await act(async () => {
      emitApproval(approvalEnvelope("engine-a", requestId, "__ask_user__"));
      emitApproval(approvalEnvelope("engine-b", requestId, "__ask_user__"));
      await flushMicrotasks();
    });
    await flushApp();
    let failure: unknown;
    await act(async () => {
      await Promise.resolve(chatProps!.onAskUserAnswer!(requestId, "who?")).catch((error) => {
        failure = error;
      });
      await flushMicrotasks();
    });
    expect(failure).toBeInstanceOf(Error);
    expect(approveCalls).toEqual([]);
  });

  test("a card from another bucket cannot answer the same id in the current session", async () => {
    await mountApp({ withNormalSession: true, withSecondSession: true, panelTabs: [] });
    const requestId = "only-in-b";
    await act(async () => {
      emitApproval(approvalEnvelope("engine-b", requestId, "__ask_user__"));
      await flushMicrotasks();
    });
    await flushApp();
    let failure: unknown;
    await act(async () => {
      await Promise.resolve(
        chatProps!.onAskUserAnswer!(requestId, "wrong place", undefined, {
          bucket: "repoA::session-a",
          engineSessionId: "engine-a",
        }),
      ).catch((error) => {
        failure = error;
      });
      await flushMicrotasks();
    });
    expect(failure).toBeInstanceOf(Error);
    expect(approveCalls).toEqual([]);
  });

  test("the Dock badge counts each approval and each live question once, across sessions", async () => {
    await mountApp({
      withNormalSession: true,
      withSecondSession: true,
      sidebarCollapsed: false,
      panelTabs: [],
    });
    const requestId = "shared-question";
    await act(async () => {
      emitApproval(approvalEnvelope("engine-a", "tool", "Bash"));
      emitApproval(approvalEnvelope("engine-a", "tool", "Bash"));
      emitApproval(approvalEnvelope("engine-a", requestId, "__ask_user__"));
      emitApproval(approvalEnvelope("engine-b", requestId, "__ask_user__"));
      await flushMicrotasks();
    });
    await flushApp();
    expect(badgeCounts.at(-1)).toBe(3);
    await act(async () => {
      await chatProps!.onAskUserAnswer!(requestId, "for A", undefined, {
        bucket: chatProps!.sendBucket,
        engineSessionId: "engine-a",
      });
      await flushMicrotasks();
    });
    await flushApp();
    // Session B's question with the same id still waits; only A's left.
    expect(badgeCounts.at(-1)).toBe(2);
  });

  test("the Dock badge counts a waiting handoff and Panel confirmation, and drops them when Main says they ended", async () => {
    waitingTakeovers = [
      { sessionId: "engine-a", id: "11111111-1111-4111-8111-111111111111", reason: "login" },
    ];
    waitingPanels = [
      { id: "11111111-1111-4111-8111-111111111111", kind: "open-link", appTitle: "Docs" },
    ];
    await mountApp({ withNormalSession: true, panelTabs: [] });
    await act(async () => {
      emitApproval(approvalEnvelope("engine-a", "tool", "Bash"));
      await flushMicrotasks();
    });
    await flushApp();
    // The same id as a handoff and as a Panel confirmation is two requests.
    expect(badgeCounts.at(-1)).toBe(3);
    waitingTakeovers = [];
    waitingPanels = [];
    await act(async () => {
      takeoversChanged?.();
      await flushMicrotasks();
    });
    await flushApp();
    expect(badgeCounts.at(-1)).toBe(1);
  });

  test("the Dock badge drops a request at its deadline without another event", async () => {
    await mountApp({ withNormalSession: true, panelTabs: [] });
    await act(async () => {
      emitApproval({ ...approvalEnvelope("engine-a", "soon", "Bash"), expiresAt: Date.now() + 40 });
      emitApproval(approvalEnvelope("engine-a", "kept", "Bash"));
      emitApproval({
        ...approvalEnvelope("engine-a", "ask-soon", "__ask_user__"),
        expiresAt: Date.now() + 40,
      });
      await flushMicrotasks();
    });
    await flushApp();
    expect(badgeCounts.at(-1)).toBe(3);
    await flushApp(100);
    expect(badgeCounts.at(-1)).toBe(1);
  });

  test("the sidebar marks the session an approval was routed to, not the one shown now", async () => {
    await mountApp({
      withNormalSession: true,
      withSecondSession: true,
      sidebarCollapsed: false,
      panelTabs: [],
    });
    await act(async () => {
      // An unlisted session's request is shown where it arrived: session A.
      emitApproval(approvalEnvelope("engine-unlisted", "routed"));
      await flushMicrotasks();
    });
    await flushApp();
    await act(async () => {
      await sidebarProps!.onSelectSession("repoA", "session-b");
      await flushMicrotasks();
    });
    await flushApp();
    const statuses = (sidebarProps as unknown as { sessionStatuses: Record<string, string> })
      .sessionStatuses;
    expect(statuses["repoA::session-a"]).toBe("asking");
    expect(statuses["repoA::session-b"]).not.toBe("asking");
  });

  test("hydrates a persisted paused goal before rendering the top-bar projection", async () => {
    const goalGetCalls: string[] = [];
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      goalGet: async (sessionId) => {
        goalGetCalls.push(sessionId);
        return {
          ok: true,
          goal: "pause-aware goal",
          goalId: "goal-a",
          revision: 3,
          paused: true,
        };
      },
    });

    expect(goalGetCalls).toEqual(["engine-a"]);
    await flushApp(650);
    const saved = JSON.parse(
      localStorageMock.getItem("codeshell.transcript.repoA.session-a") ?? "null",
    ) as { activeGoal?: Record<string, unknown> } | null;
    expect(saved?.activeGoal).toEqual({
      objective: "pause-aware goal",
      goalId: "goal-a",
      revision: 3,
      round: 0,
      paused: true,
    });
  });

  test("restores busy from a session_started-only snapshot", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      subscribeSession: async () => ({
        events: [{ seq: 1, event: { type: "session_started", sessionId: "engine-a" } }],
        nextSeq: 2,
      }),
    });

    expect(chatProps?.busy).toBe(true);
  });

  test("restores busy from the authoritative marker after the start event was evicted", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      subscribeSession: async () => ({
        events: [{ seq: 20, event: { type: "text_delta", text: "still working" } }],
        nextSeq: 21,
        topLevelRunning: true,
      }),
    });

    expect(chatProps?.busy).toBe(true);
  });

  test("keeps idle when the authoritative marker overrides an unterminated start", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      subscribeSession: async () => ({
        events: [{ seq: 1, event: { type: "session_started", sessionId: "engine-a" } }],
        nextSeq: 2,
        topLevelRunning: false,
      }),
    });

    expect(chatProps?.busy).toBe(false);
  });

  test("keeps busy after a streaming tombstone while the top-level turn is unfinished", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      subscribeSession: async () => ({
        events: [
          {
            seq: 1,
            event: { type: "stream_request_start", messageId: "assistant-fallback" },
          },
          { seq: 2, event: { type: "tombstone", messageId: "assistant-fallback" } },
        ],
        nextSeq: 3,
      }),
    });

    expect(chatProps?.messages).toEqual([]);
    expect(chatProps?.busy).toBe(true);
  });

  test("restores busy from the full snapshot when the persisted cursor has no new tail", async () => {
    const subscribeCalls: Array<number | undefined> = [];
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      savedTranscript: {
        messages: [
          {
            kind: "assistant",
            id: "assistant-persisted",
            text: "",
            done: false,
            createdAt: 1,
          },
        ],
        streamingAssistantId: "assistant-persisted",
        streamingThinkingId: null,
        snapshotSeq: 1,
      },
      subscribeSession: async (_sessionId, sinceSeq) => {
        subscribeCalls.push(sinceSeq);
        return {
          events:
            sinceSeq === 0
              ? [
                  {
                    seq: 1,
                    event: {
                      type: "stream_request_start",
                      messageId: "assistant-persisted",
                    },
                  },
                ]
              : [],
          nextSeq: 2,
        };
      },
    });

    expect(subscribeCalls).toContain(0);
    expect(chatProps?.messages).toEqual([
      expect.objectContaining({ kind: "assistant", id: "assistant-persisted" }),
    ]);
    expect(chatProps?.busy).toBe(true);
  });

  test("does not restore busy when the snapshot top-level turn completed", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [],
      subscribeSession: async () => ({
        events: [
          { seq: 1, event: { type: "session_started", sessionId: "engine-a" } },
          {
            seq: 2,
            event: { type: "stream_request_start", messageId: "assistant-complete" },
          },
          { seq: 3, event: { type: "turn_complete", reason: "completed" } },
        ],
        nextSeq: 4,
      }),
    });

    expect(chatProps?.busy).toBe(false);
  });

  test("routes composer attachments only to the owning quick-chat run", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-attachment", kind: "quickChat" }],
    });
    const [quick] = currentQuickPanels();
    if (!quick) throw new Error("quick chat session was not created");
    const attachment = {
      id: "quick-image",
      sessionId: quick.sessionId,
      kind: "image",
      origin: "picker",
      path: ".code-shell/attachments/quick-image.png",
      absPath: "/tmp/repo-a/.code-shell/attachments/quick-image.png",
      size: 12,
      sha256: "abc",
      originalName: "quick-image.png",
      createdAt: 1,
      vision: { include: true },
    };

    await act(async () => {
      quick.onSend("describe this", {
        attachments: [attachment],
        displayText: "describe this\n[image:quick-image.png]",
      });
      await flushMicrotasks();
    });

    expect(runCalls.at(-1)).toEqual({
      prompt: "describe this",
      opts: expect.objectContaining({
        sessionId: quick.sessionId,
        attachments: [attachment],
      }),
    });
    expect(markAttachmentsSentCalls).toEqual([
      expect.objectContaining({
        sessionId: quick.sessionId,
        quickChatClaimId: quick.creationNonce,
        attachments: [attachment],
      }),
    ]);
    expect(quickChatProps.get(quick.sessionId)?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: "describe this\n[image:quick-image.png]" }),
      ]),
    );
  });

  test("keeps a quick-chat model selection local and uses it for that side session", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [
        { id: "quickChat-model-one", kind: "quickChat" },
        { id: "quickChat-model-two", kind: "quickChat" },
      ],
    });
    const [quickOne, quickTwo] = currentQuickPanels();
    if (!quickOne || !quickTwo || !chatProps) throw new Error("chat surfaces were not created");
    const mainModel = chatProps.activeModelKey;
    const siblingModel = quickTwo.activeModelKey;
    const sideModel: ModelOption = {
      key: "side-only-model",
      label: "Side only",
      provider: "test",
      supportsVision: true,
    };

    await act(async () => {
      quickOne.onModelChange(sideModel);
      await flushMicrotasks();
    });

    expect(quickChatProps.get(quickOne.sessionId)?.activeModelKey).toBe("side-only-model");
    expect(quickChatProps.get(quickTwo.sessionId)?.activeModelKey).toBe(siblingModel);
    expect(chatProps.activeModelKey).toBe(mainModel);

    await act(async () => {
      quickChatProps.get(quickOne.sessionId)?.onSend("inspect with side model");
      await flushMicrotasks();
    });
    expect(runCalls.at(-1)).toEqual({
      prompt: "inspect with side model",
      opts: expect.objectContaining({
        sessionId: quickOne.sessionId,
        model: "side-only-model",
      }),
    });
  });

  test("filters external Agent Runtime models out of Quick Chat and uses a native fallback", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-native-model", kind: "quickChat" }],
      persistedModel: { provider: "codex", model: "codex/gpt-5.6-sol" },
      externalRuntimeKinds: ["codex"],
      settings: {
        defaults: { text: "codex/gpt-5.6-sol" },
        modelConnections: [
          {
            id: "native-model",
            tag: "text",
            catalogId: "native-provider",
            model: "native-1",
          },
        ],
      },
      modelCatalog: [
        {
          id: "native-provider",
          displayName: "Native Provider",
          modelPresets: [{ value: "native-1", label: "Native 1" }],
        },
      ],
    });
    const [quick] = currentQuickPanels();
    if (!quick) throw new Error("quick chat session was not created");

    expect(chatProps?.activeModelKey).toBe("codex/gpt-5.6-sol");
    expect(quick.modelOptions.map((option) => option.key)).toEqual(["native-model"]);
    expect(quick.activeModelKey).toBe("native-model");

    await act(async () => {
      quick.onSend("use the native engine");
      await flushMicrotasks();
    });
    expect(runCalls.at(-1)?.opts).toEqual(
      expect.objectContaining({ sessionId: quick.sessionId, model: "native-model" }),
    );
  });

  test("round-trips one quick chat through every elevation while another quick chat and main stay unchanged", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [
        { id: "quickChat-permission-one", kind: "quickChat" },
        { id: "quickChat-permission-two", kind: "quickChat" },
      ],
    });
    const [quickOne, quickTwo] = currentQuickPanels();
    if (!quickOne || !quickTwo || !chatProps) throw new Error("chat surfaces were not created");
    const mainMode = chatProps.permissionMode;

    expect(quickOne.permissionMode).toBe(mainMode);
    expect(quickTwo.permissionMode).toBe(mainMode);

    const modes = [
      ["plan", "plan"],
      ["default", "default"],
      ["accept_edits", "acceptEdits"],
      ["bypass", "bypassPermissions"],
    ] as const;
    for (const [mode, coreMode] of modes) {
      await act(async () => {
        quickChatProps.get(quickOne.sessionId)?.onPermissionChange(mode);
        await flushMicrotasks();
      });
      expect(quickChatProps.get(quickOne.sessionId)?.permissionMode).toBe(mode);
      expect(quickChatProps.get(quickTwo.sessionId)?.permissionMode).toBe(mainMode);
      expect(chatProps.permissionMode).toBe(mainMode);

      const prompt = `send with ${mode}`;
      await act(async () => {
        quickChatProps.get(quickOne.sessionId)?.onSend(prompt);
        await flushMicrotasks();
      });
      expect(runCalls.at(-1)).toEqual({
        prompt,
        opts: expect.objectContaining({
          sessionId: quickOne.sessionId,
          permissionMode: coreMode,
          behaviorMode: "quickChatRestricted",
        }),
      });
    }
  });

  test("always sends side guidance while the pill changes only the real permission mode", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-restricted", kind: "quickChat" }],
    });
    const [quick] = currentQuickPanels();
    if (!quick) throw new Error("quick chat session was not created");

    expect(quick.permissionMode).toBe(chatProps?.permissionMode);
    await act(async () => {
      quick.onSend("inspect only");
      await flushMicrotasks();
    });
    expect(runCalls.at(-1)).toEqual({
      prompt: "inspect only",
      opts: expect.objectContaining({
        sessionId: quick.sessionId,
        quickChatClaimId: quick.creationNonce,
        permissionMode: "default",
        behaviorMode: "quickChatRestricted",
      }),
    });

    await act(async () => {
      quickChatProps.get(quick.sessionId)?.onPermissionChange("bypass");
      await flushMicrotasks();
    });
    const elevated = quickChatProps.get(quick.sessionId);
    expect(elevated?.permissionMode).toBe("bypass");

    await act(async () => {
      elevated?.onSend("make the requested edit");
      await flushMicrotasks();
    });
    expect(runCalls.at(-1)).toEqual({
      prompt: "make the requested edit",
      opts: expect.objectContaining({
        sessionId: quick.sessionId,
        permissionMode: "bypassPermissions",
        behaviorMode: "quickChatRestricted",
      }),
    });
  });

  test("renders a visible error and clears busy when a quick-chat run is rejected", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-run-rejection", kind: "quickChat" }],
    });
    const [quick] = currentQuickPanels();
    if (!quick) throw new Error("quick chat session was not created");
    (window.codeshell as any).run = async () => {
      throw new Error("worker unavailable");
    };

    await act(async () => {
      quick.onSend("show the failure");
      await flushMicrotasks();
    });
    await flushApp();

    const current = quickChatProps.get(quick.sessionId);
    expect(current?.busy).toBe(false);
    expect(current?.messages.at(-1)).toEqual(
      expect.objectContaining({ kind: "turn_end", reason: "error", detail: "worker unavailable" }),
    );
  });

  test("defaults to a full fork of the owner engine session before becoming ready", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-context", kind: "quickChat" }],
    });
    const [panel] = currentQuickPanels();
    if (!panel) throw new Error("quick chat session was not created");
    expect(forkSessionCalls).toEqual([
      expect.objectContaining({
        sourceSessionId: "engine-a",
        targetSessionId: panel.sessionId,
        mode: "full",
        forkKind: "side",
        quickChatClaimId: expect.any(String),
      }),
    ]);
    expect(panel.creationStatus).toBe("ready");
    expect(panel.contextMode).toBe("full");
    expect(panel.sourceTitle).toBe("Session A");
    expect(panel.copiedEventCount).toBe(0);
    expect(claimQuickChatSessionCalls[0]).toBe(panel.sessionId);
  });

  test("expires process-local quick chats when their worker exits", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-worker-exit", kind: "quickChat" }],
    });
    const [quick] = currentQuickPanels();
    if (!quick) throw new Error("quick chat session was not created");
    expect(quick.creationStatus).toBe("ready");

    await act(async () => {
      emitLifecycle({ type: "exited", code: 0 });
      await flushMicrotasks();
    });

    const expired = quickChatProps.get(quick.sessionId);
    expect(expired?.creationStatus).toBe("error");
    const runCount = runCalls.length;
    expired?.onSend("must not reopen stale context");
    expect(runCalls).toHaveLength(runCount);
  });

  test("starts the full quick-chat UI empty without reading the inherited target transcript", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-hidden-parent-history", kind: "quickChat" }],
      getSessionTranscript: async () => [
        { kind: "user", text: "parent request still running", clientMessageId: "parent-live" },
      ],
    });

    const [panel] = currentQuickPanels();
    if (!panel) throw new Error("quick chat session was not created");
    expect(panel.creationStatus).toBe("ready");
    expect(panel.messages).toEqual([]);
    expect(getSessionTranscriptCalls).not.toContain(panel.sessionId);
  });

  test("keeps parent turns emitted after opening out of the existing quick chat", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-parent-snapshot", kind: "quickChat" }],
    });
    const [quick] = currentQuickPanels();
    if (!quick || !chatProps) throw new Error("parent and quick-chat surfaces were not ready");

    await act(async () => {
      emitStream("engine-a", { type: "session_started", sessionId: "engine-a" });
      emitStream("engine-a", {
        type: "stream_request_start",
        messageId: "parent-after-side-opened",
      });
      emitStream("engine-a", { type: "text_delta", text: "parent context added later" });
      emitStream("engine-a", { type: "turn_complete", reason: "completed" });
    });
    await flushApp(70);

    const parentText = chatProps.messages.flatMap((message) =>
      message.kind === "assistant" ? [message.text] : [],
    );
    const childText = quickChatProps
      .get(quick.sessionId)
      ?.messages.flatMap((message) => (message.kind === "assistant" ? [message.text] : []));
    expect(parentText).toContain("parent context added later");
    expect(childText).not.toContain("parent context added later");
    expect(quickChatProps.get(quick.sessionId)?.busy).toBe(false);
  });

  test("a failed fork can explicitly fall back to a blank quick chat", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-failure", kind: "quickChat" }],
      forkSession: async () => {
        throw new Error("source session is still producing");
      },
    });
    const [failed] = currentQuickPanels();
    if (!failed) throw new Error("failed quick chat was not rendered");
    expect(failed.creationStatus).toBe("error");

    await act(async () => {
      failed.onUseBlank();
      await flushMicrotasks();
    });
    await flushApp();
    const [blank] = currentQuickPanels();
    expect(blank?.creationStatus).toBe("ready");
    expect(blank?.contextMode).toBe("blank");
    expect(blank?.sessionId).not.toBe(failed.sessionId);
    expect(forkSessionCalls).toHaveLength(1);
  });

  test("switching to blank while a fork is pending ignores and cleans the late fork", async () => {
    const pendingFork = deferred<any>();
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-pending", kind: "quickChat" }],
      forkSession: () => pendingFork.promise,
    });
    const [creating] = currentQuickPanels();
    if (!creating) throw new Error("creating quick chat was not rendered");
    expect(creating.creationStatus).toBe("creating");

    await act(async () => {
      creating.onUseBlank();
      await flushMicrotasks();
    });
    await flushApp();
    const [blank] = currentQuickPanels();
    expect(blank.contextMode).toBe("blank");
    expect(blank.creationStatus).toBe("ready");

    pendingFork.resolve({
      sessionId: creating.sessionId,
      mode: "full",
      forkedFrom: {
        sessionId: "engine-a",
        mode: "full",
        sourceEventCount: 1,
        createdAt: 1,
      },
      workspace: { root: "/tmp/repo-a", kind: "main" },
      copiedEventCount: 1,
    });
    await flushApp();
    expect(cleanupQuickChatSessionCalls).toContain(creating.sessionId);
    expect(currentQuickPanels()[0]?.sessionId).toBe(blank.sessionId);
  });

  test("closing a tab while fork is deferred prevents late hydrate and cleans the claim", async () => {
    const pendingFork = deferred<any>();
    const ownerBucket = await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-close-pending", kind: "quickChat" }],
      forkSession: () => pendingFork.promise,
    });
    const [creating] = currentQuickPanels();
    const panel = panelAreaProps.get(ownerBucket);
    if (!creating || !panel) throw new Error("pending quick chat was not rendered");

    await act(async () => {
      panel.setTabs([]);
      panel.setActiveId(null);
      await flushMicrotasks();
    });
    await flushApp();
    expect(currentQuickPanels()).toEqual([]);
    expect(activeQuickChatClaims.has(creating.sessionId)).toBe(false);

    pendingFork.resolve({
      sessionId: creating.sessionId,
      mode: "full",
      forkedFrom: { sessionId: "engine-a", mode: "full", sourceEventCount: 1, createdAt: 1 },
      workspace: { root: "/tmp/repo-a", kind: "main" },
      copiedEventCount: 1,
    });
    await flushApp();

    expect(currentQuickPanels()).toEqual([]);
    expect(cleanupQuickChatSessionCalls).toContain(creating.sessionId);
  });

  test("unmount while fork is deferred prevents late hydrate and cleans the claim", async () => {
    const pendingFork = deferred<any>();
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-unmount-pending", kind: "quickChat" }],
      forkSession: () => pendingFork.promise,
    });
    const [creating] = currentQuickPanels();
    if (!creating) throw new Error("pending quick chat was not rendered");

    await act(async () => {
      root?.unmount();
      await flushMicrotasks();
    });
    root = null;
    expect(activeQuickChatClaims.has(creating.sessionId)).toBe(false);

    pendingFork.resolve({
      sessionId: creating.sessionId,
      mode: "full",
      forkedFrom: { sessionId: "engine-a", mode: "full", sourceEventCount: 1, createdAt: 1 },
      workspace: { root: "/tmp/repo-a", kind: "main" },
      copiedEventCount: 1,
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(currentQuickPanels()).toEqual([]);
    expect(cleanupQuickChatSessionCalls).toContain(creating.sessionId);
  });

  test("a delayed disk page never deletes quick chats owned by main or opened mid-scan", async () => {
    const diskScan = deferred<any>();
    const ownerBucket = await mountApp({
      withNormalSession: false,
      panelTabs: [{ id: "files-1", kind: "files" }],
      listDiskSessions: () => diskScan.promise,
    });

    expect(listDiskSessionsCalls).toBe(1);
    const panel = panelAreaProps.get(ownerBucket);
    if (!panel) throw new Error("panel area was not rendered");

    await act(async () => {
      panel.setTabs([{ id: "quickChat-live", kind: "quickChat" }]);
      panel.setActiveId("quickChat-live");
      await flushMicrotasks();
    });
    await flushApp();

    const [livePanel] = currentQuickPanels();
    if (!livePanel) throw new Error("quick chat session was not created");
    const staleSessionId = "qchat-crash-leftover";

    diskScan.resolve({
      sessions: [
        {
          id: livePanel.sessionId,
          engineSessionId: livePanel.sessionId,
          cwd: "/tmp/repo-a",
          title: "live quick chat",
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: staleSessionId,
          engineSessionId: staleSessionId,
          cwd: "/tmp/repo-a",
          title: "stale quick chat",
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      nextCursor: null,
    });
    await flushApp();

    expect(claimQuickChatSessionCalls).toContain(livePanel.sessionId);
    // Crash-leftover cleanup is a main-process startup responsibility now.
    // The paged sidebar catalog must stay read-only even if an older/mock main
    // leaks qchat rows into a page; it has no ownership claim with which to
    // delete either the stale row or the live row safely.
    expect(cleanupQuickChatSessionCalls).toEqual([]);
  });

  test("two quick chats and a normal chat isolate drafts, text, tools, busy state, and stop", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [
        { id: "quickChat-one", kind: "quickChat" },
        { id: "quickChat-two", kind: "quickChat" },
      ],
    });
    const [quickOne, quickTwo] = currentQuickPanels();
    if (!quickOne || !quickTwo || !chatProps) throw new Error("three chat surfaces were not ready");

    await act(async () => {
      quickOne.onDraftChange("draft-one");
      quickTwo.onDraftChange("draft-two");
      chatProps?.onDraftChange("draft-normal");
      await flushMicrotasks();
    });

    expect(quickChatProps.get(quickOne.sessionId)?.draft).toBe("draft-one");
    expect(quickChatProps.get(quickTwo.sessionId)?.draft).toBe("draft-two");
    expect(chatProps?.draft).toBe("draft-normal");

    const sessions = [
      { id: quickOne.sessionId, text: "text-one", tool: "ToolOne" },
      { id: quickTwo.sessionId, text: "text-two", tool: "ToolTwo" },
      { id: "engine-a", text: "text-normal", tool: "ToolNormal" },
    ];
    await act(async () => {
      for (const session of sessions) {
        emitStream(session.id, { type: "session_started", sessionId: session.id });
        emitStream(session.id, {
          type: "stream_request_start",
          messageId: `assistant-${session.id}`,
        });
        emitStream(session.id, { type: "text_delta", text: session.text });
        emitStream(session.id, {
          type: "tool_use_start",
          toolCall: {
            id: `tool-${session.id}`,
            toolName: session.tool,
            args: { owner: session.id },
          },
        });
      }
    });
    await flushApp(70);

    const surfaces = [
      { props: quickChatProps.get(quickOne.sessionId), text: "text-one", tool: "ToolOne" },
      { props: quickChatProps.get(quickTwo.sessionId), text: "text-two", tool: "ToolTwo" },
      { props: chatProps, text: "text-normal", tool: "ToolNormal" },
    ];
    for (const surface of surfaces) {
      const assistantTexts = surface.props?.messages.flatMap((message) =>
        message.kind === "assistant" ? [message.text] : [],
      );
      const toolNames = surface.props?.messages.flatMap((message) =>
        message.kind === "tool" ? [message.toolName] : [],
      );
      expect(assistantTexts).toEqual([surface.text]);
      expect(toolNames).toEqual([surface.tool]);
      expect(surface.props?.busy).toBe(true);
    }

    await act(async () => {
      quickChatProps.get(quickOne.sessionId)?.onStop();
      await flushMicrotasks();
    });

    expect(cancelCalls).toEqual([quickOne.sessionId]);
    expect(quickChatProps.get(quickOne.sessionId)?.busy).toBe(false);
    expect(quickChatProps.get(quickTwo.sessionId)?.busy).toBe(true);
    expect(chatProps?.busy).toBe(true);
  });

  test("closing a quick-chat tab immediately evicts its buffered transcript state", async () => {
    const ownerBucket = await mountApp({
      withNormalSession: true,
      panelTabs: [
        { id: "quickChat-one", kind: "quickChat" },
        { id: "quickChat-two", kind: "quickChat" },
      ],
    });
    const [quickOne, quickTwo] = currentQuickPanels();
    const panel = panelAreaProps.get(ownerBucket);
    if (!quickOne || !quickTwo || !chatProps || !panel) {
      throw new Error("quick-chat close test surfaces were not ready");
    }

    await act(async () => {
      for (const [sessionId, text] of [
        [quickOne.sessionId, "one-kept-until-close"],
        [quickTwo.sessionId, "two-must-survive"],
        ["engine-a", "normal-must-survive"],
      ]) {
        emitStream(sessionId, { type: "stream_request_start", messageId: `msg-${sessionId}` });
        emitStream(sessionId, { type: "text_delta", text });
      }
    });
    await flushApp(70);

    // Leave one more event buffered inside quickOne's 50ms coalescer window.
    await act(async () => {
      emitStream(quickOne.sessionId, { type: "text_delta", text: "orphan-buffer" });
    });

    const cleanup = deferred<{ deleted: boolean }>();
    (window.codeshell as any).cleanupQuickChatSession = async (
      sessionId: string,
      claimId: string,
    ) => {
      cleanupQuickChatSessionCalls.push(sessionId);
      if (activeQuickChatClaims.get(sessionId) === claimId) {
        activeQuickChatClaims.delete(sessionId);
      }
      return cleanup.promise;
    };
    await act(async () => {
      panel.setTabs((tabs) => tabs.filter((tab) => tab.id !== "quickChat-one"));
      await flushMicrotasks();
    });
    await flushApp();

    expect(cleanupQuickChatSessionCalls).toEqual([quickOne.sessionId]);
    expect(quickChatProps.has(quickOne.sessionId)).toBe(false);

    // Neither the buffered event nor a later event from the deleted engine may
    // revive the old bucket while main-side deletion is still pending.
    await act(async () => {
      emitStream(quickOne.sessionId, { type: "text_delta", text: "late-orphan" });
      emitStream("engine-a", {
        type: "stream_request_start",
        messageId: "parent-after-side-close",
      });
      emitStream("engine-a", { type: "text_delta", text: "parent-late-stays-parent" });
    });
    await flushApp(70);
    expect(quickChatProps.has(quickOne.sessionId)).toBe(false);
    expect(
      quickChatProps
        .get(quickTwo.sessionId)
        ?.messages.some(
          (message) =>
            message.kind === "assistant" &&
            (message.text.includes("late-orphan") || message.text.includes("parent-late")),
        ),
    ).toBe(false);
    expect(
      quickChatProps
        .get(quickTwo.sessionId)
        ?.messages.some(
          (message) => message.kind === "assistant" && message.text === "two-must-survive",
        ),
    ).toBe(true);
    expect(
      chatProps.messages.some(
        (message) =>
          message.kind === "assistant" && message.text.includes("parent-late-stays-parent"),
      ),
    ).toBe(true);
    expect(
      chatProps.messages.some(
        (message) => message.kind === "assistant" && message.text.includes("late-orphan"),
      ),
    ).toBe(false);

    // Reusing the same panel tab id must allocate a fresh, empty transcript.
    await act(async () => {
      panel.setTabs((tabs) => [...tabs, { id: "quickChat-one", kind: "quickChat" }]);
      await flushMicrotasks();
    });
    await flushApp();
    const replacement = currentQuickPanels().find(
      (candidate) => candidate.sessionId !== quickTwo.sessionId,
    );
    if (!replacement) throw new Error("replacement quick chat was not created");
    expect(replacement.sessionId).not.toBe(quickOne.sessionId);
    expect(replacement.messages).toEqual([]);

    cleanup.resolve({ deleted: true });
    await flushApp();
  });

  test("retries transient main-process cleanup failures when a quick-chat tab closes", async () => {
    const ownerBucket = await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-cleanup-retry", kind: "quickChat" }],
    });
    const [quick] = currentQuickPanels();
    const panel = panelAreaProps.get(ownerBucket);
    if (!quick || !panel) throw new Error("quick-chat cleanup surface was not ready");

    let attempts = 0;
    (window.codeshell as any).cleanupQuickChatSession = async (
      sessionId: string,
      claimId: string,
    ) => {
      attempts += 1;
      cleanupQuickChatSessionCalls.push(sessionId);
      if (attempts < 3) throw new Error("temporary cleanup failure");
      if (activeQuickChatClaims.get(sessionId) === claimId) {
        activeQuickChatClaims.delete(sessionId);
      }
      return { deleted: true };
    };

    await act(async () => {
      panel.setTabs([]);
      panel.setActiveId(null);
      await flushMicrotasks();
    });
    await flushApp(350);

    expect(cleanupQuickChatSessionCalls).toEqual([
      quick.sessionId,
      quick.sessionId,
      quick.sessionId,
    ]);
    expect(activeQuickChatClaims.has(quick.sessionId)).toBe(false);
  });

  test("late composer setters cannot restore state after close or replacement", async () => {
    const ownerBucket = await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-late-composer", kind: "quickChat" }],
    });
    const [oldQuick] = currentQuickPanels();
    const panel = panelAreaProps.get(ownerBucket);
    if (!oldQuick || !panel) throw new Error("quick-chat composer was not ready");
    const lateDraft = oldQuick.onDraftChange;
    const lateAttachments = oldQuick.onAttachmentsChange;
    const lateModel = oldQuick.onModelChange;

    await act(async () => {
      panel.setTabs([]);
      panel.setActiveId(null);
      await flushMicrotasks();
    });
    await flushApp();
    expect(currentQuickPanels()).toEqual([]);

    await act(async () => {
      lateDraft("late private transcript");
      lateAttachments([
        {
          id: "late-image",
          name: "late.png",
          mime: "image/png",
          dataUrl: "data:image/png;base64,aA==",
          size: 1,
        },
      ]);
      lateModel({ key: "late-model", label: "Late", provider: "test" });
      panel.setTabs([{ id: "quickChat-late-composer", kind: "quickChat" }]);
      await flushMicrotasks();
    });
    await flushApp();

    const [replacement] = currentQuickPanels();
    if (!replacement) throw new Error("replacement quick chat was not created");
    expect(replacement.sessionId).not.toBe(oldQuick.sessionId);
    expect(replacement.draft).toBe("");
    expect(replacement.attachments).toEqual([]);
    expect(replacement.activeModelKey).not.toBe("late-model");
  });

  test("late approvals and AskUser from a closed quick chat fail closed while parent approval routes normally", async () => {
    const ownerBucket = await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-close-approval", kind: "quickChat" }],
    });
    const [closed] = currentQuickPanels();
    const panel = panelAreaProps.get(ownerBucket);
    if (!closed || !panel || !chatProps) throw new Error("quick chat close surface was not ready");

    await act(async () => {
      panel.setTabs([]);
      panel.setActiveId(null);
      await flushMicrotasks();
    });
    await flushApp();
    expect(currentQuickPanels()).toEqual([]);

    await act(async () => {
      emitApproval(approvalEnvelope(closed.sessionId, "late-tool-closed"));
      emitApproval(approvalEnvelope(closed.sessionId, "late-ask-closed", "__ask_user__"));
      emitApproval(approvalEnvelope("engine-a", "parent-tool-after-close"));
      await flushMicrotasks();
    });
    await flushApp();

    expect(chatProps.pendingApproval?.requestId).toBe("parent-tool-after-close");
    expect(
      chatProps.messages.some(
        (message) => message.kind === "ask_user" && message.requestId === "late-ask-closed",
      ),
    ).toBe(false);
    expect(approveCalls.map((args) => args.slice(0, 3))).toEqual([
      [closed.sessionId, "late-tool-closed", "deny"],
      [closed.sessionId, "late-ask-closed", "deny"],
    ]);
  });

  test("late approvals and AskUser from a replaced quick chat cannot enter its replacement or parent", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [{ id: "quickChat-replace-approval", kind: "quickChat" }],
    });
    const [oldQuick] = currentQuickPanels();
    if (!oldQuick || !chatProps) throw new Error("quick chat replacement surface was not ready");

    await act(async () => {
      oldQuick.onUseBlank();
      await flushMicrotasks();
    });
    await flushApp();
    const [replacement] = currentQuickPanels();
    if (!replacement) throw new Error("replacement quick chat was not ready");
    expect(replacement.sessionId).not.toBe(oldQuick.sessionId);

    await act(async () => {
      emitApproval(approvalEnvelope(oldQuick.sessionId, "late-tool-replaced"));
      emitApproval(approvalEnvelope(oldQuick.sessionId, "late-ask-replaced", "__ask_user__"));
      emitApproval(approvalEnvelope(replacement.sessionId, "replacement-tool"));
      emitApproval(approvalEnvelope(replacement.sessionId, "replacement-ask", "__ask_user__"));
      await flushMicrotasks();
    });
    await flushApp();

    const currentReplacement = quickChatProps.get(replacement.sessionId);
    expect(currentReplacement?.pendingApproval?.requestId).toBe("replacement-tool");
    expect(
      currentReplacement?.messages.flatMap((message) =>
        message.kind === "ask_user" ? [message.requestId] : [],
      ),
    ).toEqual(["replacement-ask"]);
    expect(
      chatProps.messages.some(
        (message) =>
          message.kind === "ask_user" &&
          (message.requestId === "late-ask-replaced" || message.requestId === "replacement-ask"),
      ),
    ).toBe(false);
    expect(chatProps.pendingApproval?.requestId).not.toBe("late-tool-replaced");
    expect(approveCalls.map((args) => args.slice(0, 3))).toEqual([
      [oldQuick.sessionId, "late-tool-replaced", "deny"],
      [oldQuick.sessionId, "late-ask-replaced", "deny"],
    ]);
  });

  test("tool approvals stay on their owning quick or normal session", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [
        { id: "quickChat-one", kind: "quickChat" },
        { id: "quickChat-two", kind: "quickChat" },
      ],
    });
    const [quickOne, quickTwo] = currentQuickPanels();
    if (!quickOne || !quickTwo || !chatProps) throw new Error("three chat surfaces were not ready");

    await act(async () => {
      emitApproval(approvalEnvelope("engine-a", "approval-normal"));
      emitApproval(approvalEnvelope(quickOne.sessionId, "approval-one"));
      emitApproval(approvalEnvelope(quickTwo.sessionId, "approval-two"));
      await flushMicrotasks();
    });
    await flushApp();

    expect(chatProps?.pendingApproval?.requestId).toBe("approval-normal");
    expect(quickChatProps.get(quickOne.sessionId)?.pendingApproval?.requestId).toBe("approval-one");
    expect(quickChatProps.get(quickTwo.sessionId)?.pendingApproval?.requestId).toBe("approval-two");

    for (const [sessionId, getDecide] of [
      ["engine-a", () => chatProps?.onApprovalDecide],
      [quickOne.sessionId, () => quickChatProps.get(quickOne.sessionId)?.onApprovalDecide],
      [quickTwo.sessionId, () => quickChatProps.get(quickTwo.sessionId)?.onApprovalDecide],
    ] as const) {
      const decide = getDecide();
      if (!decide) throw new Error(`missing approval callback for ${sessionId}`);
      await act(async () => {
        decide("approve");
        await flushMicrotasks();
      });
    }

    // A click is a person's decision, so it goes out in the marked object form.
    const clicked = (sessionId: string, requestId: string) => [
      { sessionId, requestId, decision: "approve", manual: true },
    ];
    expect(approveCalls).toEqual([
      clicked("engine-a", "approval-normal"),
      clicked(quickOne.sessionId, "approval-one"),
      clicked(quickTwo.sessionId, "approval-two"),
    ]);
  });

  test("asynchronous answers stay pending until accepted and can retry a failed delivery", async () => {
    await mountApp({ withNormalSession: true, panelTabs: [] });
    const question = approvalEnvelope("engine-a", "ask-async", "__ask_user__");
    question.source = "external-runtime";
    question.request.args = { ...question.request.args, asynchronous: true };
    await act(async () => {
      emitApproval(question);
      await flushMicrotasks();
    });
    let reject!: (error: Error) => void;
    let resolve!: () => void;
    let attempts = 0;
    const failed = new Promise<void>((_yes, no) => {
      reject = no;
    });
    const accepted = new Promise<void>((yes) => {
      resolve = yes;
    });
    const mirrored: unknown[] = [];
    (window.codeshell as any).approve = (...args: unknown[]) => {
      approveCalls.push(args);
      return ++attempts === 1 ? failed : accepted;
    };
    (window.codeshell.mobileRemote as any).notifyApprovalResolved = async (env: unknown) => {
      mirrored.push(env);
    };
    const answer = () =>
      chatProps?.messages.find(
        (message) => message.kind === "ask_user" && message.requestId === "ask-async",
      );
    let submission: Promise<unknown>;
    await act(async () => {
      submission = Promise.resolve(chatProps!.onAskUserAnswer!("ask-async", "Read only")).catch(
        (error) => error,
      );
      await flushMicrotasks();
    });
    expect(answer()).toMatchObject({ asynchronous: true });
    expect(answer()).not.toHaveProperty("answer");
    expect(mirrored).toEqual([]);
    await act(async () => {
      reject(new Error("Connection interrupted"));
      await submission;
      await flushMicrotasks();
    });
    expect(answer()).not.toHaveProperty("answer");
    await act(async () => {
      submission = Promise.resolve(chatProps!.onAskUserAnswer!("ask-async", "Read only"));
      await flushMicrotasks();
    });
    expect(answer()).not.toHaveProperty("answer");
    await act(async () => {
      resolve();
      await submission;
      await flushMicrotasks();
    });
    expect(answer()).toMatchObject({ answer: "Read only" });
    expect(mirrored).toEqual([
      {
        requestId: "ask-async",
        sessionId: "engine-a",
        approved: true,
        answer: "Read only",
      },
    ]);
    const typed = {
      sessionId: "engine-a",
      requestId: "ask-async",
      decision: "approve",
      answer: "Read only",
      manual: true,
    };
    expect(approveCalls).toEqual([[typed], [typed]]);
  });

  for (const reason of ["Approval expired", "Approval already resolved on another device"]) {
    test(`a rejected AskUser RPC does not mark the answer accepted: ${reason}`, async () => {
      await mountApp({ withNormalSession: true, panelTabs: [] });
      const question = approvalEnvelope("engine-a", "rejected-ask", "__ask_user__");
      await act(async () => {
        emitApproval(question);
        await flushMicrotasks();
      });
      const mirrored: unknown[] = [];
      (window.codeshell as any).approve = async () => ({
        error: { code: -32602, message: reason },
      });
      window.codeshell.mobileRemote.notifyApprovalResolved = async (env) => {
        mirrored.push(env);
      };
      await act(async () => {
        await expect(chatProps!.onAskUserAnswer!(question.requestId, "Read only")).rejects.toThrow(
          reason,
        );
        await flushMicrotasks();
      });
      expect(
        chatProps?.messages.find(
          (message) => message.kind === "ask_user" && message.requestId === question.requestId,
        ),
      ).not.toHaveProperty("answer");
      expect(mirrored).toEqual([]);
    });
  }

  test("accepted native answers use Core's authoritative resolution without an imprecise mirror", async () => {
    await mountApp({ withNormalSession: true, panelTabs: [] });
    const question = approvalEnvelope("engine-a", "native-ask", "__ask_user__");
    await act(async () => {
      emitApproval(question);
      await flushMicrotasks();
    });
    const mirrored: unknown[] = [];
    window.codeshell.mobileRemote.notifyApprovalResolved = async (env) => {
      mirrored.push(env);
    };
    await act(async () => {
      await chatProps!.onAskUserAnswer!(question.requestId, "Read only");
      await flushMicrotasks();
    });
    expect(
      chatProps?.messages.find(
        (message) => message.kind === "ask_user" && message.requestId === question.requestId,
      ),
    ).toMatchObject({ answer: "Read only" });
    expect(mirrored).toEqual([]);
  });

  test("AskUser prompts and answers stay on their owning quick or normal session", async () => {
    await mountApp({
      withNormalSession: true,
      panelTabs: [
        { id: "quickChat-one", kind: "quickChat" },
        { id: "quickChat-two", kind: "quickChat" },
      ],
    });
    const [quickOne, quickTwo] = currentQuickPanels();
    if (!quickOne || !quickTwo || !chatProps) throw new Error("three chat surfaces were not ready");

    await act(async () => {
      emitApproval(approvalEnvelope("engine-a", "ask-normal", "__ask_user__"));
      emitApproval(approvalEnvelope(quickOne.sessionId, "ask-one", "__ask_user__"));
      emitApproval(approvalEnvelope(quickTwo.sessionId, "ask-two", "__ask_user__"));
      await flushMicrotasks();
    });

    const askIds = (messages: Message[] | undefined) =>
      messages?.flatMap((message) => (message.kind === "ask_user" ? [message.requestId] : []));
    expect(askIds(chatProps?.messages)).toEqual(["ask-normal"]);
    expect(askIds(quickChatProps.get(quickOne.sessionId)?.messages)).toEqual(["ask-one"]);
    expect(askIds(quickChatProps.get(quickTwo.sessionId)?.messages)).toEqual(["ask-two"]);

    for (const [sessionId, requestId, answer, getAnswer] of [
      ["engine-a", "ask-normal", "answer-normal", () => chatProps?.onAskUserAnswer],
      [
        quickOne.sessionId,
        "ask-one",
        "answer-one",
        () => quickChatProps.get(quickOne.sessionId)?.onAskUserAnswer,
      ],
      [
        quickTwo.sessionId,
        "ask-two",
        "answer-two",
        () => quickChatProps.get(quickTwo.sessionId)?.onAskUserAnswer,
      ],
    ] as const) {
      const answerRequest = getAnswer();
      if (!answerRequest) throw new Error(`missing AskUser callback for ${sessionId}`);
      await act(async () => {
        answerRequest(requestId, answer);
        await flushMicrotasks();
      });
    }

    const typed = (sessionId: string, requestId: string, answer: string) => [
      { sessionId, requestId, decision: "approve", answer, manual: true },
    ];
    expect(approveCalls).toEqual([
      typed("engine-a", "ask-normal", "answer-normal"),
      typed(quickOne.sessionId, "ask-one", "answer-one"),
      typed(quickTwo.sessionId, "ask-two", "answer-two"),
    ]);

    const answers = (messages: Message[] | undefined) =>
      messages?.flatMap((message) =>
        message.kind === "ask_user" ? [{ id: message.requestId, answer: message.answer }] : [],
      );
    expect(answers(chatProps?.messages)).toEqual([{ id: "ask-normal", answer: "answer-normal" }]);
    expect(answers(quickChatProps.get(quickOne.sessionId)?.messages)).toEqual([
      { id: "ask-one", answer: "answer-one" },
    ]);
    expect(answers(quickChatProps.get(quickTwo.sessionId)?.messages)).toEqual([
      { id: "ask-two", answer: "answer-two" },
    ]);
  });
});
