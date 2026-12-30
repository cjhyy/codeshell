import { WorkbenchTranscript, WorkbenchWelcome } from "./WorkbenchTranscript.js";
import { submitWorkbenchPanelPrompt } from "./workbench-panel-prompt.js";
import { localizedPanelTitle } from "./panel-title.js";
import { sessionStatusLabel, useWorkbenchLanguage } from "./workbench-i18n.js";
import {
  WorkbenchCommands,
  useWorkbenchCommandKeys,
  type CommandView,
  type WorkbenchCommand,
} from "./WorkbenchCommands.js";
import { NavigationPrompt } from "./NavigationPrompt.js";
import { LogoutPrompt } from "./LogoutPrompt.js";
import { EnvironmentMenu } from "./EnvironmentMenu.js";
import React from "react";
import { Devices } from "./Devices.js";
import { CloudAccountControls, type CloudAccountControlsProps } from "./CloudAccountControls.js";
import type { HubSettingsSection } from "./HubSettings.js";
import { CloudHistory, type CloudProjectTool } from "./CloudWorkbenchPage.js";
import { HubSessions, useHistoryActionFocus } from "./HubSessions.js";
import { usePanelDock } from "./usePanelDock.js";
import { WebConversationFind } from "./WebConversationFind.js";
import { WorkbenchNav, WorkspaceTools } from "./WorkbenchNav.js";
import { WorkbenchTitle, WorkspaceActions } from "./WorkbenchTopbar.js";
import {
  HubSettings,
  HubFiles,
  HubModelTraces,
  HubLinks,
  HubPanels,
  PanelHost,
  RemoteTerminal,
} from "./deferred-workbench-pages.js";
import { PanelSessionBar } from "./PanelSessionBar.js";
import type { ManagedPanel } from "../src/panels.js";
import { isCompactInvocation } from "./useSessionCompaction.js";
import { ComposerInput } from "./ComposerInput.js";
import { connectionModelLabel } from "./configuration.js";
import { sessionTitle } from "./chat.js";
import type { WorkbenchController, WorkbenchNavigation } from "./workbench-types.js";
import { useWorkbenchNavigation } from "./useWorkbenchNavigation.js";
import { getApiProject } from "./api-context.js";
import { useLatestMessages } from "./useLatestMessages.js";
import { useTranscriptWindow } from "./useTranscriptWindow.js";
import { hubSessionRows, type HubSessionRow } from "./hub-session/rows.js";
import type { ChatItem } from "../src/lib/streamReducer.js";
import { TurnQueueList } from "./TurnQueueList.js";
import { ProjectSessionNavigation } from "./ProjectSessionNavigation.js";
import {
  ConnectionBanner,
  submitsOnEnter,
  useComposerFileTransfer,
  useComposerHistory,
} from "./composer-input.js";
import type { SessionSummary } from "./protocol.js";
import { WorkbenchIcon } from "./workbench-icons.js";
import { ThemeToggle } from "./ThemeToggle.js";
import { ApprovalJumpBar, useApprovalOffscreen } from "./ApprovalJumpBar.js";
import {
  WebSessionRow,
  SessionPinButton,
  SessionSidebarHeader,
  useSessionSidebar,
} from "./SessionSidebarTools.js";
import { DesktopHome, CloudWelcome } from "./WorkspaceHome.js";
import "./app.css";
import "./workbench-desktop.css";
import "./workspace-home.css";
import { WebSessionBrowser, ConversationOutline } from "./WebSessionBrowser.js";
import "./web-workspace.css";
import "./cloud-workspace.css";
import "./workspace-tools.css";

export { submitWorkbenchPanelPrompt } from "./workbench-panel-prompt.js";

