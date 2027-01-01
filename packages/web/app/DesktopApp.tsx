import { EnvironmentMenu } from "./EnvironmentMenu.js";
import React from "react";
import {
  useRemoteApp,
  type RemoteApp,
  type MobileSessionCreateTarget,
} from "../src/hooks/useRemoteApp.js";
import { hostOwnedComposerIntents } from "../src/hooks/turnQueueState.js";
import { useBotDraftList } from "../src/hooks/useBotDraftList.js";
import { sessionModelRow, sessionRowModel } from "../src/hooks/sessionModel.js";
import { remoteDeviceCredential } from "../src/lib/accountRelaySession.js";
import { projectForCwd, sameProjectPath } from "../src/lib/format.js";
import {
  MOBILE_MAX_ATTACHMENTS,
  MOBILE_MAX_ATTACHMENT_TOTAL_BYTES,
} from "../src/lib/mobileAttachments.js";
import { ApiError, browserId, ensureDesktopHttpSession, post, type AuthSession } from "./auth.js";
import { setApiWorkspace } from "./api-context.js";
import { connectionModelLabel, readConfiguration, type HubConfiguration } from "./configuration.js";
import { SessionDrafts, type SubmittedDraft } from "./drafts.js";
import { sessionTitle } from "./chat.js";
import { Workbench } from "./Workbench.js";
import { isWebsiteComputer } from "./website-routes.js";
import { watchWorkspaceViewport } from "./workspace-viewport.js";
import { subagentControls } from "./SubagentView.js";
import {
  DesktopApproval,
  DesktopChatControls,
  DesktopCliSessionActions,
  DesktopSidebar,
  DesktopTakeOver,
  openAttentionRoom,
} from "./DesktopControls.js";
import {
  DesktopModelPicker,
  desktopRuntimeModel,
  CURRENT_NATIVE_MODEL,
  nativeConnectionId,
  nativeModelChoices,
} from "./DesktopModelPicker.js";
import { DesktopCliModelPicker } from "./DesktopCliModelPicker.js";
import type { WorkbenchController } from "./workbench-types.js";
import { DesktopAccessChallenge } from "./DesktopAccessChallenge.js";
import { DesktopPairingNotice } from "./DesktopPairingNotice.js";
import { remoteSessionFeed, remoteSessionRunning } from "./remote-session-feed.js";

/** The Desktop adapter drives the already resident Desktop worker through its
 * paired-device protocol. It never starts a Hub ProtocolClient or another WS. */