export function Workbench({
  controller,
  desktopHome = false,
  onReturnToCloud,
  computerName,
  onBackToProjects,
  onAccountSettings,
  showConnectionStatus = true,
  onChat,
  onComputers,
  projectName,
  cloudAccount,
  renderAccountControl,
}: {
  controller: WorkbenchController;
  desktopHome?: boolean;
  onReturnToCloud?: () => void;
  computerName?: string;
  onBackToProjects?: (tool?: CloudProjectTool) => void;
  onAccountSettings?: () => void;
  showConnectionStatus?: boolean;
  onChat?: () => void;
  onComputers?: () => void;
  projectName?: string;
  cloudAccount?: CloudAccountControlsProps;
  renderAccountControl?: (navigation: WorkbenchNavigation) => React.ReactNode;
}) {
  const { language, translate } = useWorkbenchLanguage();
  const {
    connection,
    sessions,
    activeId,
    chat,
    draft,
    files,
    uploading,
    workerNote,
    replayNote,
    error,
    workspaceCwd,
    workspaceName,
    configuration,
    configurationVersion,
    sessionsVersion,
    localDrafts,
    running,
    title,
    approvalCount,
    onAuthLost,
    refreshSessions,
    refreshConfiguration,
    session,
  } = controller;
  const feed = controller.sessionFeed;
  const feedRows = React.useMemo(() => feed && hubSessionRows(feed), [feed]);
  const composerHistory = useComposerHistory(
    JSON.stringify([controller.workspaceKey, activeId]),
    controller.loading
      ? []
      : (feedRows ?? (!chat.sessionId || chat.sessionId === activeId ? chat.items : [])),
    draft,
    controller.setDraft,
  );
  const workbenchRoot = React.useRef<HTMLDivElement>(null);
  const [commandView, setCommandView] = React.useState<CommandView | null>(null);
  // Cross-workspace rows participate in recent history and search only. Never
  // give a foreign id to the session transport, files, approvals or Panels.
  const links = new Map(controller.relatedConversations?.map((row) => [row.key, row]));
  const recentSessions: SessionSummary[] = !links.size
    ? sessions
    : [
        ...sessions,
        ...Array.from(links.values(), (row) => ({
          sessionId: row.key,
          title: row.title,
          cwd: "",
          startedAt: row.updated,
          lastActiveAt: row.updated,
          model: "",
          status: "completed",
          turnCount: 0,
        })),
      ].sort((a, b) => (b.lastActiveAt ?? b.startedAt) - (a.lastActiveAt ?? a.startedAt));
  const navigationSessions = controller.navigationSessions ?? recentSessions;
  const sessionSidebar = useSessionSidebar(
    controller.workspaceKey,
    recentSessions,
    navigationSessions,
  );
  const hub = controller.workspaceApi;
  const plainChat = controller.host === "cloud-chat";
  const websiteComputer = desktopHome && !!onReturnToCloud;
  const websiteConversation = plainChat || websiteComputer;
  const websiteProject = Boolean(renderAccountControl && onComputers && hub && !websiteComputer);
  const sharedHistory = websiteProject && controller.relatedConversations !== undefined;
  const [manageProject, setManageProject] = React.useState(false);
  const attachments = hub || controller.composerAttachments === true;
  const fileTransfer = useComposerFileTransfer(
    attachments && !controller.uploadBusy && connection === "open" && !controller.readOnly,
    controller.addFiles,
  );
  const currentController = React.useRef(controller);
  currentController.current = controller;
  const hostLabel = plainChat
    ? translate("cloud")
    : controller.host === "desktop"
      ? translate("desktop")
      : translate("server");
  const managementHost = controller.host === "desktop" ? "desktop" : "server";
  const [devicesOpen, setDevicesOpen] = React.useState(false);
  const historyFocus = useHistoryActionFocus();
  const historyHandoff = React.useRef<{
    request: ReturnType<typeof historyFocus.capture>;
    id: string;
    workspace: string;
  } | null>(null);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const approvalAnchor = React.useRef<HTMLDivElement>(null);
  const cameraInput = React.useRef<HTMLInputElement>(null);
  const devicesOpener = React.useRef<HTMLButtonElement>(null);
  const [logoutOpen, setLogoutOpen] = React.useState(false);
  const navigation = useWorkbenchNavigation(
    controller.workspaceKey,
    controller.host === "desktop" || plainChat
      ? undefined
      : { projectId: getApiProject(), sessionId: activeId },
    desktopHome && !websiteComputer,
  );
  const {
    route,
    dirty: navigationDirty,
    setDirty: setNavigationDirty,
    pending: pendingNavigation,
    guard: requestNavigation,
  } = navigation;
  const view = plainChat && route.view !== "history" ? "chat" : route.view;
  React.useEffect(() => {
    if (view !== "history") setManageProject(false);
  }, [view]);
  const settingsSection = route.section ?? "overview";
  // A Panel belongs to the project and conversation selected when it was opened,
  // not whichever conversation the user happens to be reading now.
  const [retainedPanel, setRetainedPanel] = React.useState<{
    panel: ManagedPanel;
    workspaceKey: string;
    sessionId?: string;
    sessionTitle: string;
  }>();
  const openedPanel =
    retainedPanel?.workspaceKey === controller.workspaceKey ? retainedPanel : undefined;
  const openedPanelRef = React.useRef(openedPanel);
  openedPanelRef.current = openedPanel;
  const [pageDirty, setPageDirty] = React.useState(false);
  const [panelDirty, setPanelDirty] = React.useState(false);
  const [bindingPending, setBindingPending] = React.useState("");
  const [bindingError, setBindingError] = React.useState("");
  const bindingOperation = React.useRef(0);
  const panelEntrySession = React.useRef<
    { workspace: string; sessionId?: string; title: string } | undefined
  >(undefined);
  const panelVisible =
    view === "panel" &&
    !!openedPanel &&
    route.panel?.id === openedPanel.panel.id &&
    route.panel.revision === openedPanel.panel.revision;
  const panelDock = usePanelDock(
    panelVisible,
    !!route.preview || !!controller.subagentView,
    openedPanel && `${openedPanel.workspaceKey}\0${openedPanel.panel.id}`,
  );
  const chatVisible = view === "chat" || panelDock.docked;
  React.useEffect(() => {
    setNavigationDirty(pageDirty || (panelVisible && panelDirty));
  }, [pageDirty, panelVisible, panelDirty, setNavigationDirty]);
  React.useEffect(() => {
    bindingOperation.current++;
    setRetainedPanel(undefined);
    setBindingPending("");
    setBindingError("");
    setPanelDirty(false);
    setPageDirty(false);
    panelEntrySession.current = undefined;
  }, [controller.workspaceKey]);
  React.useEffect(() => {
    // Browser history may refer to an instance that was explicitly replaced.
    // Never silently recreate that old grant or reuse its conversation binding.
    if (view === "panel" && !panelVisible) navigation.replace({ view: "panels" });
  }, [view, panelVisible]);
  const setView = (view: typeof route.view) => navigation.navigate({ view });
  const [narrow, setNarrow] = React.useState(() => window.matchMedia("(max-width: 760px)").matches);
  const web = !narrow && (desktopHome || !!onComputers);
  const [sidebarOpen, setSidebarOpen] = React.useState(
    () => !window.matchMedia("(max-width: 760px)").matches,
  );
  const sidebarRef = React.useRef<HTMLDivElement>(null);
  const sidebarBackdropRef = React.useRef<HTMLDivElement>(null);
  const sidebarToggleRef = React.useRef<HTMLButtonElement>(null);
  const sidebarCloseFocus = React.useRef<{
    source: HTMLElement;
    workspace: string;
    cancelled: boolean;
  } | null>(null);
  const messageListId = React.useId();
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const latest = useLatestMessages({
    items: feedRows ?? chat.items,
    scope: JSON.stringify([controller.workspaceKey, activeId]),
    connection,
    loading: Boolean(controller.loading),
    active: chatVisible,
    approvalCount: controller.approvals.length,
  });
  const transcript = useTranscriptWindow<ChatItem | HubSessionRow>({
    items: feedRows ?? chat.items,
    scope: JSON.stringify([controller.workspaceKey, activeId]),
    loading: Boolean(controller.loading) || feed?.phase === "loading",
    listRef: latest.listRef,
    pauseFollowing: latest.pauseFollowing,
  });
  React.useLayoutEffect(() => {
    const handoff = historyHandoff.current;
    if (!handoff) return;
    if (view !== "chat" || narrow || handoff.workspace !== controller.workspaceKey) {
      historyHandoff.current = null;
      historyFocus.finish(handoff.request, null);
    } else if (activeId === handoff.id) {
      historyHandoff.current = null;
      historyFocus.finish(handoff.request, latest.listRef.current);
    }
  }, [activeId, controller.workspaceKey, historyFocus, latest.listRef, narrow, view]);
  React.useLayoutEffect(() => {
    if (sidebarOpen) return;
    const intent = sidebarCloseFocus.current;
    sidebarCloseFocus.current = null;
    const active = document.activeElement;
    if (
      intent &&
      !intent.cancelled &&
      intent.workspace === controller.workspaceKey &&
      narrow &&
      !sidebarOpen &&
      !devicesOpen &&
      (active === intent.source || active === document.body || !active?.isConnected)
    )
      sidebarToggleRef.current?.focus();
  }, [narrow, sidebarOpen, devicesOpen, controller.workspaceKey]);

  React.useEffect(() => {
    const media = window.matchMedia("(max-width: 760px)");
    const change = () => {
      const source = document.activeElement;
      sidebarCloseFocus.current =
        media.matches && source instanceof HTMLElement && sidebarRef.current?.contains(source)
          ? { source, workspace: controller.workspaceKey, cancelled: false }
          : null;
      setNarrow(media.matches);
      setSidebarOpen(!media.matches);
    };
    const handoff = (event: Event) => {
      const target =
        event instanceof FocusEvent && event.type === "focusout"
          ? event.relatedTarget
          : event.target;
      if (!(target instanceof Node) || (target === document.body && event.type !== "pointerdown"))
        return;
      if (event.type === "pointerdown" && target === sidebarBackdropRef.current) return;
      // Closing a mobile rail makes the main area non-inert in the same commit.
      // Retain its actual focused source until the toggle can accept focus again.
      if (
        event.type === "focusin" &&
        target instanceof HTMLElement &&
        sidebarRef.current?.contains(target)
      ) {
        sidebarCloseFocus.current = {
          source: target,
          workspace: controller.workspaceKey,
          cancelled: false,
        };
        return;
      }
      const intent = sidebarCloseFocus.current;
      if (intent && !intent.source.contains(target)) intent.cancelled = true;
    };
    const blur = () => {
      if (sidebarCloseFocus.current) sidebarCloseFocus.current.cancelled = true;
    };
    media.addEventListener("change", change);
    document.addEventListener("pointerdown", handoff, true);
    document.addEventListener("focusin", handoff, true);
    document.addEventListener("focusout", handoff, true);
    window.addEventListener("blur", blur);
    return () => {
      sidebarCloseFocus.current = null;
      media.removeEventListener("change", change);
      document.removeEventListener("pointerdown", handoff, true);
      document.removeEventListener("focusin", handoff, true);
      document.removeEventListener("focusout", handoff, true);
      window.removeEventListener("blur", blur);
    };
  }, [controller.workspaceKey]);

  React.useEffect(() => {
    if (!narrow || !sidebarOpen) return;
    const sidebar = sidebarRef.current;
    sidebar?.querySelector<HTMLButtonElement>("button")?.focus();
    const onKey = (event: KeyboardEvent) => {
      // A native modal above the sidebar owns Escape and focus traversal.
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        setSidebarOpen(false);
        sidebarToggleRef.current?.focus();
      } else if (event.key === "Tab") {
        const buttons = Array.from(
          sidebar?.querySelectorAll<HTMLElement>(
            'button:not(:disabled), select:not(:disabled), input:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex]:not([tabindex="-1"])',
          ) ?? [],
        ).filter((element) => element.getClientRects().length > 0);
        const first = buttons?.[0];
        const last = buttons?.[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [narrow, sidebarOpen]);

  const closeMobileSidebar = () => {
    if (narrow) {
      const source = document.activeElement;
      if (sidebarOpen && source instanceof HTMLElement && source !== document.body)
        sidebarCloseFocus.current = {
          source,
          workspace: controller.workspaceKey,
          cancelled: false,
        };
      setSidebarOpen(false);
      sidebarToggleRef.current?.focus();
    }
  };

  const openSettings = (section: HubSettingsSection, returnTo?: "chat" | "settings") => {
    if (view === "settings" && settingsSection === section) {
      closeMobileSidebar();
      return;
    }
    requestNavigation(() => {
      navigation.navigate({ view: "settings", section, ...(returnTo ? { returnTo } : {}) });
      closeMobileSidebar();
    });
  };

  const openFiles = (path?: string) =>
    requestNavigation(() => {
      navigation.navigate({ view: "files", files: { folder: "", path, reveal: Boolean(path) } });
      closeMobileSidebar();
    });
  // Keep settled Markdown memoized while typing, but always use current
  // navigation guards and viewport behavior when a file reference is opened.
  const openFilesHandler = React.useRef(openFiles);
  openFilesHandler.current = openFiles;
  const openMessageFile = React.useCallback((path: string) => openFilesHandler.current(path), []);
  React.useEffect(() => {
    if (
      !navigationDirty &&
      !openedPanel &&
      !panelDirty &&
      !bindingPending &&
      !controller.uploadBusy &&
      !controller.hasUnsent
    )
      return;
    const onUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [
    navigationDirty,
    openedPanel,
    panelDirty,
    bindingPending,
    controller.uploadBusy,
    controller.hasUnsent,
  ]);

  const guardWorkspaceNavigation = (action: () => void, targetWorkspace?: string | null) =>
    requestNavigation(() => {
      if (
        targetWorkspace !== undefined &&
        targetWorkspace !== workspaceCwd &&
        !confirmPanelReplacement()
      )
        return;
      action();
    });
  const leaveWorkspace = (action: () => void) => {
    // This guard may be called from account settings while the workbench is
    // retained but hidden. A native confirmation remains visible in that case.
    if (
      (navigationDirty ||
        controller.hasUnsent ||
        controller.uploadBusy ||
        bindingPending ||
        openedPanel) &&
      !window.confirm(translate("leaveWorkspace"))
    )
      return;
    action();
  };
  const openConversation = (action: () => void, targetWorkspace?: string | null) =>
    guardWorkspaceNavigation(() => {
      setView("chat");
      closeMobileSidebar();
      latest.resume();
      action();
    }, targetWorkspace);
  const openSession = (
    id: string,
    intent?: ReturnType<typeof historyFocus.capture>,
    cwd?: string | null,
  ) => {
    const link = links.get(id);
    if (link) {
      const go = () => {
        closeMobileSidebar();
        link.open();
      };
      if (plainChat) openConversation(go);
      else leaveWorkspace(go);
      return;
    }
    if (historyHandoff.current) historyFocus.finish(historyHandoff.current.request, null);
    historyHandoff.current = null;
    // A keyboard-opened history row is removed by this navigation. Keep that
    // actual intent through the selected-session commit, not later replay.
    if (intent && !narrow)
      historyHandoff.current = {
        request: historyFocus.adopt(intent),
        id,
        workspace: controller.workspaceKey,
      };
    openConversation(
      () => void controller.selectSession(id),
      cwd !== undefined ? cwd : navigationSessions.find((item) => item.sessionId === id)?.cwd,
    );
  };
  const renderNavigationSession = (item: SessionSummary) => {
    const link = links.get(item.sessionId);
    if (link)
      return (
        <li key={link.key}>
          <button
            type="button"
            className="session related-conversation"
            onClick={() => openSession(link.key)}
          >
            <span className="session-title">{link.title}</span>
            <span className="session-meta">{link.source}</span>
          </button>
        </li>
      );
    const active = item.sessionId === activeId;
    const label = active
      ? item.customTitle || chat.title || item.title || sessionTitle(chat, item.sessionId)
      : item.customTitle || item.title || item.preview?.trim() || item.sessionId.slice(0, 8);
    const pending = approvalCount(item.sessionId);
    const status = pending
      ? translate("pendingApprovals", { count: pending })
      : item.running
        ? translate("running")
        : sessionStatusLabel(item.status, translate);
    if (web)
      return (
        <WebSessionRow
          key={item.sessionId}
          item={item}
          title={label}
          active={active && view === "chat"}
          status={status}
          waiting={!!pending || item.status === "waiting_approval" || item.status === "waiting"}
          unread={!active && !!controller.unreadSessionIds?.has(item.sessionId)}
          pinned={sessionSidebar.isPinned(item.sessionId)}
          onPin={() => sessionSidebar.toggle(item.sessionId)}
          onOpen={() => void openSession(item.sessionId)}
        />
      );
    return (
      <li key={item.sessionId}>
        <button
          className={item.sessionId === activeId && view === "chat" ? "session active" : "session"}
          onClick={() => void openSession(item.sessionId)}
          aria-current={item.sessionId === activeId && view === "chat" ? "page" : undefined}
        >
          <span className="session-title">{label}</span>
          <span className="session-meta">
            {controller.unreadSessionIds?.has(item.sessionId) && item.sessionId !== activeId ? (
              <span className="session-unread" aria-label={translate("unread")}>
                ●{" "}
              </span>
            ) : null}
            {status}
            {controller.showTurnCounts !== false ? (
              <span>{translate("turns", { count: item.turnCount })}</span>
            ) : null}
          </span>
        </button>
        <SessionPinButton
          pinned={sessionSidebar.isPinned(item.sessionId)}
          onToggle={() => sessionSidebar.toggle(item.sessionId)}
        />
      </li>
    );
  };
  const startNewSession = () => openConversation(controller.newSession);
  const confirmPanelReplacement = () =>
    !openedPanelRef.current || window.confirm(translate("reloadPanel"));
  const showPanel = () => {
    const current = openedPanelRef.current;
    requestNavigation(() => {
      if (current) navigation.navigate({ view: "panel", panel: current.panel });
      else {
        panelEntrySession.current = {
          workspace: controller.workspaceKey,
          sessionId: view === "chat" ? controller.panelSessionId : undefined,
          title: controller.title,
        };
        setView("panels");
      }
      closeMobileSidebar();
    });
  };
  const openPanel = (panel: ManagedPanel) =>
    requestNavigation(() => {
      const current = openedPanelRef.current;
      if (current?.panel.id !== panel.id || current.panel.revision !== panel.revision) {
        if (panelDirty || bindingPending || !confirmPanelReplacement()) return;
        const inherited = panelEntrySession.current;
        setRetainedPanel({
          panel,
          workspaceKey: controller.workspaceKey,
          sessionId:
            inherited?.workspace === controller.workspaceKey ? inherited.sessionId : undefined,
          sessionTitle: inherited?.title ?? translate("noLinkedConversation"),
        });
        setBindingError("");
      }
      navigation.navigate({ view: "panel", panel });
      closeMobileSidebar();
    });
  const changePanelSession = async (id: string | null) => {
    const target = openedPanelRef.current;
    const current = currentController.current;
    if (!target || panelDirty || bindingPending || current.connection !== "open") return;
    if (id === (target.sessionId ?? "")) return;
    if (id && !current.sessions.some((item) => item.sessionId === id)) return;
    if (id === null ? !current.newPanelSession : id && !current.selectPanelSession) return;
    if (!confirmPanelReplacement()) return;
    const operation = ++bindingOperation.current;
    setBindingPending(
      id === null ? translate("creatingConversation") : translate("linkingConversation"),
    );
    setBindingError("");
    try {
      const selected =
        id === null
          ? await current.newPanelSession!()
          : id
            ? await current.selectPanelSession!(id)
            : undefined;
      const latestController = currentController.current;
      if (
        operation !== bindingOperation.current ||
        openedPanelRef.current !== target ||
        latestController.workspaceKey !== target.workspaceKey
      )
        return;
      if (
        selected &&
        (latestController.panelSessionId !== selected || latestController.activeId !== selected)
      )
        throw new Error(translate("linkTargetChanged"));
      setRetainedPanel({ ...target, sessionId: selected, sessionTitle: latestController.title });
    } catch (cause) {
      if (operation === bindingOperation.current && openedPanelRef.current === target)
        setBindingError(
          cause instanceof Error ? cause.message : translate("linkConversationFailed"),
        );
    } finally {
      if (operation === bindingOperation.current) setBindingPending("");
    }
  };
  const send = () => {
    if (controller.compaction && isCompactInvocation(draft)) {
      controller.compaction.submit();
      composerHistory.reset();
      return;
    }
    if (queueing ? controller.send({ queue: true }) : controller.send()) {
      composerHistory.reset();
      latest.resume();
    }
  };
  const stop = controller.stop;
  const approvals = controller.approvals.filter((a) => !a.sessionId || a.sessionId === activeId);
  const blockingApprovals = approvals.filter((approval) => !approval.asynchronous);
  // A busy conversation, or one with pending turns, accepts new turns only
  // through the Host FIFO; they never jump ahead of earlier queued turns.
  const queuedCount =
    controller.turnQueue?.state?.entries.filter(
      (e) => !controller.turnQueue?.move || e.status !== "failed",
    ).length ?? 0;
  const queueing = Boolean(controller.turnQueue?.canQueue) && (running || queuedCount > 0);
  const sendBlocked =
    connection !== "open" ||
    controller.loading ||
    uploading ||
    controller.uncertain ||
    !!controller.sendBlockedReason ||
    !!controller.compaction?.pending ||
    controller.readOnly;
  const draftEmpty = !draft.trim() && !files.length;
  const sendDisabled = sendBlocked || draftEmpty;
  // "Nothing typed yet" must not look like "this conversation is locked".
  const sendIdle = !sendBlocked && draftEmpty ? true : undefined;
  const otherApprovals = controller.approvals.filter(
    (a) => a.sessionId && a.sessionId !== activeId,
  );
  const empty =
    (feedRows ? feed!.phase === "empty" && !feedRows.length : !chat.items.length) &&
    approvals.length === 0;
  const approvalsOffscreen = useApprovalOffscreen(
    latest.listRef,
    approvalAnchor,
    view === "chat" && approvals.length > 0,
  );
  const showWelcome = empty && !controller.loading && !controller.readOnly;
  // The empty cloud composer has a taller minimum. Re-measure when a saved chat loads.
  const cloudGreetingVisible = websiteConversation && showWelcome;
  const cloudConversation = plainChat && !showWelcome;
  React.useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || view !== "chat") return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(180, Math.max(narrow ? 48 : 64, textarea.scrollHeight))}px`;
  }, [draft, view, narrow, cloudGreetingVisible]);
  // WebKit can leave a multiline paste scrolled to the first line after
  // autosizing. Follow edits at the end only, never a resize or a selection.
  React.useLayoutEffect(() => {
    const field = textareaRef.current;
    if (
      (websiteConversation || websiteProject) &&
      field &&
      field === field.ownerDocument.activeElement &&
      field.selectionStart === field.value.length
    ) {
      field.scrollTop = field.scrollHeight;
    }
  }, [draft, websiteConversation, websiteProject]);

  const defaultConnection = configuration?.connections.find(
    (item) => item.id === configuration.defaults.text,
  );
  // Only a confirmed empty website configuration needs first-use guidance.
  // Unknown settings and Host-owned model selectors must not be called unconfigured.
  const needsWebsiteModel = Boolean(
    renderAccountControl &&
    hub &&
    !controller.modelSelector &&
    configuration &&
    !configuration.defaults.text,
  );
  const connectionLabel =
    connection === "open"
      ? translate("connected")
      : connection === "connecting"
        ? translate("connecting")
        : translate("reconnecting");
  const currentTitle =
    view === "chat"
      ? title
      : view === "files"
        ? translate("workspaceFiles")
        : view === "activity"
          ? translate("executionTraces")
          : view === "history"
            ? translate("history")
            : view === "links"
              ? "Link"
              : view === "terminal"
                ? translate("terminal")
                : view === "panels" || view === "panel"
                  ? openedPanel && view === "panel"
                    ? localizedPanelTitle(openedPanel.panel.title, language)
                    : translate("panels")
                  : settingsSection === "skills"
                    ? "Skills"
                    : translate("settings");
  // Execution traces open from the settings overview, so they keep 设置 highlighted.
  const settingsNavActive =
    view === "activity" ||
    view === "links" ||
    (view === "settings" && settingsSection !== "skills");
  const toggleWorkbenchSidebar = () => setSidebarOpen((open) => !open);
  const findInput = React.useRef<HTMLInputElement>(null);
  const [findOpen, setFindOpen] = React.useState(false);
  const supportsFind = web || websiteConversation;
  const canFind =
    supportsFind &&
    view === "chat" &&
    !controller.subagentView &&
    !controller.loading &&
    (feedRows ?? chat.items).length > 0;
  React.useEffect(
    () => setFindOpen(false),
    [activeId, controller.workspaceKey, view, supportsFind],
  );
  const showFind = () => {
    setFindOpen(true);
    findInput.current?.focus();
    findInput.current?.select();
  };
  const searchableSessions = web ? navigationSessions : recentSessions;
  useWorkbenchCommandKeys(
    workbenchRoot,
    setCommandView,
    toggleWorkbenchSidebar,
    searchableSessions,
    openSession,
    canFind ? showFind : undefined,
  );
  const commands: WorkbenchCommand[] = [
    {
      id: "new",
      title: translate("newConversation"),
      run: startNewSession,
    },
    {
      id: "sessions",
      title: translate("searchConversations"),
      run: () => setCommandView("sessions"),
    },
    {
      id: "sidebar",
      title: sidebarOpen ? translate("collapseSidebar") : translate("expandSidebar"),
      run: toggleWorkbenchSidebar,
    },
  ];
  if (canFind) commands.push({ id: "find", title: translate("findInChat"), run: showFind });
  if (hub) {
    commands.push({
      id: "appearance",
      title: translate("appearance"),
      run: () => openSettings("appearance", "chat"),
    });
    commands.push({
      id: "shortcuts",
      title: translate("shortcuts"),
      run: () => openSettings("shortcuts", "chat"),
    });
    commands.push({ id: "files", title: translate("projectFiles"), run: () => openFiles() });
    commands.push({
      id: "settings",
      title: translate("modelSettings"),
      run: () => openSettings("models", "chat"),
    });
  }
  if (controller.terminal)
    commands.push({
      id: "terminal",
      title: translate("openTerminal"),
      run: () =>
        requestNavigation(() => {
          setView("terminal");
          closeMobileSidebar();
        }),
    });
  const environmentMenu = !onComputers && !websiteComputer && (
    <EnvironmentMenu
      switchLabel={desktopHome ? translate("switchWorkspace") : undefined}
      discover={controller.workspaceApi}
      navigate={(address) => {
        const go = () => window.location.assign(address);
        if (navigationDirty || controller.hasUnsent || controller.uploadBusy) navigation.prompt(go);
        else go();
      }}
    />
  );
  const showHome = () =>
    requestNavigation(() => {
      setView("home");
      closeMobileSidebar();
    });
  const newSessionButton = (
    <button className="nav-button new-chat-button" onClick={startNewSession}>
      <WorkbenchIcon name="plus" />
      <span>{translate("newConversation")}</span>
    </button>
  );
  const [outlineOpen, setOutlineOpen] = React.useState(
    () => window.matchMedia("(min-width: 1100px)").matches,
  );
  const canOutline =
    web &&
    view === "chat" &&
    !panelDock.docked &&
    !controller.subagentView &&
    !controller.loading &&
    transcript.items.some(
      (row) => row.kind === "user" || (row.kind === "item" && row.item.type === "userMessage"),
    );
  const Home = web ? WebSessionBrowser : DesktopHome;
  const sidebarTools = controller.renderSidebar?.({
    guard: guardWorkspaceNavigation,
    conversation: openConversation,
    leaveWorkspace,
  });
  const projectTool = (tool?: CloudProjectTool) => {
    closeMobileSidebar();
    onBackToProjects?.(tool);
  };
  const activeTool: CloudProjectTool | undefined =
    view === "files"
      ? "files"
      : view === "panels" || view === "panel"
        ? "panels"
        : view === "settings" && settingsSection === "skills"
          ? "skills"
          : undefined;
  const toolPage = !!activeTool && view !== "panel" && (websiteComputer || websiteProject);
  const openTool = (tool: CloudProjectTool) => {
    if (plainChat) return projectTool(tool);
    if (tool === activeTool) {
      closeMobileSidebar();
      return;
    }
    if (tool === "skills") return openSettings("skills");
    if (tool === "files") return openFiles();
    showPanel();
  };
  const openChat = () =>
    requestNavigation(() => {
      setView("chat");
      closeMobileSidebar();
    });
  const selectWorkspace = (selected: string) => {
    if (!selected || selected === controller.selectedProjectId) return;
    requestNavigation(() => {
      const current = currentController.current;
      if (
        current.connection !== "open" ||
        current.uploadBusy ||
        !current.selectProject ||
        selected === current.selectedProjectId ||
        !current.projects?.some((project) => (project.id ?? project.path) === selected)
      )
        return;
      if (!confirmPanelReplacement()) return;
      panelEntrySession.current = undefined;
      // Reset nested paths, previews and bindings before changing the Host target.
      if (activeTool === "files") navigation.replace({ view: "files", files: { folder: "" } });
      else if (activeTool === "panels") navigation.replace({ view: "panels" });
      else if (activeTool !== "skills") navigation.replace({ view: "chat" });
      current.selectProject(selected);
      closeMobileSidebar();
    });
  };
  const selectedProject = controller.projects?.find(
    (project) => (project.id ?? project.path) === controller.selectedProjectId,
  );
  const desktopProjectName =
    selectedProject?.name ?? (workspaceCwd ? workspaceName : translate("chooseWorkspaceProject"));
  const desktopProject =
    websiteComputer &&
    (controller.projects?.length && controller.selectProject ? (
      <label className="nav-button cloud-project-trigger desktop-project-trigger">
        <WorkbenchIcon name="folder" />
        <span>{desktopProjectName}</span>
        <WorkbenchIcon name="chevron" />
        <select
          aria-label={translate("switchToolProject")}
          value={controller.selectedProjectId ?? ""}
          disabled={connection !== "open" || !!bindingPending || controller.uploadBusy}
          onChange={(event) => selectWorkspace(event.currentTarget.value)}
        >
          {!selectedProject && (
            <option value={controller.selectedProjectId ?? ""} disabled>
              {desktopProjectName}
            </option>
          )}
          {controller.projects.map((project) => (
            <option key={project.id ?? project.path} value={project.id ?? project.path}>
              {project.name}
            </option>
          ))}
        </select>
      </label>
    ) : (
      <div className="desktop-project-context" title={workspaceCwd ?? computerName}>
        <WorkbenchIcon name={workspaceCwd ? "folder" : "computer"} />
        <span>{workspaceCwd ? workspaceName : computerName || translate("desktop")}</span>
      </div>
    ));
  const primaryNavigation = (
    <WorkbenchNav
      web={web}
      onHome={desktopHome ? showHome : undefined}
      websiteComputer={websiteComputer}
      plainChat={plainChat}
      hub={!!hub}
      terminal={!!controller.terminal}
      view={view}
      activeTool={activeTool}
      desktopProject={desktopProject}
      settingsNavActive={settingsNavActive}
      projectName={projectName}
      newSessionButton={newSessionButton}
      onSearch={() => setCommandView("sessions")}
      onCommands={() => setCommandView("commands")}
      onBackToProjects={
        onBackToProjects &&
        (() => {
          // The inline selector leaves this workspace mounted. It applies the
          // leave guard when a different project is actually chosen.
          if (plainChat || (websiteProject && onChat)) return projectTool();
          const go = () => {
            if (confirmPanelReplacement()) projectTool();
          };
          if (navigationDirty || controller.hasUnsent || controller.uploadBusy)
            navigation.prompt(go);
          else go();
        })
      }
      onComputers={
        onComputers &&
        (() => {
          closeMobileSidebar();
          onComputers();
        })
      }
      onNavigate={(next) =>
        requestNavigation(() => {
          setView(next);
          closeMobileSidebar();
        })
      }
      onTool={openTool}
      onSettings={() => {
        if (plainChat && onAccountSettings) {
          closeMobileSidebar();
          onAccountSettings();
        } else openSettings("overview");
      }}
    />
  );
  const findButton = canFind && (
    <button
      className="icon-button web-find-toggle"
      aria-label={translate("findInChat")}
      title={translate("findInChat") + " (⌘/Ctrl F)"}
      aria-pressed={findOpen}
      aria-keyshortcuts="Meta+F Control+F"
      onClick={() => (findOpen ? setFindOpen(false) : showFind())}
    >
      <WorkbenchIcon name="search" />
    </button>
  );
  const cloudWelcome =
    showWelcome && !needsWebsiteModel && (websiteConversation || sharedHistory) ? (
      <CloudWelcome
        sessions={recentSessions}
        links={links}
        projectName={sharedHistory ? projectName : undefined}
        onOpen={openSession}
        onHistory={() => setView("history")}
        onPrompt={
          draft
            ? undefined
            : (value) => {
                composerHistory.reset();
                controller.setDraft(value);
                textareaRef.current?.focus();
              }
        }
      />
    ) : null;
  return (
    <div
      ref={workbenchRoot}
      data-host={controller.host}
      data-website-computer={websiteComputer || undefined}
      data-website-project={sharedHistory || undefined}
      data-workspace-tool={toolPage ? activeTool : undefined}
      data-layout={web ? "web" : undefined}
      data-view={view}
      className={`shell${sidebarOpen ? " sidebar-open" : ""}`}
    >
      {commandView && (
        <WorkbenchCommands
          key={commandView}
          view={commandView}
          scope={plainChat ? "chat" : "sessions"}
          commands={commands}
          sessions={searchableSessions}
          projects={web && desktopHome ? controller.projects : undefined}
          onSession={openSession}
          onClose={() => setCommandView(null)}
        />
      )}
      {narrow && sidebarOpen ? (
        <div
          ref={sidebarBackdropRef}
          className="sidebar-backdrop"
          onClick={() => {
            setSidebarOpen(false);
            sidebarToggleRef.current?.focus();
          }}
          aria-hidden="true"
        />
      ) : null}
      <div
        id="workbench-sidebar"
        ref={sidebarRef}
        className="rail"
        hidden={!sidebarOpen}
        role={narrow ? "dialog" : "complementary"}
        aria-modal={narrow && sidebarOpen ? true : undefined}
        aria-label={translate("workbenchNavigation")}
      >
        <div className="rail-head">
          <span className="brand-mark">
            <WorkbenchIcon name="brand" />
          </span>
          <strong>CodeShell</strong>
          <span className="hub-badge">
            {cloudAccount || plainChat
              ? "Cloud"
              : controller.host === "desktop"
                ? "Desktop"
                : hub
                  ? "Hub"
                  : "Web"}
          </span>
          {web && (
            <button
              className="icon-button web-commands"
              title={translate("commandPalette") + " (⌘/Ctrl K)"}
              aria-label={translate("commandPalette")}
              aria-haspopup="dialog"
              aria-keyshortcuts="Meta+K Control+K"
              onClick={() => setCommandView("commands")}
            >
              <WorkbenchIcon name="terminal" />
            </button>
          )}
          <button
            className="icon-button sidebar-close"
            hidden={web}
            aria-label={translate("collapseSidebar")}
            onClick={() => {
              setSidebarOpen(false);
              sidebarToggleRef.current?.focus();
            }}
          >
            <WorkbenchIcon name="sidebar" />
          </button>
        </div>
        <div
          className="rail-content"
          role="region"
          aria-label={translate("toolsAndRecent")}
          tabIndex={0}
        >
          {!desktopHome && environmentMenu}
          {web && view !== "home" && newSessionButton}
          {primaryNavigation}
          {!websiteConversation && !websiteProject && (!web || !desktopHome) && (
            <div className="rail-section-label">{translate("workspace")}</div>
          )}
          {websiteConversation ||
          websiteProject ||
          (web && desktopHome && !workspaceCwd) ? null : hub ? (
            <button
              className="workspace-button"
              title={workspaceCwd ?? undefined}
              onClick={() => openFiles()}
            >
              <WorkbenchIcon name="folder" />
              <span>{projectName ?? workspaceName}</span>
              <WorkbenchIcon name="chevron" />
            </button>
          ) : (
            <div className="workspace-button" title={workspaceCwd ?? undefined}>
              <WorkbenchIcon name="folder" />
              <span>{projectName ?? workspaceName}</span>
            </div>
          )}
          {/* Project and new-conversation controls belong to the workspace group,
              so the recent list directly follows its own heading. */}
          {(web || websiteComputer) && desktopHome && sidebarTools ? (
            <details className="web-tools">
              <summary>
                <WorkbenchIcon name="terminal" />
                {translate("webTools")}
                <WorkbenchIcon name="chevron" />
              </summary>
              {sidebarTools}
            </details>
          ) : (
            sidebarTools
          )}
          <SessionSidebarHeader
            sidebar={sessionSidebar}
            quickSearch={web || websiteConversation || websiteProject}
            total={navigationSessions.length}
            grouped={controller.navigationSessions !== undefined}
            renderSession={renderNavigationSession}
          />
          {controller.navigationSessions === undefined || localDrafts.length > 0 ? (
            <>
              <div className="rail-section-label history-label">
                <span>
                  {controller.navigationSessions === undefined
                    ? translate("recentConversations")
                    : translate("draft")}
                </span>
                <span>
                  {controller.navigationSessions === undefined
                    ? sessionSidebar.sessions.length
                    : localDrafts.length}
                </span>
              </div>
              <ul className="sessions" aria-label={translate("recentConversations")}>
                {localDrafts.map(({ sessionId, draft: pendingDraft, cwd }) => (
                  <li key={`draft-${sessionId}`}>
                    <button
                      className={
                        sessionId === activeId && view === "chat" ? "session active" : "session"
                      }
                      onClick={() => void openSession(sessionId, undefined, cwd)}
                    >
                      <span className="session-title">
                        {pendingDraft.text.trim() ||
                          translate("attachment", {
                            name: pendingDraft.files[0]?.name ?? translate("newConversation"),
                          })}
                      </span>
                      <span className="session-meta">{translate("draft")}</span>
                    </button>
                  </li>
                ))}
                {controller.navigationSessions === undefined
                  ? sessionSidebar.sessions.map(renderNavigationSession)
                  : null}
                {recentSessions.length === 0 && localDrafts.length === 0 ? (
                  <li className="empty">{translate("conversationHistoryEmpty")}</li>
                ) : null}
              </ul>
            </>
          ) : null}
          {controller.navigationSessions !== undefined ? (
            <ProjectSessionNavigation
              recent={websiteComputer}
              sessions={sessionSidebar.navigationSessions}
              filtered={!!sessionSidebar.query || sessionSidebar.pinned.length > 0}
              projects={controller.projects ?? []}
              activeId={activeId}
              loading={controller.navigationSessionsLoading}
              hasMore={controller.navigationSessionsHasMore}
              loadMore={controller.loadMoreNavigationSessions}
              renderSession={renderNavigationSession}
              onNewSession={
                controller.newSessionIn
                  ? (target, cwd) => {
                      const start = controller.newSessionIn;
                      if (start) openConversation(() => start(target), cwd);
                    }
                  : undefined
              }
            />
          ) : null}
        </div>
        <div className="rail-footer">
          {showConnectionStatus && (!plainChat || connection !== "open") && (
            <div className="host-label">
              <span className={`dot ${connection}`} />
              <span>
                {hostLabel}
                {connectionLabel}
              </span>
              {!renderAccountControl && <ThemeToggle className="host-theme-toggle" />}
            </div>
          )}
          {renderAccountControl ? (
            renderAccountControl({
              closeSidebar: closeMobileSidebar,
              guard: requestNavigation,
              conversation: openConversation,
              leaveWorkspace,
            })
          ) : cloudAccount ? (
            <CloudAccountControls {...cloudAccount} />
          ) : null}
          {controller.host === "hub" && !cloudAccount ? (
            <button
              className="account-button"
              onClick={(event) => {
                devicesOpener.current = event.currentTarget;
                closeMobileSidebar();
                setDevicesOpen(true);
              }}
            >
              <span className="account-avatar">
                {(session?.username || "C").slice(0, 1).toUpperCase()}
              </span>
              <span className="account-copy">
                <strong>{session?.username || translate("account")}</strong>
                <span>{translate("devicesAndSignOut")}</span>
              </span>
              <WorkbenchIcon name="chevron" />
            </button>
          ) : null}
          {controller.logout ? (
            <button
              className="account-button"
              aria-haspopup="dialog"
              onClick={() => setLogoutOpen(true)}
            >
              <span className="account-avatar">{(controller.accountName || "D").slice(0, 1)}</span>
              <span className="account-copy">
                <strong>{controller.accountName || translate("pairedDevice")}</strong>
                <span>{translate("signOutDevice")}</span>
              </span>
              <WorkbenchIcon name="chevron" />
            </button>
          ) : null}
        </div>
      </div>

      <main
        className={panelDock.docked ? "workbench-main workbench-dock-layout" : "workbench-main"}
        inert={narrow && sidebarOpen ? true : undefined}
      >
        <div className="workbench-chrome">
          <header
            className={
              websiteConversation && view === "chat" && !navigation.backLabel
                ? "workbench-topbar conversation-topbar"
                : "workbench-topbar"
            }
          >
            <button
              ref={sidebarToggleRef}
              className="icon-button"
              aria-label={sidebarOpen ? translate("collapseSidebar") : translate("expandSidebar")}
              aria-expanded={sidebarOpen}
              aria-keyshortcuts="Meta+B Control+B"
              aria-controls="workbench-sidebar"
              onClick={() => setSidebarOpen((open) => !open)}
            >
              <WorkbenchIcon name="sidebar" />
            </button>
            {desktopHome && !websiteComputer && view !== "home" && !navigation.backLabel && (
              <button
                className="icon-button"
                aria-label={translate("workspaceHome")}
                title={translate("workspaceHome")}
                onClick={showHome}
              >
                <WorkbenchIcon name="home" />
              </button>
            )}
            {navigation.backLabel &&
            !(toolPage && activeTool === "skills" && route.returnTo !== "settings") ? (
              <button className="workbench-back" type="button" onClick={navigation.back}>
                <span aria-hidden="true">←</span>
                <span>{navigation.backLabel}</span>
              </button>
            ) : null}
            {narrow && findButton}
            {toolPage && !sidebarOpen ? (
              <div className="tool-project-context">
                {websiteComputer ? (
                  desktopProject
                ) : (
                  <button
                    className="nav-button cloud-project-trigger"
                    type="button"
                    aria-haspopup="dialog"
                    onClick={() => projectTool()}
                  >
                    <WorkbenchIcon name="folder" />
                    <span>{projectName ?? workspaceName}</span>
                    <WorkbenchIcon name="chevron" />
                  </button>
                )}
              </div>
            ) : (
              <WorkbenchTitle
                view={view}
                currentTitle={
                  websiteComputer && view === "chat" && showWelcome
                    ? translate("newConversation")
                    : currentTitle
                }
                workspaceName={
                  projectName ??
                  selectedProject?.name ??
                  (websiteComputer && !workspaceCwd
                    ? computerName || translate("desktop")
                    : workspaceName)
                }
                web={web}
                plainChat={plainChat || (websiteComputer && view === "chat")}
              />
            )}
            {view !== "home" && controller.statusBadges?.length ? (
              <span className="topbar-badges">
                {controller.statusBadges.map((badge) => (
                  <span key={badge.label} className={`topbar-badge ${badge.tone ?? "neutral"}`}>
                    {badge.label}
                  </span>
                ))}
              </span>
            ) : null}
            {!websiteConversation && (!sharedHistory || connection !== "open") && (
              <span
                className="connection-pill"
                title={translate("workspaceConnection", {
                  host: hostLabel,
                  status: connectionLabel,
                })}
              >
                <span className={`dot ${connection}`} />
                <span>
                  {connection === "open" && !desktopHome && !onComputers
                    ? hostLabel
                    : connectionLabel}
                </span>
              </span>
            )}
            {!narrow && findButton}
            {canOutline && (
              <button
                type="button"
                className="icon-button web-outline-toggle"
                title={translate("messageOutline")}
                aria-label={translate("messageOutline")}
                aria-pressed={outlineOpen}
                onClick={() => setOutlineOpen((value) => !value)}
              >
                <WorkbenchIcon name="detail" />
              </button>
            )}
            {desktopHome && environmentMenu}
            {websiteConversation && narrow && !empty && view === "chat" && (
              <button
                type="button"
                className="icon-button cloud-mobile-new"
                disabled={running}
                aria-label={translate("newConversation")}
                onClick={startNewSession}
              >
                <WorkbenchIcon name="plus" />
              </button>
            )}
            {onReturnToCloud && (
              <button
                className="workspace-switch computer-return"
                type="button"
                title={translate("returnToCloud")}
                aria-label={translate("returnToCloud")}
                onClick={() => leaveWorkspace(onReturnToCloud)}
              >
                <WorkbenchIcon name="cloud" />
                <span>{translate("returnToCloud")}</span>
              </button>
            )}
            <WorkspaceActions
              toolPage={toolPage}
              desktopHome={desktopHome}
              onReturn={!plainChat && onChat ? () => leaveWorkspace(onChat) : undefined}
              onComputers={onComputers}
            />
          </header>
          {toolPage && !sidebarOpen && (
            <nav className="workspace-tool-switcher" aria-label={translate("workspaceTools")}>
              <button className="nav-button" onClick={openChat}>
                <WorkbenchIcon name="chat" />
                <span>{translate("conversation")}</span>
              </button>
              <WorkspaceTools active={activeTool} onOpen={openTool} />
            </nav>
          )}
          {hub &&
          (!websiteComputer || view === "panel") &&
          (view === "panels" || view === "panel") &&
          controller.selectProject &&
          controller.projects?.length ? (
            <label className="panel-project-switcher">
              <span>{translate("currentProject")}</span>
              <select
                aria-label={translate("choosePanelProject")}
                value={controller.selectedProjectId ?? ""}
                disabled={connection !== "open" || !!bindingPending || controller.uploadBusy}
                title={selectedProject?.name ?? workspaceName}
                onChange={(event) => selectWorkspace(event.currentTarget.value)}
              >
                {!selectedProject ? (
                  <option value={controller.selectedProjectId ?? ""} disabled>
                    {workspaceName}
                  </option>
                ) : null}
                {controller.projects.map((project) => (
                  <option key={project.id ?? project.path} value={project.id ?? project.path}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {panelVisible && openedPanel ? (
            <PanelSessionBar
              sessionId={openedPanel.sessionId}
              sessionTitle={openedPanel.sessionTitle}
              sessions={sessions}
              workspaceCwd={workspaceCwd}
              disabled={connection !== "open" || panelDirty || !!bindingPending}
              pending={bindingPending}
              error={bindingError}
              canSelect={!!controller.selectPanelSession}
              dock={panelDock}
              onSelect={(id) => void changePanelSession(id)}
              onNew={controller.newPanelSession ? () => void changePanelSession(null) : undefined}
              onOpen={
                openedPanel.sessionId
                  ? () => openSession(openedPanel.sessionId!)
                  : !controller.newPanelSession
                    ? () => openConversation(() => {})
                    : undefined
              }
            />
          ) : null}
          {openedPanel && !panelVisible && panelDirty ? (
            <div className="banner" role="status">
              {translate("panelNeedsAttention")}
              <button className="ghost" onClick={showPanel}>
                {translate("returnToPanel")}
              </button>
            </div>
          ) : null}
          {workerNote ? <div className="banner">{workerNote}</div> : null}
          {replayNote ? <div className="banner">{replayNote}</div> : null}
          {error ? (
            <div className="banner form-error" role="alert">
              {error}
              <button
                className="ghost"
                aria-label={translate("dismissError")}
                onClick={controller.clearError}
              >
                ×
              </button>
            </div>
          ) : null}
          {view !== "home" && otherApprovals.length ? (
            <div className="banner">
              {translate("approvalsElsewhere")}
              {otherApprovals.map((a) => (
                <button className="ghost" key={a.id} onClick={() => void openSession(a.sessionId!)}>
                  {translate("openNamed", { name: a.label ?? a.sessionId!.slice(0, 8) })}
                </button>
              ))}
            </div>
          ) : null}
          {showConnectionStatus && <ConnectionBanner controller={controller} />}
          {view !== "home" && !chatVisible && approvals.length > 0 ? (
            <div className="banner">
              {blockingApprovals.length
                ? translate("conversationNeedsApproval")
                : translate("conversationHasQuestions")}
              <button className="ghost" onClick={() => requestNavigation(() => setView("chat"))}>
                {translate("returnToConversation")}
              </button>
            </div>
          ) : null}
        </div>
        {(view === "home" || (web && desktopHome)) && (
          <React.Activity mode={view === "home" ? "visible" : "hidden"}>
            <Home
              sidebar={sessionSidebar}
              controller={controller}
              onOpen={(id) => (id === activeId ? openConversation(() => {}) : openSession(id))}
              onNew={(target, cwd) =>
                target && controller.newSessionIn
                  ? openConversation(() => controller.newSessionIn?.(target), cwd)
                  : startNewSession()
              }
            />
          </React.Activity>
        )}
        {view === "chat" ? controller.subagentView : null}
        <section
          className={`chat${showWelcome ? " chat-empty" : ""}${empty && controller.loading ? " chat-loading-empty" : ""}`}
          onDragEnter={fileTransfer.onDragEnter}
          onDragOver={fileTransfer.onDragOver}
          onDragLeave={fileTransfer.onDragLeave}
          onDrop={fileTransfer.onDrop}
          hidden={!chatVisible || !!controller.subagentView}
          aria-label={translate("conversation")}
        >
          {cloudConversation && <h1 className="sr-only">{currentTitle}</h1>}
          {web && fileTransfer.dragging && (
            <div className="web-drop-hint" role="status">
              <WorkbenchIcon name="attachment" />
              {translate("dropInChat")}
            </div>
          )}
          <div className="message-viewport">
            {cloudConversation && (
              <h2 className="sr-only" id={`${messageListId}-heading`}>
                {translate("messageList")}
              </h2>
            )}
            {canFind && findOpen && (
              <WebConversationFind
                inputRef={findInput}
                listRef={latest.listRef}
                pauseFollowing={latest.pauseFollowing}
                onClose={() => setFindOpen(false)}
              />
            )}
            <div
              className="messages"
              id={messageListId}
              role="region"
              aria-label={cloudConversation ? undefined : translate("messageList")}
              aria-labelledby={cloudConversation ? `${messageListId}-heading` : undefined}
              tabIndex={showWelcome && (websiteConversation || websiteProject) ? -1 : 0}
              ref={latest.listRef}
              onScroll={latest.onScroll}
              onWheel={latest.onScrollIntent}
              onTouchMove={latest.onScrollIntent}
              onPointerDown={(event) => {
                if (event.target === event.currentTarget) latest.onScrollIntent();
              }}
              onKeyDown={(event) => {
                if (
                  event.target === event.currentTarget &&
                  ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(
                    event.key,
                  )
                )
                  latest.onScrollIntent();
              }}
            >
              <div className="transcript" ref={latest.contentRef}>
                <WorkbenchTranscript
                  controller={controller}
                  transcript={transcript}
                  web={web}
                  empty={empty}
                  startNewSession={startNewSession}
                  openMessageFile={openMessageFile}
                  approvalAnchor={approvalAnchor}
                />
                {/* Recovery and observed CLI sessions are read-only even when empty. */}
                {showWelcome && (
                  <WorkbenchWelcome
                    workspaceName={projectName ?? workspaceName}
                    web={web}
                    plainChat={websiteConversation}
                    websiteProject={websiteProject}
                    computerName={
                      websiteComputer ? computerName || translate("desktop") : undefined
                    }
                    needsWebsiteModel={needsWebsiteModel}
                    hasTextModel={!!configuration?.connections.some((item) => item.tag === "text")}
                    onConfigure={() => openSettings("models", "chat")}
                  />
                )}
              </div>
            </div>
            {latest.showJump && (
              <button
                type="button"
                className="latest-messages"
                aria-controls={messageListId}
                aria-label={
                  latest.newOutputCount
                    ? translate("latestWithUnread", {
                        count: latest.newOutputCount > 99 ? "99+" : latest.newOutputCount,
                      })
                    : translate("latestMessages")
                }
                onClick={latest.jumpToLatest}
              >
                <span aria-hidden="true">↓</span>
                {translate("latestMessages")}
                {latest.newOutputCount > 0 && (
                  <span className="latest-count" aria-hidden="true">
                    {translate("latestUnreadBadge", {
                      count: latest.newOutputCount > 99 ? "99+" : latest.newOutputCount,
                    })}
                  </span>
                )}
              </button>
            )}
            <span
              className="latest-announcement"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {latest.newOutputCount > 0
                ? translate("latestAnnouncement", {
                    count: latest.newOutputCount > 99 ? "99+" : latest.newOutputCount,
                  })
                : ""}
            </span>
          </div>
          {controller.readOnlyNote ? (
            <div className="banner">
              {controller.readOnlyNote}
              {controller.readOnlyAction}
            </div>
          ) : null}
          <div className="composer-wrap">
            {approvalsOffscreen ? (
              <ApprovalJumpBar
                count={approvals.length}
                blocking={blockingApprovals.length}
                target={approvalAnchor}
              />
            ) : null}
            {controller.turnQueue ? <TurnQueueList queue={controller.turnQueue} /> : null}
            {controller.composerNotice}
            <footer className={`composer${fileTransfer.dragging ? " composer-dragging" : ""}`}>
              {files.length || (uploading && controller.host === "hub") ? (
                <div className="attachments" aria-live="polite">
                  {files.map((file) => (
                    <span className="attachment" key={file.id}>
                      <WorkbenchIcon name="attachment" />
                      {file.name}
                      <button
                        className="ghost"
                        aria-label={translate("removeFile", { name: file.name })}
                        onClick={() => {
                          controller.removeFile(file.id);
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {uploading && controller.host === "hub" ? (
                    <span>{translate("uploading")}</span>
                  ) : null}
                </div>
              ) : null}
              <ComposerInput
                inputRef={textareaRef}
                scope={JSON.stringify([controller.workspaceKey, activeId])}
                skills={
                  hub && workspaceCwd && configuration?.workspace.path === workspaceCwd
                    ? configuration.skills
                    : undefined
                }
                workspace={
                  hub && workspaceCwd && configuration?.workspace.path === workspaceCwd
                    ? { workspace: workspaceCwd, projectId: getApiProject() }
                    : undefined
                }
                compact={controller.compaction?.available && !files.length}
                onComplete={(next) => {
                  composerHistory.reset();
                  controller.setDraft(next);
                }}
                aria-label={translate("taskInput")}
                value={draft}
                disabled={controller.readOnly}
                rows={narrow ? 1 : 2}
                placeholder={
                  queueing
                    ? translate("queueWhileRunning")
                    : websiteConversation
                      ? translate("chatPlaceholder")
                      : translate("taskPlaceholder")
                }
                onChange={(event) => {
                  composerHistory.reset();
                  controller.setDraft(event.target.value);
                }}
                onPaste={fileTransfer.onPaste}
                onKeyDown={(event) => {
                  composerHistory.onKeyDown(event);
                  if (submitsOnEnter(event, window.matchMedia("(max-width: 760px)").matches)) {
                    event.preventDefault();
                    send();
                  }
                }}
              />
              <div
                className={`composer-toolbar${controller.modelSelector ? " with-model-selector" : ""}${controller.composerControls ? " with-composer-controls" : ""}`}
              >
                {controller.composerControls ? (
                  <div className="composer-controls">{controller.composerControls}</div>
                ) : null}
                {attachments ? (
                  <>
                    <input
                      hidden
                      multiple
                      type="file"
                      accept={controller.attachmentAccept}
                      ref={fileInput}
                      onChange={(event) => {
                        const input = event.currentTarget;
                        void Promise.resolve(controller.addFiles(input.files)).finally(() => {
                          input.value = "";
                        });
                      }}
                    />
                    <button
                      className="icon-button attach-button"
                      aria-label={translate("addAttachment")}
                      title={translate("addAttachment")}
                      disabled={
                        controller.uploadBusy || connection !== "open" || controller.readOnly
                      }
                      onClick={() => fileInput.current?.click()}
                    >
                      <WorkbenchIcon
                        name={websiteConversation || sharedHistory ? "attachment" : "plus"}
                      />
                    </button>
                    {controller.cameraAttachments ? (
                      <>
                        <input
                          hidden
                          type="file"
                          accept="image/*"
                          capture="environment"
                          ref={cameraInput}
                          onChange={(event) => {
                            const input = event.currentTarget;
                            void Promise.resolve(controller.addFiles(input.files)).finally(() => {
                              input.value = "";
                            });
                          }}
                        />
                        <button
                          className="icon-button attach-button"
                          aria-label={translate("takePhoto")}
                          title={translate("takePhoto")}
                          disabled={
                            controller.uploadBusy || connection !== "open" || controller.readOnly
                          }
                          onClick={() => cameraInput.current?.click()}
                        >
                          <WorkbenchIcon name="camera" />
                        </button>
                      </>
                    ) : null}
                    {/* A runtime picker is the model control; a second button that
                        leaves the conversation for settings would only compete with it. */}
                    {!hub
                      ? null
                      : (controller.modelSelector ?? (
                          <button
                            className="model-button model-settings-button"
                            aria-label={translate("modelSettings")}
                            title={translate("openModelSettings")}
                            onClick={() => openSettings("models", "chat")}
                          >
                            <span>
                              {defaultConnection
                                ? connectionModelLabel(configuration, defaultConnection)
                                : translate("configureModel")}
                            </span>
                            <WorkbenchIcon name="chevron" />
                          </button>
                        ))}
                  </>
                ) : null}
                <span
                  className="composer-run-status"
                  role="status"
                  data-state={
                    blockingApprovals.length ? "waiting" : running ? "running" : undefined
                  }
                >
                  {controller.sendBlockedReason ||
                    (controller.uncertain
                      ? translate("checkingDelivery")
                      : uploading
                        ? controller.host === "desktop"
                          ? translate("sending")
                          : translate("uploadingAttachments")
                        : blockingApprovals.length
                          ? queuedCount
                            ? translate("awaitingApprovalQueued", { count: queuedCount })
                            : translate("awaitingApproval")
                          : running
                            ? queuedCount
                              ? translate("processingQueued", { count: queuedCount })
                              : queueing
                                ? translate("processingCanQueue")
                                : translate("processing")
                            : approvals.length
                              ? translate("questionsLater")
                              : "")}
                </span>
                {controller.compaction?.message && (
                  <span role="status">{controller.compaction.message}</span>
                )}
                <span className="composer-submit-group">
                  {queueing ? (
                    <button
                      className="send queue composer-submit"
                      aria-label={translate("addToQueue")}
                      title={translate("addToQueueHelp")}
                      onClick={send}
                      disabled={sendDisabled}
                    >
                      <WorkbenchIcon name="queue" />
                    </button>
                  ) : null}
                  {running ? (
                    <button
                      className="stop composer-submit"
                      aria-label={translate("stop")}
                      title={queuedCount ? translate("stopKeepsQueue") : translate("stop")}
                      onClick={stop}
                      disabled={connection !== "open"}
                    >
                      <WorkbenchIcon name="stop" />
                    </button>
                  ) : queueing ? null : (
                    <button
                      className="send composer-submit"
                      aria-label={translate("send")}
                      title={translate("send")}
                      onClick={send}
                      disabled={sendDisabled}
                      data-idle={sendIdle}
                    >
                      <WorkbenchIcon name="send" />
                    </button>
                  )}
                </span>
              </div>
            </footer>
            <div className="composer-caption">
              {!plainChat && !sharedHistory && (
                <span>{translate("workspaceExecution", { host: hostLabel })}</span>
              )}
              <span>{translate("keyboardSend")}</span>
            </div>
          </div>
          {cloudWelcome}
        </section>
        {canOutline && outlineOpen && (
          <ConversationOutline
            items={transcript.items}
            onJump={(id) => {
              const list = latest.listRef.current;
              const target = Array.from(
                list?.querySelectorAll<HTMLElement>("[data-turn]") ?? [],
              ).find((node) => node.dataset.turn === id);
              if (!target || !list) return;
              latest.pauseFollowing();
              list.scrollTop +=
                target.getBoundingClientRect().top - list.getBoundingClientRect().top - 20;
              target.animate?.(
                [{ outline: "2px solid var(--accent)" }, { outline: "2px solid transparent" }],
                800,
              );
            }}
          />
        )}
        {view === "settings" && hub ? (
          <HubSettings
            host={controller.host === "desktop" ? "desktop" : "hub"}
            key={`${controller.workspaceKey}:settings`}
            section={settingsSection}
            onSectionChange={(section) =>
              openSettings(section, section === "skills" ? "settings" : undefined)
            }
            onOpenActivity={() =>
              requestNavigation(() => {
                setView("activity");
                closeMobileSidebar();
              })
            }
            onOpenLinks={
              hub
                ? () =>
                    requestNavigation(() => {
                      setView("links");
                      closeMobileSidebar();
                    })
                : undefined
            }
            onAuthLost={onAuthLost}
            onConfigurationChange={() => void refreshConfiguration()}
            configurationVersion={configurationVersion}
            onDirtyChange={setPageDirty}
          />
        ) : null}
        {view === "files" && hub ? (
          <HubFiles
            key={`${controller.workspaceKey}:files`}
            location={route.files ?? { folder: "" }}
            onNavigate={(files, replace) =>
              (replace ? navigation.replace : navigation.navigate)({ view: "files", files })
            }
            onBack={navigation.back}
            onAuthLost={onAuthLost}
          />
        ) : null}
        {view === "terminal" && controller.terminal ? (
          <RemoteTerminal
            channel={controller.terminal}
            projectId={
              controller.projects?.find((item) => item.id === controller.selectedProjectId)?.id
            }
          />
        ) : null}
        {view === "activity" && hub ? (
          <HubModelTraces
            key={`${controller.workspaceKey}:activity`}
            sessionTitles={Object.fromEntries(
              sessions.map((item) => [
                item.sessionId,
                item.customTitle ||
                  item.title ||
                  item.preview?.trim() ||
                  item.sessionId.slice(0, 8),
              ]),
            )}
            onAuthLost={onAuthLost}
            onOpenSession={(id) => void openSession(id)}
          />
        ) : null}
        {(plainChat || (sharedHistory && !manageProject)) && view === "history" && (
          <CloudHistory
            controller={controller}
            sessions={recentSessions}
            links={links}
            projectName={sharedHistory ? projectName : undefined}
            onManage={sharedHistory ? () => setManageProject(true) : undefined}
            onOpen={(id) => openSession(id)}
          />
        )}
        {view === "history" && hub && (!sharedHistory || manageProject) ? (
          <HubSessions
            onReturn={
              sharedHistory ? () => requestNavigation(() => setManageProject(false)) : undefined
            }
            key={`${controller.workspaceKey}:history`}
            onAuthLost={onAuthLost}
            onOpen={(id, intent, cwd) => void openSession(id, intent, cwd)}
            onChanged={() => void refreshSessions()}
            version={sessionsVersion}
            onDirtyChange={setPageDirty}
          />
        ) : null}
        {view === "links" && hub ? (
          <HubLinks
            key={`${controller.workspaceKey}:links`}
            onAuthLost={onAuthLost}
            onDirtyChange={setPageDirty}
            host={managementHost}
            configurationVersion={configurationVersion}
          />
        ) : null}
        {view === "panels" && hub ? (
          <HubPanels
            website={toolPage}
            hasProjectOptions={!!controller.projects?.length}
            key={`${controller.workspaceKey}:panels`}
            onAuthLost={onAuthLost}
            onDirtyChange={setPageDirty}
            onChanged={() => void refreshConfiguration()}
            host={managementHost}
            configurationVersion={configurationVersion}
            onOpen={openPanel}
          />
        ) : null}
        {hub && openedPanel ? (
          <div
            className="workbench-panel-slot"
            hidden={!panelVisible}
            inert={!panelVisible ? true : undefined}
          >
            <PanelHost
              key={`${openedPanel.workspaceKey}:panel:${openedPanel.panel.id}`}
              panel={openedPanel.panel}
              sessionId={openedPanel.sessionId}
              active={panelVisible}
              busy={
                openedPanel.sessionId !== controller.panelSessionId ||
                running ||
                uploading ||
                controller.uncertain
              }
              onAuthLost={onAuthLost}
              onDirtyChange={setPanelDirty}
              onClose={() => navigation.navigate({ view: "panels" })}
              previewKey={panelVisible ? (route.preview ?? null) : undefined}
              onPreviewOpen={(preview) =>
                (route.preview ? navigation.replace : navigation.navigate)({
                  view: "panel",
                  panel: openedPanel.panel,
                  preview,
                })
              }
              onPreviewClose={navigation.back}
              onPreviewUnavailable={() => navigation.replace({ ...route, preview: undefined })}
              onSubmitPrompt={async (request) => {
                if (request.sessionId !== openedPanelRef.current?.sessionId)
                  throw new Error(translate("panelLinkChanged"));
                return submitWorkbenchPanelPrompt(currentController.current, {
                  ...request,
                  workspaceKey: openedPanel.workspaceKey,
                });
              }}
            />
          </div>
        ) : null}
      </main>
      {pendingNavigation ? (
        <NavigationPrompt
          identity={pendingNavigation}
          workspaceKey={controller.workspaceKey}
          onStay={navigation.stay}
          onLeave={() => {
            // The explicit discard choice still closes pending trusted requests.
            // Ordinary navigation keeps a clean Panel and its independent AI alive.
            if (panelVisible && panelDirty) {
              openedPanelRef.current = undefined;
              setRetainedPanel(undefined);
              setPanelDirty(false);
            }
            navigation.leave();
          }}
        />
      ) : null}
      {logoutOpen && controller.logout ? (
        <LogoutPrompt
          deviceName={controller.accountName || translate("pairedDevice")}
          hostLabel={hostLabel}
          connected={connection === "open"}
          onStay={() => setLogoutOpen(false)}
          onLogout={controller.logout}
        />
      ) : null}
      {devicesOpen && controller.host === "hub" && !cloudAccount ? (
        <Devices
          session={session}
          onClose={() => setDevicesOpen(false)}
          onAuthLost={onAuthLost}
          opener={devicesOpener.current}
          fallbackOpener={sidebarToggleRef.current}
        />
      ) : null}
    </div>
  );
}