export function DesktopApp() {
  const notificationRef = React.useRef<(method: string, params: Record<string, unknown>) => void>(
    () => {},
  );
  const app = useRemoteApp({
    onNotification: (method, params) => notificationRef.current(method, params),
  });
  const [session, setSession] = React.useState<AuthSession>();
  const [authError, setAuthError] = React.useState("");
  const [authRevision, setAuthRevision] = React.useState(0);
  const retryAuth = React.useCallback(() => {
    setAuthError("");
    setAuthRevision((value) => value + 1);
  }, []);
  React.useEffect(() => {
    if (app.status !== "online") return;
    let current = true;
    setAuthError("");
    void ensureDesktopHttpSession(remoteDeviceCredential())
      .then((next) => {
        if (current) setSession(next);
      })
      .catch((error) => {
        if (current) {
          setAuthError(error instanceof Error ? error.message : "无法完成桌面连接。");
          if (error instanceof ApiError && error.status === 401) {
            setSession(undefined);
            // HTTP can reject a rotated entrance cookie while pairing is still
            // valid. Only the socket's device-auth failure discards that identity.
          }
        }
      });
    return () => {
      current = false;
    };
  }, [app.status, authRevision]);
  React.useEffect(() => {
    if (app.status === "unpaired") setSession(undefined);
  }, [app.status]);
  const controller = useDesktopController(app, session, retryAuth);
  notificationRef.current = controller.onHostNotification;
  React.useEffect(() => {
    if (!app.accessRequired || !controller.hasUnsent) return;
    const guard = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [app.accessRequired, controller.hasUnsent]);
  if (app.accessRequired)
    return (
      <DesktopAccessChallenge
        draft={controller.draft}
        account={app.accountAccessRequired}
        onVerify={() =>
          app.accountAccessRequired && app.accountEntryUrl
            ? window.location.assign(app.accountEntryUrl)
            : window.location.reload()
        }
      />
    );
  const websiteComputer = isWebsiteComputer(new URL(window.location.href));
  if (!session) {
    const unpaired = app.status === "unpaired";
    if (
      websiteComputer &&
      !unpaired &&
      !authError &&
      !app.logoutError &&
      app.status !== "offline"
    ) {
      return (
        <main className="website-workbench-root computer-bootstrap" aria-busy="true">
          <span role="status" className="sr-only">
            正在连接电脑
          </span>
          <a href="https://codeshell.site/app">返回云端</a>
        </main>
      );
    }
    return (
      <main className="desktop-connection">
        <div className="desktop-connection-card">
          {websiteComputer ? (
            <a href="https://codeshell.site/app">返回云端</a>
          ) : (
            <EnvironmentMenu discover={false} />
          )}
          {app.logoutError ? (
            <div role="alert">
              <p>{app.logoutError}</p>
              <button className="library-button" onClick={app.logout}>
                重试退出
              </button>
            </div>
          ) : null}
          {unpaired ? (
            <DesktopPairingNotice />
          ) : (
            <>
              <h1>{authError ? "桌面连接需要重试" : "正在连接桌面…"}</h1>
              <p>
                {authError ||
                  controller.connectionMessage ||
                  "正在恢复已配对设备与桌面工作区的连接。"}
              </p>
            </>
          )}
          {authError ? (
            <div className="library-actions">
              <button className="library-button primary" onClick={retryAuth}>
                重试
              </button>
              <button className="library-button" onClick={app.logout}>
                重新配对
              </button>
            </div>
          ) : controller.retryConnection ? (
            <div className="library-actions">
              <button className="library-button" onClick={controller.retryConnection}>
                立即重连
              </button>
            </div>
          ) : null}
        </div>
      </main>
    );
  }
  return websiteComputer ? (
    <div className="website-workbench-root" ref={watchWorkspaceViewport}>
      <Workbench
        controller={controller}
        desktopHome
        computerName={app.hostIdentity?.name}
        onReturnToCloud={() => window.location.assign("https://codeshell.site/app")}
      />
    </div>
  ) : (
    <Workbench controller={controller} desktopHome />
  );
}

function activeTargetCwd(app: RemoteApp): string | null {
  return app.activeCwd === undefined ? app.activeProjectCwd : app.activeCwd;
}

function selectedTargetCwd(
  app: RemoteApp,
  target: MobileSessionCreateTarget | undefined,
): string | null | undefined {
  if (target === undefined) return activeTargetCwd(app);
  if (target === null || typeof target === "string") return target;
  if (target.projectId === null) return null;
  const project = app.projects.find((item) => item.id === target.projectId);
  return (
    ("rootId" in target && target.rootId
      ? project?.roots?.find((root) => root.id === target.rootId)?.path
      : undefined) ??
    project?.roots?.find((root) => root.id === project.primaryRootId)?.path ??
    project?.path
  );
}

function targetForCwd(app: RemoteApp, cwd: string | null): MobileSessionCreateTarget {
  if (cwd === null) return { projectId: null };
  const project = projectForCwd(cwd, app.projects);
  const root = project?.roots?.find((item) => sameProjectPath(item.path, cwd, project));
  return project?.id ? { projectId: project.id, ...(root ? { rootId: root.id } : {}) } : cwd;
}

export function useDesktopController(
  app: RemoteApp,
  session: AuthSession | undefined,
  onAuthLost: () => void,
): WorkbenchController & {
  onHostNotification: (method: string, params: Record<string, unknown>) => void;
  navigationSessions: WorkbenchController["sessions"];
  navigationSessionsLoading: boolean;
  navigationSessionsHasMore: boolean;
  loadMoreNavigationSessions?: () => void;
} {
  const online = app.status === "online";
  const connectionPending = !online && !app.accessRequired && app.status !== "unpaired";
  const connectedBefore = React.useRef(online);
  const [connectionSlow, setConnectionSlow] = React.useState(false);
  React.useEffect(() => {
    if (!connectionPending) {
      if (online) connectedBefore.current = true;
      setConnectionSlow(false);
      return;
    }
    // One deadline covers the whole interruption. Retry transitions between
    // offline, connecting and authenticating must not extend it indefinitely.
    const timer = setTimeout(() => setConnectionSlow(true), connectedBefore.current ? 2500 : 8000);
    return () => clearTimeout(timer);
  }, [online, connectionPending]);
  const connectionMessage = !connectionPending
    ? undefined
    : connectionSlow
      ? "暂时无法连接电脑，仍在自动重试。请检查电脑和网络。"
      : connectedBefore.current
        ? "正在恢复与电脑的连接…"
        : "正在连接电脑…";
  const [workspaceOverride, setWorkspaceOverride] = React.useState<string | null | undefined>(
    () => {
      // Restore the management workspace captured before leaving for Link. The Host
      // still validates device/project permission on every request; never fall back to another project.
      if (window.location?.pathname !== "/mobile/") return undefined;
      const query = new URLSearchParams(window.location.search);
      return query.get("view") === "links" && query.getAll("workspace").length === 1
        ? query.get("workspace") || null
        : undefined;
    },
  );
  const [workspaceSessionId, setWorkspaceSessionId] = React.useState<string>();
  // Only an explicitly selected conversation owns this override. Link returns
  // and pending new/CLI conversations keep their separately selected workspace.
  const selectedSessionCwd =
    workspaceSessionId === app.activeSessionId && workspaceSessionId && !app.activeRoomId
      ? app.activeCwd
      : undefined;
  const workspaceCwd =
    selectedSessionCwd !== undefined
      ? selectedSessionCwd
      : workspaceOverride === undefined
        ? activeTargetCwd(app)
        : workspaceOverride;
  React.useLayoutEffect(() => {
    // A paged or reconnecting catalog may temporarily omit the selected row.
    // Keep its last authoritative root instead of falling back to an older one.
    if (selectedSessionCwd !== undefined) setWorkspaceOverride(selectedSessionCwd);
  }, [selectedSessionCwd]);
  const workspaceKey = workspaceCwd ?? "desktop-unbound";
  // Layout effects run before any keyed management view issues passive fetches.
  React.useLayoutEffect(() => {
    setApiWorkspace(workspaceCwd ?? undefined);
  }, [workspaceCwd]);
  React.useEffect(() => () => setApiWorkspace(undefined), []);
  const [configurationSnapshot, setConfigurationSnapshot] = React.useState<{
    cwd: string | null;
    value: HubConfiguration;
  } | null>(null);
  // Do not expose the previous project's choices even during the render before
  // its passive refresh effect runs. Response paths may be normalized by Host.
  const configuration =
    configurationSnapshot?.cwd === workspaceCwd ? configurationSnapshot.value : null;
  const [configurationVersion, setConfigurationVersion] = React.useState(0);
  const [sessionsVersion, setSessionsVersion] = React.useState(0);
  const configurationRequest = React.useRef(0);
  const workspaceRef = React.useRef(workspaceCwd);
  workspaceRef.current = workspaceCwd;
  const appRef = React.useRef(app);
  appRef.current = app;
  const onAuthLostRef = React.useRef(onAuthLost);
  onAuthLostRef.current = onAuthLost;
  const mounted = React.useRef(false);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const refreshConfiguration = React.useCallback(async () => {
    if (!session) return;
    const request = ++configurationRequest.current;
    const cwd = workspaceRef.current;
    try {
      const next = await readConfiguration();
      if (
        mounted.current &&
        request === configurationRequest.current &&
        workspaceRef.current === cwd
      ) {
        setConfigurationSnapshot({ cwd, value: next });
        setConfigurationVersion((value) => value + 1);
      }
    } catch (error) {
      if (mounted.current && error instanceof ApiError && error.status === 401)
        onAuthLostRef.current();
    }
  }, [session]);
  React.useEffect(() => {
    setConfigurationSnapshot(null);
    void refreshConfiguration();
  }, [workspaceCwd, refreshConfiguration]);
  React.useEffect(() => {
    // The navigation catalog belongs to the connected computer. Selecting a
    // conversation changes execution/management context, never this directory.
    if (app.status === "online") appRef.current.refreshSessions([]);
  }, [app.status]);
  React.useEffect(() => {
    if (app.status === "online") {
      appRef.current.refreshRuntimeModels?.();
      void refreshConfiguration();
    }
  }, [app.status, refreshConfiguration]);
  React.useEffect(() => {
    const refresh = () => {
      if (document.visibilityState !== "hidden") {
        void refreshConfiguration();
        appRef.current.refreshSessions();
        appRef.current.refreshRuntimeModels?.();
        setSessionsVersion((value) => value + 1);
      }
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refreshConfiguration]);

  const drafts = React.useRef(new SessionDrafts());
  const localFiles = React.useRef(new Map<string, File>());
  const draftWorkspaces = React.useRef(new Map<string, string | null>());
  const modelChoices = React.useRef(new Map<string, string>());
  /** Of a choice above: the Session's model when it was picked, or that a message already
   *  carried it to a Session whose row had not arrived. The row speaks once it is here. */
  const pickedFrom = React.useRef(new Map<string, { base?: string | null; sent?: true }>());
  const activeModelMetadata = React.useRef<
    { sessionId: string; model: string; nativeLabel?: string } | undefined
  >(undefined);
  const [draftRevision, setDraftRevision] = React.useState(0);
  const [newDraftId, setNewDraftId] = React.useState(() => `desktop-new-${browserId()}`);
  const activeId = app.activeRoom
    ? `room:${app.activeRoom.id}`
    : (app.activeSessionId ?? newDraftId);
  const feedId = app.activeRoomId ? "room-" + app.activeRoomId : app.activeSessionId;
  const sessionFeed = remoteSessionFeed(app.workSessionRead, feedId);
  if (sessionFeed && app.subagents)
    sessionFeed.openSubAgent = (item) => app.subagents?.open(sessionFeed.sessionId, item.itemId);
  const feedHasInput = (clientMessageId: string) =>
    !!sessionFeed?.items.some(
      (item) => item.type === "userMessage" && item.clientMessageId === clientMessageId,
    );
  const navigationRevision = React.useRef(0);
  const pendingPanelSession = React.useRef<{
    sessionId?: string;
    previousSessionId?: string;
    navigationRevision: number;
    workspaceCwd: string | null;
    failureCount: number;
    notice?: string;
    timer: ReturnType<typeof setTimeout>;
    resolve: (id: string) => void;
    reject: (error: Error) => void;
  } | null>(null);
  const finishPanelSession = (result: string | Error) => {
    const pending = pendingPanelSession.current;
    if (!pending) return;
    pendingPanelSession.current = null;
    clearTimeout(pending.timer);
    if (result instanceof Error) pending.reject(result);
    else pending.resolve(result);
  };
  React.useEffect(() => () => finishPanelSession(new Error("工作区已关闭，请重新关联对话。")), []);
  const pendingNewSend = React.useRef<{
    draftId: string;
    navigationRevision: number;
    settled: boolean;
  } | null>(null);
  const pendingCreate = React.useRef<{
    draftId: string;
    navigationRevision: number;
    previousSessionId?: string;
    resumeKey?: string;
    failureCount: number;
  } | null>(null);
  const [creationNeedsRetry, setCreationNeedsRetry] = React.useState(false);
  const activeIdRef = React.useRef(activeId);
  activeIdRef.current = activeId;
  const [sendingId, setSendingId] = React.useState<string | null>(null);
  const sendingRef = React.useRef<string | null>(null);
  /** Per draft: a sent message whose acceptance never arrived. Retrying the
   *  unchanged draft reuses its intent ID so the host cannot run it twice. */
  const uncertainIntents = React.useRef(
    new Map<
      string,
      {
        clientMessageId: string;
        revision: number;
        /** A newer draft already occupied the composer when the receipt was lost. */
        separate?: SubmittedDraft;
        /** Asked about again, and the computer still could not say whether it has it. */
        checked: boolean;
        /** Ends the wait for an answer that may never come. */
        forget?: () => void;
        modelKey?: string;
        nativeConnectionId?: string;
        expectedModel?: string | null;
        modelTraceSource?: string;
        permissionMode: RemoteApp["permissionMode"];
      }
    >(),
  );
  const replacementMigration = React.useRef<{
    fromSessionId: string;
    navigationRevision: number;
    workspaceKey: string;
  } | null>(null);
  const emptyReplacement =
    !app.activeRoomId &&
    app.emptySessionReplacement &&
    app.emptySessionReplacement.fromSessionId === app.activeSessionId &&
    app.emptySessionReplacement.status !== "complete"
      ? app.emptySessionReplacement
      : undefined;
  const [error, setError] = React.useState("");
  const draft = drafts.current.get(activeId);
  const canResumeBot = (id: string) => {
    const entry = drafts.current.get(id);
    return sendingRef.current !== id && !uncertainIntents.current.has(id) &&
      !!(entry.text.trim() || entry.files.length) && entry;
  };
  const botList = useBotDraftList(app.bots, activeId, canResumeBot);
  const activeMetadata = app.sessions.find((item) => item.id === activeId);
  if (activeMetadata) {
    const external = desktopRuntimeModel(activeMetadata);
    activeModelMetadata.current = {
      sessionId: activeId,
      model: external || (activeMetadata.model ? CURRENT_NATIVE_MODEL : ""),
      ...(!external && activeMetadata.model
        ? {
            nativeLabel: [activeMetadata.provider, activeMetadata.model]
              .filter(Boolean)
              .join(" · "),
          }
        : {}),
    };
  }
  // Refreshing page one does not change the producer of a selected older row.
  const persistedModel =
    activeModelMetadata.current?.sessionId === activeId ? activeModelMetadata.current.model : "";
  const modelRow = sessionModelRow(app.workSessionRead, app.activeSessionId);
  const chosenModel =
    modelRow && pickedFrom.current.get(activeId)?.sent
      ? undefined
      : modelChoices.current.get(activeId);
  const selectedModel = chosenModel ?? persistedModel;
  const modelAccepted = (id: string, model: string) => {
    if (modelChoices.current.get(id) !== model) return;
    if (nativeConnectionId(model) || modelRow) {
      modelChoices.current.delete(id);
      pickedFrom.current.delete(id);
    } else pickedFrom.current.set(id, { sent: true });
  };
  const nativeChoices = app.nativeModelSelection ? nativeModelChoices(configuration) : [];
  const changed = () => setDraftRevision((value) => value + 1);
  React.useLayoutEffect(() => {
    const replacement = app.emptySessionReplacement;
    if (!replacement) {
      replacementMigration.current = null;
      return;
    }
    if (replacement.status !== "complete") {
      // An error about the first message no longer holds. The notice says what can be done.
      if (replacement.status === "failed" && replacement.fromSessionId === activeId) setError("");
      if (replacement.fromSessionId === activeId && !replacementMigration.current)
        replacementMigration.current = {
          fromSessionId: replacement.fromSessionId,
          navigationRevision: navigationRevision.current,
          workspaceKey,
        };
      return;
    }
    const pending = replacementMigration.current;
    replacementMigration.current = null;
    const destination = replacement.toSessionId;
    if (
      !pending ||
      pending.fromSessionId !== replacement.fromSessionId ||
      pending.navigationRevision !== navigationRevision.current ||
      pending.workspaceKey !== workspaceKey ||
      !destination ||
      destination === replacement.fromSessionId ||
      activeId !== destination ||
      app.activeRoomId
    )
      return;
    // The Host has no message of the replaced Session, or the person chose to start over.
    // Carry only local composer state to the newly acknowledged ID; nothing is replayed.
    const source = replacement.fromSessionId;
    drafts.current.restore({ ...drafts.current.take(source), sessionId: destination });
    if (!modelChoices.current.has(destination) && modelChoices.current.has(source))
      modelChoices.current.set(destination, modelChoices.current.get(source)!);
    modelChoices.current.delete(source);
    if (!draftWorkspaces.current.has(destination) && draftWorkspaces.current.has(source))
      draftWorkspaces.current.set(destination, draftWorkspaces.current.get(source)!);
    draftWorkspaces.current.delete(source);
    uncertainIntents.current.delete(source);
    setWorkspaceSessionId((id) => (id === source ? destination : id));
    changed();
  }, [app.emptySessionReplacement, activeId, app.activeRoomId, workspaceKey]);
  React.useLayoutEffect(() => {
    const pending = pendingCreate.current;
    if (!pending || (app.sessionCreationFailures ?? 0) <= pending.failureCount) return;
    pendingCreate.current = null;
    if (pending.navigationRevision !== navigationRevision.current || app.activeRoom) return;
    if (
      app.activeSessionId &&
      app.activeSessionId === pending.previousSessionId &&
      pending.draftId !== activeId
    ) {
      // A rejected socket send leaves the old conversation selected. Bring
      // its moved draft back into the visible composer without losing text or
      // attachments entered while creation was pending.
      const moved = drafts.current.take(pending.draftId);
      drafts.current.restore({ ...moved, sessionId: activeId });
      modelChoices.current.set(activeId, modelChoices.current.get(pending.draftId) ?? "");
      pickedFrom.current.delete(activeId);
      modelChoices.current.delete(pending.draftId);
      changed();
    }
    setCreationNeedsRetry(true);
    setError("新会话未建立。输入内容和模型选择已保留，请重试建立会话。");
  }, [app.sessionCreationFailures]);
  // A new Desktop session gets its durable ID asynchronously. Carry text typed
  // while its first message was being accepted into that ID, but never move a
  // draft after explicit navigation or overwrite an already edited destination.
  React.useLayoutEffect(() => {
    const pending = pendingNewSend.current;
    if (!pending?.settled || !app.activeSessionId) return;
    pendingNewSend.current = null;
    if (pending.navigationRevision !== navigationRevision.current || app.activeRoom) return;
    if (modelChoices.current.has(pending.draftId)) {
      modelChoices.current.set(app.activeSessionId, modelChoices.current.get(pending.draftId)!);
      modelChoices.current.delete(pending.draftId);
      changed();
    }
    if (drafts.current.get(app.activeSessionId).revision !== 0) return;
    const next = drafts.current.get(pending.draftId);
    if (!next.text && !next.files.length) return;
    const moved = drafts.current.take(pending.draftId).draft;
    drafts.current.setText(app.activeSessionId, moved.text);
    for (const file of moved.files) drafts.current.addFile(app.activeSessionId, file);
    const uncertain = uncertainIntents.current.get(pending.draftId);
    if (uncertain) {
      uncertainIntents.current.delete(pending.draftId);
      uncertainIntents.current.set(app.activeSessionId, {
        ...uncertain,
        ...(uncertain.separate && {
          separate: { ...uncertain.separate, sessionId: app.activeSessionId },
        }),
        revision: drafts.current.get(app.activeSessionId).revision,
      });
    }
    changed();
  }, [app.activeSessionId, app.activeRoom, draftRevision]);
  React.useLayoutEffect(() => {
    const pending = pendingCreate.current;
    if (!pending || !app.activeSessionId || app.activeSessionId === pending.previousSessionId)
      return;
    pendingCreate.current = null;
    if (pending.navigationRevision !== navigationRevision.current || app.activeRoom) return;
    if (pending.resumeKey && app.bots?.draft?.sessionId === app.activeSessionId &&
        canResumeBot(pending.resumeKey)) {
      drafts.current.restore({...drafts.current.take(pending.resumeKey), sessionId: app.activeSessionId});
      changed();
    }
    if (modelChoices.current.has(pending.draftId)) {
      modelChoices.current.set(app.activeSessionId, modelChoices.current.get(pending.draftId)!);
      modelChoices.current.delete(pending.draftId);
      changed();
    }
    if (drafts.current.get(app.activeSessionId).revision !== 0) return;
    const next = drafts.current.get(pending.draftId);
    if (!next.text && !next.files.length) return;
    const moved = drafts.current.take(pending.draftId).draft;
    drafts.current.setText(app.activeSessionId, moved.text);
    for (const file of moved.files) drafts.current.addFile(app.activeSessionId, file);
    changed();
  }, [app.activeSessionId, app.activeRoom, draftRevision]);
  // Reconnect recovery shows whether an unconfirmed message was recorded. If
  // it was, its untouched restored copy would only invite a second send.
  React.useLayoutEffect(() => {
    const intent = uncertainIntents.current.get(activeId);
    if (
      !intent ||
      !(
        app.chat.items.some(
          (item) => item.kind === "user" && item.clientMessageId === intent.clientMessageId,
        ) ||
        feedHasInput(intent.clientMessageId) ||
        // The Host holds either the queued turn or its explicitly retryable draft.
        (app.turnQueue && hostOwnedComposerIntents(app.turnQueue).includes(intent.clientMessageId))
      )
    )
      return;
    intent.forget?.();
    uncertainIntents.current.delete(activeId);
    if (intent.nativeConnectionId) modelChoices.current.delete(activeId);
    else if (intent.modelKey) modelAccepted(activeId, intent.modelKey);
    if (!intent.separate && drafts.current.get(activeId).revision === intent.revision)
      drafts.current.take(activeId);
    changed();
    setError("");
  }, [app.chat.items, sessionFeed?.items, app.turnQueue, activeId]);
  const selectedProject = workspaceCwd ? projectForCwd(workspaceCwd, app.projects) : undefined;
  const actions: RemoteApp = {
    ...app,
    selectProject: (id) => {
      if (app.status !== "online") {
        setError("连接已断开，重新连接后才能切换项目。");
        return;
      }
      navigationRevision.current += 1;
      setWorkspaceSessionId(undefined);
      const project = app.projects.find((item) => item.id === id || item.path === id);
      setWorkspaceOverride(project?.path ?? id);
      app.selectProject(id, { replacingDraft: true });
      // Project navigation must switch the actual worker target as well as
      // management APIs; otherwise a task labelled B would still run in A.
      actions.newSession(targetForCwd(app, project?.path ?? id));
    },
    selectSession: (id) => {
      if (app.status !== "online") {
        setError("连接已断开，重新连接后才能切换会话。");
        return false;
      }
      navigationRevision.current += 1;
      pendingCreate.current = null;
      setCreationNeedsRetry(false);
      setWorkspaceSessionId(id);
      const selected = app.sessions.find((item) => item.id === id);
      // Shared history is scoped to the current workspace and may contain
      // older rows absent from the paired protocol's recent-session cache.
      const cwd = selected?.cwd === undefined ? workspaceCwd : selected.cwd;
      setWorkspaceOverride(cwd);
      if (cwd) {
        const project = projectForCwd(cwd, app.projects);
        app.selectProject(project?.id ?? cwd);
      }
      setError("");
      return app.selectSession(id);
    },
    newSession: (target, name, mode, bot) => {
      if (app.status !== "online") {
        setError("连接已断开，重新连接后才能新建任务。");
        return false;
      }
      navigationRevision.current += 1;
      setWorkspaceSessionId(undefined);
      const selected = target === undefined ? targetForCwd(app, workspaceCwd) : target;
      setWorkspaceOverride(selectedTargetCwd(app, selected));
      const draftId = `desktop-new-${browserId()}`;
      draftWorkspaces.current.set(draftId, selectedTargetCwd(app, selected) ?? null);
      pendingCreate.current = {
        draftId,
        navigationRevision: navigationRevision.current,
        previousSessionId: app.activeSessionId,
        failureCount: app.sessionCreationFailures ?? 0,
      };
      setCreationNeedsRetry(false);
      setNewDraftId(draftId);
      setError("");
      return app.newSession(selected, name, mode, bot);
    },
    openCcSession: (id, cwd, mode) => {
      if (app.status !== "online") {
        setError("连接已断开，重新连接后才能打开 CLI 会话。");
        return;
      }
      navigationRevision.current += 1;
      pendingCreate.current = null;
      setCreationNeedsRetry(false);
      setWorkspaceSessionId(undefined);
      setWorkspaceOverride(cwd);
      app.openCcSession(id, cwd, mode);
      setError("");
    },
  };
  const currentProject = workspaceCwd ? projectForCwd(workspaceCwd, app.projects) : undefined;
  const navigationSessions = React.useMemo(
    () =>
      app.sessions.map((item) => ({
        sessionId: item.id,
        title: item.title,
        cwd: item.cwd,
        preview: item.preview,
        startedAt: item.createdAt ?? item.updatedAt,
        lastActiveAt: item.lastActivityAt ?? item.createdAt ?? item.updatedAt,
        model: item.model ?? "",
        status: item.awaitingApproval
          ? "waiting_approval"
          : item.id === app.activeSessionId
            ? remoteSessionRunning(app.workSessionRead, item.id)
              ? "running"
              : app.chat.run
            : "saved",
        turnCount: 0,
      })),
    [app.sessions, app.activeSessionId, app.chat.run, app.workSessionRead],
  );
  // Panel association and other management views remain scoped to the actual
  // execution workspace, including an explicitly unbound conversation.
  const sessions = React.useMemo(
    () =>
      navigationSessions.filter((item) =>
        workspaceCwd === null
          ? item.cwd == null
          : item.cwd === workspaceCwd ||
            (currentProject && projectForCwd(item.cwd, app.projects)?.path === currentProject.path),
      ),
    [navigationSessions, workspaceCwd, currentProject, app.projects],
  );
  const associatePanelSession = (sessionId?: string): Promise<string> => {
    if (!mounted.current || workspaceRef.current !== workspaceCwd)
      return Promise.reject(new Error("工作区已改变，请重新关联对话。"));
    if (app.status !== "online")
      return Promise.reject(new Error("连接已断开，重新连接后才能关联对话。"));
    if (sessionId && !sessions.some((item) => item.sessionId === sessionId))
      return Promise.reject(new Error("此对话不在当前项目中，请刷新后重新选择。"));
    if (sessionId && sessions.find((item) => item.sessionId === sessionId)?.cwd !== workspaceCwd)
      return Promise.reject(new Error("此对话属于另一个项目目录，请先切换到对应工作区。"));
    finishPanelSession(new Error("已开始另一项对话关联。"));
    if (
      sessionId &&
      app.activeSessionId === sessionId &&
      !app.activeRoomId &&
      !app.loading.sessionHistory &&
      sessionFeed?.phase !== "loading" &&
      sessionFeed?.phase !== "failed" &&
      !app.notice &&
      !pendingCreate.current &&
      !creationNeedsRetry &&
      !emptyReplacement
    )
      return Promise.resolve(sessionId);
    return new Promise<string>((resolve, reject) => {
      const pending = {
        sessionId,
        previousSessionId: app.activeSessionId,
        navigationRevision: navigationRevision.current + 1,
        workspaceCwd,
        failureCount: app.sessionCreationFailures ?? 0,
        notice: app.notice,
        timer: setTimeout(() => finishPanelSession(new Error("关联对话超时，请重试。")), 30_000),
        resolve,
        reject,
      };
      pendingPanelSession.current = pending;
      try {
        if (sessionId) actions.selectSession(sessionId);
        else actions.newSession();
      } catch (cause) {
        finishPanelSession(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  };
  React.useLayoutEffect(() => {
    const pending = pendingPanelSession.current;
    if (!pending) return;
    if (
      app.status !== "online" ||
      pending.navigationRevision !== navigationRevision.current ||
      pending.workspaceCwd !== workspaceCwd ||
      app.activeRoomId
    ) {
      finishPanelSession(new Error("连接或工作区已改变，请重新关联对话。"));
      return;
    }
    if (
      (app.sessionCreationFailures ?? 0) > pending.failureCount ||
      (app.notice &&
        (app.notice !== pending.notice || (pending.sessionId && !app.loading.sessionHistory)))
    ) {
      finishPanelSession(new Error(app.notice || "对话未能就绪，请重试。"));
      return;
    }
    const id = app.activeSessionId;
    // A selected Session whose v3 read failed or was refused cannot be associated.
    if (id && id === pending.sessionId && sessionFeed?.phase === "failed") {
      finishPanelSession(new Error(sessionFeed.error || "对话未能就绪，请重试。"));
      return;
    }
    if (
      !id ||
      (pending.sessionId ? id !== pending.sessionId : id === pending.previousSessionId) ||
      app.loading.sessionHistory ||
      sessionFeed?.phase === "loading" ||
      pendingCreate.current ||
      creationNeedsRetry ||
      emptyReplacement
    )
      return;
    // Creation only acquires an active ID after its correlated Host acceptance;
    // selecting an existing ID also waits for history recovery to finish.
    if (activeTargetCwd(app) !== pending.workspaceCwd) {
      finishPanelSession(new Error("对话不属于当前工作区，请重新选择。"));
      return;
    }
    finishPanelSession(id);
  });
  const running =
    app.chat.run === "running" ||
    app.chat.run === "waiting" ||
    remoteSessionRunning(app.workSessionRead, feedId) ||
    app.approvals.some((approval) => !approval.asynchronous);
  // Only a Host FIFO may accept a turn while this conversation is busy; it runs
  // after the current turn (and its approvals) through the same submit path.
  const cliSettingsPending = Boolean(app.activeRoomId && app.ccModeRequest?.switching);
  const queueTarget = app.activeRoomId ?? app.activeSessionId;
  const canQueue =
    Boolean(app.turnQueueSupported && queueTarget) &&
    !app.activeRoom?.observing &&
    !cliSettingsPending &&
    !emptyReplacement;
  const queuedTurns = app.turnQueue?.entries.length ?? 0;
  const writer = app.workSessionRead.writer;
  const send = (options?: { modelTraceSource?: string }): boolean => {
    if (writer || emptyReplacement || cliSettingsPending) return false;
    if (
      sendingRef.current ||
      app.status !== "online" ||
      (running && !canQueue) ||
      app.activeRoom?.observing
    )
      return false;
    if (pendingCreate.current || creationNeedsRetry) return false;
    if (selectedModel && (app.loading.sessionHistory || !app.activeSessionId)) return false;
    if (activeTargetCwd(app) !== workspaceCwd) {
      setError("当前会话属于另一个工作区。请选择本项目的会话，或新建任务。");
      return false;
    }
    const id = activeIdRef.current;
    const retry = uncertainIntents.current.get(id);
    const current = retry?.separate?.draft ?? drafts.current.get(id);
    if (!current.text.trim() && !current.files.length) return false;
    const attachments = current.files.flatMap((file) => {
      const source = localFiles.current.get(file.id);
      return source ? [{ clientId: file.id, file: source }] : [];
    });
    if (attachments.length !== current.files.length) {
      setError("附件已失效，请重新选择。");
      return false;
    }
    const pending =
      !app.activeSessionId && !app.activeRoom
        ? { draftId: id, navigationRevision: navigationRevision.current, settled: false }
        : null;
    pendingNewSend.current = pending;
    const retryId =
      retry?.separate || retry?.revision === current.revision ? retry.clientMessageId : undefined;
    const connectionId = app.bots?.input || app.bots?.current ? undefined : nativeConnectionId(selectedModel);
    if ((retryId ? retry?.nativeConnectionId : connectionId) && !app.nativeModelSelection) {
      setError("当前桌面连接不支持这项原生模型选择。草稿和原发送意图已保留，请重新连接后再试。");
      return false;
    }
    if (
      !retryId &&
      connectionId &&
      !nativeChoices.some((choice) => choice.value === selectedModel)
    ) {
      setError("此模型连接已不可用，请刷新后重新选择。草稿仍保留。");
      return false;
    }
    const selection: {
      modelKey?: string;
      nativeConnectionId?: string;
      expectedModel?: string | null;
      modelTraceSource?: string;
      permissionMode: RemoteApp["permissionMode"];
    } =
      retryId && retry
        ? {
            modelKey: retry.modelKey,
            nativeConnectionId: retry.nativeConnectionId,
            ...(retry.expectedModel !== undefined && { expectedModel: retry.expectedModel }),
            ...(retry.modelTraceSource ? { modelTraceSource: retry.modelTraceSource } : {}),
            permissionMode: retry.permissionMode,
          }
        : {
            ...(connectionId
              ? { nativeConnectionId: connectionId }
              : selectedModel &&
                  selectedModel !== CURRENT_NATIVE_MODEL &&
                  // The Host runs a listed Session with its own model. Sending the one shown
                  // here would only be refused once somebody changed it elsewhere.
                  (chosenModel || !modelRow)
                ? { modelKey: selectedModel }
                : app.nativeModelSelection &&
                    chosenModel !== undefined &&
                    configuration?.defaults.text
                  ? { nativeConnectionId: configuration.defaults.text }
                  : {}),
            ...(chosenModel !== undefined &&
              pickedFrom.current.get(id)?.base !== undefined && {
                expectedModel: pickedFrom.current.get(id)!.base,
              }),
            permissionMode: app.permissionMode,
            ...(options?.modelTraceSource ? { modelTraceSource: options.modelTraceSource } : {}),
          };
    // Changed content is another message. Nothing asks about the first one any more.
    if (!retryId) retry?.forget?.();
    uncertainIntents.current.delete(id);
    const submitted = retry?.separate ?? drafts.current.take(id);
    changed();
    sendingRef.current = id;
    setSendingId(id);
    setError("");
    // A failed retry (including upload/offline failure before send) cannot
    // prove that the original uncertain submission was never admitted.
    let uncertainId: string | undefined = retryId;
    let forget = retryId ? retry?.forget : undefined;
    let retired = false;
    let rejectionReason: string | undefined;
    void app
      .sendChat({
        text: submitted.draft.text,
        attachments,
        ...(!app.activeRoomId && !app.bots?.input && !app.bots?.current ? selection : {}),
        ...(retryId ? { clientMessageId: retryId } : {}),
        onUncertain: (clientMessageId, forgetInput) => {
          uncertainId = clientMessageId;
          forget = forgetInput;
        },
        onRetired: () => {
          retired = true;
          uncertainId = undefined;
        },
        onRejected: (reason) => {
          rejectionReason = reason;
        },
      })
      .then((accepted) => {
        if (!accepted) {
          if (pendingNewSend.current === pending) {
            if (pending && uncertainId) pending.settled = true;
            else pendingNewSend.current = null;
          }
          // Keep an ambiguous input separate from later typing. Checking its
          // receipt must neither consume that typing nor submit the two together.
          const newer = drafts.current.get(id);
          const separate =
            uncertainId && (newer.text || newer.files.length) ? submitted : undefined;
          const restored = separate ? false : drafts.current.restore(submitted);
          if (uncertainId)
            uncertainIntents.current.set(id, {
              clientMessageId: uncertainId,
              separate,
              revision: drafts.current.get(id).revision,
              checked: !!retryId,
              forget,
              ...selection,
            });
          else forget?.();
          if (mounted.current) {
            changed();
            // A Host rejection retires the intent too; its reason is what the user needs.
            setError(
              retired && !rejectionReason
                ? "恢复已取消旧发送等待。内容和附件已保留为草稿，请核对记录后手动处理。"
                : uncertainId
                  ? separate
                    ? "上一条消息的送达结果未确认。新草稿已保留，再次发送会先核对上一条消息。"
                    : "无法确认消息是否已送达。内容已放回输入框；直接重试不会重复执行同一条消息。"
                  : [
                      rejectionReason,
                      restored === "merged"
                        ? "消息未送达。原内容和附件已放回输入框，之后输入的内容也已保留。"
                        : rejectionReason
                          ? "消息未送达，内容和附件已保留。"
                          : "消息未送达，内容和附件已保留。请检查连接后重试。",
                    ]
                      .filter(Boolean)
                      .join(" "),
            );
          }
        } else {
          // A chosen connection is a next-turn intent, not proof of the model
          // that ran. After acceptance, the label follows Host session metadata.
          if (selection.nativeConnectionId || selection.modelKey) modelAccepted(id, selectedModel);
          for (const file of submitted.draft.files) localFiles.current.delete(file.id);
          if (pending) pending.settled = true;
          if (mounted.current) changed();
        }
      })
      .catch((cause) => {
        if (pendingNewSend.current === pending) pendingNewSend.current = null;
        if (retry?.separate) uncertainIntents.current.set(id, retry);
        else drafts.current.restore(submitted);
        if (mounted.current) {
          changed();
          setError(cause instanceof Error ? cause.message : "发送失败，内容已保留。");
        }
      })
      .finally(() => {
        sendingRef.current = null;
        if (mounted.current) setSendingId(null);
      });
    return true;
  };
  const addFiles = (selected: FileList | null) => {
    if (!selected?.length) return;
    const id = activeIdRef.current;
    const current = drafts.current.get(id);
    if (!draftWorkspaces.current.has(id)) draftWorkspaces.current.set(id, workspaceCwd);
    const incoming = Array.from(selected);
    if (current.files.length + incoming.length > MOBILE_MAX_ATTACHMENTS) {
      setError(`每条消息最多添加 ${MOBILE_MAX_ATTACHMENTS} 张图片。`);
      return;
    }
    if (
      [...current.files, ...incoming].reduce((total, file) => total + file.size, 0) >
      MOBILE_MAX_ATTACHMENT_TOTAL_BYTES
    ) {
      setError("图片总大小不能超过 20 MiB。");
      return;
    }
    if (incoming.some((file) => file.type && !file.type.startsWith("image/"))) {
      setError("桌面远程会话目前支持图片附件，请选择图片文件。");
      return;
    }
    for (const file of incoming) {
      const id = browserId();
      localFiles.current.set(id, file);
      drafts.current.addFile(activeIdRef.current, {
        id,
        name: file.name,
        size: file.size,
        mimeType: file.type,
        path: "",
      });
    }
    changed();
    setError("");
  };
  const localDrafts = React.useMemo(
    () =>
      drafts.current
        .unsent()
        .filter((item) => item.sessionId.startsWith("desktop-new-"))
        .map((item) => ({ ...item, cwd: draftWorkspaces.current.get(item.sessionId) ?? null })),
    [draftRevision],
  );
  const selectSession = (id: string) => {
    if (id.startsWith("room:")) {
      // A CLI room's pending approvals are answered inside that room.
      const room = app.roomAttention?.find((item) => `room:${item.roomId}` === id);
      if (!room || !openAttentionRoom(app, room)) setError("这个 CLI 会话已不需要处理。");
      return;
    }
    if (id.startsWith("desktop-new-")) {
      if (app.status !== "online") {
        setError("连接已断开，重新连接后才能继续这个新任务。");
        return;
      }
      navigationRevision.current += 1;
      setWorkspaceSessionId(undefined);
      pendingCreate.current = {
        draftId: id,
        navigationRevision: navigationRevision.current,
        previousSessionId: app.activeSessionId,
        failureCount: app.sessionCreationFailures ?? 0,
      };
      setCreationNeedsRetry(false);
      const cwd = draftWorkspaces.current.get(id) ?? null;
      setWorkspaceOverride(cwd);
      setNewDraftId(id);
      app.newSession(targetForCwd(app, cwd));
      return;
    }
    actions.selectSession(id);
  };
  const title =
    app.activeRoom?.name ||
    // Only a Session with nothing to read yet is new; a failed or refused read is not.
    ((sessionFeed
      ? sessionFeed.phase === "empty" &&
        !sessionFeed.items.length &&
        !sessionFeed.optimistic?.length
      : !app.chat.items.length) &&
    !app.loading.sessionHistory &&
    !app.loading.roomOpening
      ? "新对话"
      : "") ||
    app.chat.title ||
    app.sessions.find((item) => item.id === app.activeSessionId)?.title ||
    sessionTitle(app.chat, activeId);
  const unconfirmed = uncertainIntents.current.get(activeId);
  // Once its text is changed, sending no longer asks the computer about it.
  const undecided =
    unconfirmed?.separate || unconfirmed?.checked || unconfirmed?.revision !== draft.revision;
  // A Session that is about to be replaced waits for no answer any more.
  const awaitsReceipt = () => !emptyReplacement && uncertainIntents.current.has(activeId);
  const chooseRuntimeModel = (modelKey: string, forceCreation = false) => {
    if (
      workspaceRef.current !== workspaceCwd ||
      activeIdRef.current !== activeId ||
      appRef.current.activeRoomId ||
      app.status !== "online" ||
      running ||
      queuedTurns > 0 ||
      sendingRef.current ||
      app.loading.sessionHistory ||
      emptyReplacement?.status === "pending" ||
      awaitsReceipt()
    )
      return;
    if (!app.nativeModelSelection && !modelKey && persistedModel === CURRENT_NATIVE_MODEL) {
      setError("当前桌面连接不支持切换原生模型，请更新桌面端后重试。");
      return;
    }
    if (
      modelKey &&
      !app.runtimeModels?.some((model) => model.key === modelKey) &&
      !nativeChoices.some((model) => model.value === modelKey)
    )
      return;
    if (emptyReplacement) {
      modelChoices.current.set(activeId, modelKey);
      changed();
      return;
    }
    if (
      forceCreation ||
      (modelKey && !app.activeSessionId && !pendingCreate.current) ||
      ((!modelKey || nativeConnectionId(modelKey)) &&
        (desktopRuntimeModel(activeMetadata) ||
          /^(codex|claude-code)\//.test(persistedModel) ||
          (/^(codex|claude-code)\//.test(selectedModel) && app.chat.items.length)))
    ) {
      // Returning from an external producer to Core creates an explicit
      // native session; omitting modelKey must never silently reuse the CLI.
      const previous = drafts.current.take(activeId).draft;
      actions.newSession();
      const nextId = pendingCreate.current!.draftId;
      drafts.current.setText(nextId, previous.text);
      for (const file of previous.files) drafts.current.addFile(nextId, file);
      modelChoices.current.set(nextId, modelKey);
      if (!modelKey) setError("已新建默认模型会话，输入内容已保留。");
    } else {
      modelChoices.current.set(activeId, modelKey);
      pickedFrom.current.set(activeId, modelRow ? { base: sessionRowModel(modelRow) } : {});
    }
    changed();
  };
  return {
    host: "desktop",
    terminal: app.terminal,
    workspaceApi: Boolean(session),
    connection:
      app.status === "online"
        ? "open"
        : app.status === "offline" || app.status === "unpaired"
          ? "closed"
          : "connecting",
    connectionMessage,
    // Skip the relay backoff wait; only meaningful while the socket is down.
    retryConnection: app.status === "offline" && !app.accessRequired ? app.reconnectNow : undefined,
    session,
    activeId,
    panelSessionId:
      app.activeRoomId ||
      creationNeedsRetry ||
      (pendingCreate.current && app.activeSessionId === pendingCreate.current.previousSessionId)
        ? undefined
        : app.activeSessionId,
    chat: app.chat,
    sessions,
    navigationSessions,
    navigationSessionsLoading: app.loading.sessions,
    navigationSessionsHasMore: Boolean(app.sessionsHasMore),
    loadMoreNavigationSessions: app.loadMoreSessions,
    workspaceCwd,
    workspaceKey,
    projects: app.projects,
    selectedProjectId: selectedProject?.id ?? workspaceCwd ?? undefined,
    selectProject: actions.selectProject,
    newSessionIn: (id) =>
      id === null ? actions.newSession({ projectId: null }) : actions.selectProject(id),
    selectPanelSession: (id) => associatePanelSession(id),
    newPanelSession: () => associatePanelSession(),
    workspaceName: workspaceCwd?.split(/[\\/]/).filter(Boolean).pop() || "无项目",
    title,
    configuration,
    configurationVersion,
    sessionsVersion,
    draft: draft.text,
    files: draft.files,
    uploading: sendingId === activeId,
    uploadBusy: sendingId !== null,
    hasUnsent: drafts.current.unsent().length > 0,
    uncertain: uncertainIntents.current.has(activeId),
    running,
    localDrafts,
    approvals: [
      ...app.approvals.map((approval) => ({
        id: approval.requestId,
        sessionId: approval.roomId ? undefined : approval.sessionId,
        ...(approval.asynchronous ? { asynchronous: true } : {}),
      })),
      // Other CLI rooms waiting on an approval: one jump target per room.
      ...(app.roomAttention ?? []).flatMap((room) =>
        room.approvalIds.length && room.sessionId
          ? [{ id: room.approvalIds[0]!, sessionId: `room:${room.roomId}`, label: room.name }]
          : [],
      ),
    ],
    approvalCount: (id) => app.approvals.filter((approval) => approval.sessionId === id).length,
    approvalContent: app.approvals.map((approval) => (
      <DesktopApproval key={approval.requestId} approval={approval} app={app} />
    )),
    error: error || app.notice || "",
    clearError: () => setError(""),
    setDraft: (text) => {
      if (!draftWorkspaces.current.has(activeIdRef.current))
        draftWorkspaces.current.set(activeIdRef.current, workspaceCwd);
      drafts.current.setText(activeIdRef.current, text);
      changed();
    },
    removeFile: (id) => {
      drafts.current.removeFile(activeIdRef.current, id);
      localFiles.current.delete(id);
      changed();
    },
    selectSession,
    bots: botList,
    startBot: (projectId, start, title, resumeKey) => {
      if (resumeKey && !canResumeBot(resumeKey)) return;
      const opened = actions.newSession({projectId}, title, "desktop", start);
      if (opened && resumeKey && pendingCreate.current) pendingCreate.current.resumeKey = resumeKey;
    },
    newSession: () => actions.newSession(),
    send,
    stop: app.stopRun,
    addFiles,
    refreshSessions: () => {
      app.refreshSessions();
      setSessionsVersion((value) => value + 1);
    },
    refreshConfiguration,
    onAuthLost,
    renderSidebar: (navigation) => (
      <DesktopSidebar
        cliCwd={
          workspaceCwd ? (projectForCwd(workspaceCwd, app.projects)?.path ?? workspaceCwd) : null
        }
        app={{
          ...actions,
          activeProjectId: selectedProject?.id ?? null,
          activeProjectCwd: workspaceCwd,
        }}
        navigation={navigation}
      />
    ),
    composerControls: (
      <DesktopChatControls
        app={actions}
        projectId={selectedProject?.id ?? workspaceCwd ?? null}
        busy={sendingId !== null || uncertainIntents.current.has(activeId)}
      />
    ),
    chatControls: (
      <>
        {writer && <WriterActions key={writer.sessionId} writer={writer}
          onFork={selectSession} disabled={app.status !== "online" || running} />}
        <DesktopCliSessionActions app={actions} />
        {app.activeSessionId && uncertainIntents.current.has(activeId) && app.reloadHistory ? (
          <button
            className="library-button"
            disabled={
              app.status !== "online" || running || app.loading.sessionHistory || sendingId !== null
            }
            onClick={app.reloadHistory}
          >
            重新载入会话核对记录
          </button>
        ) : null}
        {unconfirmed?.forget && undecided ? (
          <button
            className="library-button"
            title="原消息可能已经送达，再发可能会重复"
            disabled={sendingId !== null}
            onClick={() => {
              unconfirmed.forget?.();
              if (unconfirmed.separate) drafts.current.restore(unconfirmed.separate);
              uncertainIntents.current.delete(activeId);
              setError("已保留为草稿。原消息可能已经送达，再发可能会重复。");
              changed();
            }}
          >
            放弃核对，保留为草稿
          </button>
        ) : null}
      </>
    ),
    modelSelector:
      app.activeRoomId || app.activeRoom ? (
        <DesktopCliModelPicker
          app={actions}
          busy={sendingId !== null || uncertainIntents.current.has(activeId)}
        />
      ) : (
        <DesktopModelPicker
          key={`${workspaceKey}:${activeId}`}
          models={app.runtimeModels ?? []}
          nativeChoices={nativeChoices}
          currentNativeLabel={
            activeModelMetadata.current?.sessionId === activeId
              ? activeModelMetadata.current.nativeLabel
              : undefined
          }
          value={selectedModel}
          defaultLabel={(() => {
            const connection = configuration?.connections.find(
              (item) => item.id === configuration.defaults.text,
            );
            return (connection && connectionModelLabel(configuration, connection)) || "默认模型";
          })()}
          defaultDisabled={!app.nativeModelSelection && persistedModel === CURRENT_NATIVE_MODEL}
          loading={app.runtimeModelsLoading}
          error={app.runtimeModelsError}
          disabled={
            app.status !== "online" ||
            running ||
            // Queued turns carry the model chosen when they were queued.
            queuedTurns > 0 ||
            sendingId !== null ||
            app.loading.sessionHistory ||
            emptyReplacement?.status === "pending" ||
            awaitsReceipt()
          }
          onRefresh={app.refreshRuntimeModels}
          onChange={chooseRuntimeModel}
          onRetryCreation={
            emptyReplacement?.status === "failed"
              ? () => {
                  const current = appRef.current;
                  if (
                    current.activeSessionId === emptyReplacement.fromSessionId &&
                    current.emptySessionReplacement?.fromSessionId ===
                      emptyReplacement.fromSessionId &&
                    current.emptySessionReplacement.status === "failed"
                  )
                    current.retryEmptySessionReplacement?.();
                }
              : creationNeedsRetry
                ? () => chooseRuntimeModel(selectedModel, true)
                : undefined
          }
        />
      ),
    goalActions: app.activeSessionId ? (
      <>
        <button
          className="library-button"
          disabled={app.goalControlBusy}
          onClick={() => app.extendGoal(app.activeSessionId!)}
        >
          {app.goalControlBusy
            ? "处理中…"
            : remoteSessionRunning(app.workSessionRead, app.activeSessionId) && !app.chat.goalPaused
              ? "追加轮次"
              : "恢复目标"}
        </button>
        <button
          className="library-button"
          disabled={app.goalControlBusy}
          onClick={() => app.clearGoal(app.activeSessionId!)}
        >
          结束目标
        </button>
      </>
    ) : undefined,
    sendBlockedReason: writer ? "会话已在另一个应用中打开。请关闭后重试，或创建聊天分支。" : cliSettingsPending ? "正在应用 CLI 设置，输入内容会保留。" : undefined,
    loading:
      app.loading.sessionHistory ||
      app.loading.roomOpening ||
      Boolean(pendingCreate.current) ||
      Boolean(emptyReplacement),
    historyHasEarlier: app.historyHasEarlier,
    historyLoadingEarlier: app.historyLoadingEarlier,
    historyEarlierError: app.historyEarlierError,
    loadEarlierHistory: app.loadEarlierHistory,
    reloadHistory: app.reloadHistory,
    loadingFailed: emptyReplacement?.status === "failed",
    loadingLabel: emptyReplacement
      ? emptyReplacement.status === "failed"
        ? "新会话未建立。输入内容和附件已保留，请重试建立会话。"
        : "正在重新建立未发送的会话，输入内容和附件会保留。"
      : undefined,
    readOnly: app.activeRoom?.observing,
    readOnlyNote: app.activeRoom?.observing
      ? "正在只读查看外部 CLI 对话；继续前需要明确接管。"
      : undefined,
    readOnlyAction: <DesktopTakeOver app={app} />,
    ...subagentControls(app),
    ...(sessionFeed && { sessionFeed }),
    turnQueue: app.turnQueueSupported
      ? {
          canQueue,
          state: app.turnQueue,
          online: app.status === "online",
          currentPermissionMode: app.activeRoomId ? undefined : app.permissionMode,
          move: app.moveQueuedTurn,
          cancel: (entryId) => app.cancelQueuedTurn?.(entryId),
          retry: (entryId) => app.retryQueuedTurn?.(entryId),
          resume: () => app.resumeTurnQueue?.(),
          clear: () => app.clearTurnQueue?.(),
        }
      : undefined,
    statusBadges: app.activeRoom
      ? [
          {
            label: app.activeRoom.kind === "codex" ? "Codex CLI" : "Claude Code CLI",
            tone: "accent" as const,
          },
          ...(app.activeRoom.observing ? [{ label: "只读观察", tone: "warning" as const }] : []),
        ]
      : undefined,
    attachmentAccept: "image/*",
    cameraAttachments: true,
    unreadSessionIds: app.unreadSessionIds,
    accountName: app.deviceName,
    showTurnCounts: false,
    logout: () => {
      // The request already carries this browser's cookie, so the host revokes
      // the HTTP session whenever it arrives; a stalled network must not keep
      // the device signed in and connected locally.
      void post("/api/v1/auth/logout").catch(() => undefined);
      app.logout();
    },
    onHostNotification: (method, _params) => {
      if (method === "serve/sessionsChanged") {
        appRef.current.refreshSessions();
        setSessionsVersion((value) => value + 1);
      }
      // A Panel mutation names its binding project, while this view may execute
      // in a secondary root or an external worktree. Treat this as invalidation
      // only: reread the current authorized workspace, never the notified path.
      if (method === "serve/configurationChanged") void refreshConfiguration();
    },
  };
}

function WriterActions({ writer, onFork, disabled }: {
  writer: NonNullable<RemoteApp["workSessionRead"]["writer"]>;
  onFork: (id: string) => void;
  disabled: boolean;
}) {
  const [pending, setPending] = React.useState(false);
  const [notice, setNotice] = React.useState("");
  async function resolve(action: "retry" | "fork") {
    if (pending || disabled) return;
    setPending(true);
    setNotice("");
    try {
      const result = await writer.resolve(action);
      if (result.kind === "forked") onFork(result.sessionId);
      if (result.kind === "occupied") setNotice("会话仍被占用");
      if (result.kind === "failed") setNotice("操作失败，请检查会话列表后重试");
    } catch {
      setNotice("操作失败，请检查连接后重试");
    } finally {
      setPending(false);
    }
  }
  return <>
    <span role="status">{notice || "会话已在另一个应用中打开"}</span>
    <button className="library-button" disabled={pending || disabled} onClick={() => void resolve("retry")}>重试</button>
    <button className="library-button" disabled={pending || disabled} onClick={() => void resolve("fork")}>创建聊天分支</button>
  </>;
}
