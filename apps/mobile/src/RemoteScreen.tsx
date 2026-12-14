import { WorkSessionTranscript } from "./WorkSessionTranscript";
import { HistoryRecovery } from "./HistoryRecovery";
import { historyPaging, LatestMessageButton } from "./HistoryPaging";
import { MobilePushSettings, useNotificationOpen } from "./MobilePushSettings";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CurrentComputer } from "./direct-computer-list";
import { updateRecentComputer } from "./recent-computers";
import { type HostTarget } from "./host-target";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRemoteApp, type CcCliKind, type RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import { projectForCwd } from "@codeshell/web/lib/format";
import { remotePlatform } from "@codeshell/web/lib/platform";
import { ConnectWaitNotice, NewSessionActions, type SessionKind } from "./NewSessionActions";
import { useWhenOnline } from "./create-when-online";
import { CliCreateForm } from "./CliSessionBrowser";
import { cliCreateProblem, cliKindNames } from "./cli-room-create";
import { HostHome, Row, ProjectList, useTerminalList } from "./HostHome";
import { SessionDrawer, type DrawerOptions } from "./SessionDrawer";
import { EdgeBack } from "./EdgeBack";
import { MimiSettings } from "./MimiSettings";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { MimiAvatar } from "./MimiAvatar";
import { MimiWorkspace } from "./MimiWorkspace";
import { workbenchApi } from "./workbench-api";
import { PanelsTool } from "./PanelsTool";
import { NativeTerminal } from "./NativeTerminal";
import { ChatImageScope } from "./ChatImage";
import {
  ChatItemView,
  TranscriptError,
  writerConflict,
  transcriptKey,
  transcriptRows,
  type TranscriptRow,
} from "./ChatItemView";
import { AccountScreen } from "./AccountScreen";
import { ChatSettings, SessionGoal, modelRoute, NATIVE_PREFIX } from "./ChatSettings";
import {
  SettingsPanel,
  parentSettingsSection,
  type SettingsSection,
  type SettingsTarget,
} from "./SettingsPanel";
import { SubagentScreen } from "./SubagentScreen";
import { ApprovalCard } from "./ApprovalCard";
import { GoalConsentCard } from "./GoalConsentCard";
import { formatSessionActivity } from "./session-activity";
import { MobileMessageDraft, moveUnusedWorkDraft, type PhoneModelChoice } from "./message-draft";
import { PhoneComposer } from "./PhoneComposer";
import { SessionChatControls } from "./SessionChatControls";
import { usePhoneLanguage } from "./phone-language";
import { PhonePanelBrowser } from "./PhonePanelBrowser";
import { PhoneConversation } from "./PhoneConversation";
import { RecentTranscripts, transcriptPreview } from "./session-preview";
import { transcriptPaint, useInvertedChatScroll } from "./inverted-chat-scroll";
import { KeyboardAvoidingBox, useKeyboardVisible } from "./KeyboardAvoidingBox";
import { colors, ui } from "./theme";
import { useMimiChatPushes } from "./useMimiChat";

const STATUS_LABEL: Record<RemoteApp["status"], string> = {
  connecting: "连接中…",
  authenticating: "验证中…",
  unpaired: "未配对",
  online: "已连接",
  offline: "已断开，正在重连…",
};

function modelChoice(choice: string, label: string): PhoneModelChoice | undefined {
  if (!choice) return undefined;
  return choice.startsWith(NATIVE_PREFIX)
    ? { kind: "native", id: choice.slice(NATIVE_PREFIX.length), label }
    : { kind: "external", id: choice, label };
}
type Place = "computer" | "cloud";
type WorkbenchTab = "chat" | "mimi" | "settings";

type DotPage = "dot" | "panels" | "terminal";
type Sheet =
  | CcCliKind
  | "choose-kind"
  | "create"
  | "sessions"
  | "chat-settings"
  | { page: DotPage | "goal"; sessionId: string };

type Page = { kind: "home" | "sessions" | "projects" } | { kind: "project"; key?: string };

export function RemoteScreen({
  target,
  rememberAddress,
  onSwitchHost,
  onAccountChange,
  onConnectionChange,
  onDisconnect,
}: {
  target: HostTarget;
  rememberAddress: boolean;
  onSwitchHost: (current?: {
    release: () => Promise<boolean>;
    showPlace: (place: Place) => void;
  }) => void;
  onAccountChange: (authenticated: boolean) => void;
  onConnectionChange: (computer: CurrentComputer) => void;
  onDisconnect: (reason?: string) => void;
}) {
  const [tab, setTab] = useState<WorkbenchTab>("chat");
  const { t } = usePhoneLanguage();
  const [requestedSheet, setSheet] = useState<Sheet | null>(null);
  const [drawer, setDrawer] = useState<DrawerOptions>({
    mode: "time",
    provider: "all",
    external: false,
  });
  const [roomRoute, setRoomRoute] = useState<{ drawer: boolean; retry?: CcCliKind } | null>(null);
  const [createProjectPath, setCreateProjectPath] = useState<string | null>();
  const [createMode, setCreateMode] = useState<RemoteApp["permissionMode"] | "desktop">("desktop");
  const createFromDrawer = useRef(false);
  const creatingCli =
    requestedSheet === "codex" || requestedSheet === "claude-code" ? requestedSheet : null;
  const drawerCli = requestedSheet === "sessions" && drawer.external;
  const mimiPushes = useMimiChatPushes();
  const app = useRemoteApp({
    sessionCatalog: "all",
    externalGoalConsent: true,
    workSessionV2: true,
    externalCliSessions: tab === "mimi" || drawerCli || !!roomRoute || !!creatingCli,
    discoverExternalCliSessions: false,
    externalRoomApprovals: tab === "mimi" || !!roomRoute,
    onNotification: mimiPushes.onNotification,
  });
  const relay = !!(target.relay || target.accountRelay);
  const insets = useSafeAreaInsets();
  const keyboardVisible = useKeyboardVisible();
  const [selection, setSelection] = useState<{
    id?: string;
    viewKey?: string;
    draftKey?: string;
    creationFailures: number;
    pendingDraft?: MobileMessageDraft;
    pendingKey?: string;
    pendingAuthority?: string;
    project?: MobileProjectMeta | null;
  }>();
  const chatList = useRef<FlatList<TranscriptRow>>(null);
  const recentTranscripts = useRef(new RecentTranscripts<TranscriptRow>()).current;
  const drafts = useRef(new Map<string, MobileMessageDraft>());
  useEffect(() => {
    const attached = drafts.current;
    return () => {
      for (const draft of attached.values()) draft.dispose();
    };
  }, []);
  const [, refreshDraft] = useReducer((revision: number) => revision + 1, 0);
  const [page, setPage] = useState<Page>({ kind: "home" });
  const tabHistory = useRef<WorkbenchTab[]>([]);
  const sessionOrigin = useRef<WorkbenchTab>("chat");
  const selectTab = (next: WorkbenchTab) => {
    if (next === tab) return;
    tabHistory.current = [
      ...tabHistory.current.filter((item) => item !== next && item !== tab),
      tab,
    ];
    setTab(next);
  };
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget | null>(null);
  const [mimiAppearance, setMimiAppearance] = useState<string>();
  const [showMimiActivity, setShowMimiActivity] = useState(false);
  const [mimiSettings, setMimiSettings] = useState(false);
  // A Mimi notification opens her conversation; others just resume the connection.
  useNotificationOpen(app.reauthenticate ?? app.reconnectNow, (kind) => {
    if (kind !== "mimiReply" && kind !== "mimiFailed") return;
    setMimiSettings(false);
    setPlace("computer");
    selectTab("mimi");
  });
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  // Where tasks run. Switching only changes the visible surface: the computer
  // workbench stays mounted, so its session, scroll position and draft survive.
  const [place, setPlaceState] = useState<Place>("computer");
  const [cloudOpened, setCloudOpened] = useState(false);
  const setPlace = useCallback((next: Place) => {
    if (next === "cloud") setCloudOpened(true);
    setPlaceState(next);
  }, []);
  // Per-session model choice for the next message; "" keeps the session's model.
  const pendingModel = useRef<{ choice: string; label: string; text: string }>(undefined);

  const { origin } = target;
  const api = useMemo(() => workbenchApi(origin), [origin]);
  const environmentId = target.relay?.environmentId ?? app.hostIdentity?.environmentId;
  const deviceName = target.relay?.name ?? app.hostIdentity?.name ?? new URL(origin).host;
  useEffect(() => {
    onConnectionChange({
      origin,
      name: deviceName,
      environmentId,
      relay: relay,
      status: app.status,
    });
    if (rememberAddress && !relay && app.status === "online")
      void updateRecentComputer(origin, deviceName, environmentId).catch(() => {});
  }, [origin, deviceName, environmentId, relay, app.status, onConnectionChange, rememberAddress]);
  const [lastSession, setLastSession] = useState<{ id: string; title?: string } | null>(() => {
    const id = remotePlatform().storage()?.getItem("cs.lastSession");
    return id ? { id } : null;
  });
  const lastOpenRevision = useRef(0);
  const sessionKey = environmentId ? "app.lastSession." + environmentId : undefined;
  useEffect(() => {
    if (!sessionKey) return;
    const revision = lastOpenRevision.current;
    let active = true;
    void AsyncStorage.getItem(sessionKey)
      .then((value) => {
        if (active && revision === lastOpenRevision.current && value) {
          const item = JSON.parse(value);
          if (typeof item?.id === "string" && typeof item?.title === "string") setLastSession(item);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [sessionKey]);
  const panelSessionId =
    place === "computer" &&
    tab === "chat" &&
    !mimiSettings &&
    !app.activeRoomId &&
    app.subagents?.view?.kind !== "session" &&
    selection?.id === app.activeSessionId
      ? selection?.id
      : undefined;
  const dotSheet = typeof requestedSheet === "object" ? requestedSheet : null;
  const sheet =
    typeof requestedSheet === "string"
      ? requestedSheet
      : dotSheet && dotSheet.sessionId === panelSessionId
        ? dotSheet.page
        : null;
  useEffect(() => {
    if (dotSheet && dotSheet.sessionId !== panelSessionId) setSheet(null);
  }, [dotSheet, panelSessionId]);
  const openDotPage = (page: DotPage) => {
    if (panelSessionId) setSheet({ page, sessionId: panelSessionId });
  };
  const terminals = useTerminalList(app.terminal, app.status === "online" && sheet === "dot");
  const project =
    page.kind === "project" ? app.projects.find((p) => (p.id ?? p.path) === page.key) : undefined;
  const mimiVisible = place === "computer" && tab === "mimi" && !sheet && !mimiSettings;
  const view = selection ? "chat" : page.kind;
  const replacement = app.emptySessionReplacement;
  const moveTo = selection?.id && !app.activeRoomId && replacement?.status === "complete" &&
    replacement.fromSessionId === selection.id && replacement.toSessionId === app.activeSessionId
    ? replacement.toSessionId : undefined;
  const creationFailed = selection?.pendingDraft && !selection.id &&
    (app.sessionCreationFailures ?? 0) !== selection.creationFailures;
  const sessionId = moveTo ?? selection?.id ?? (!creationFailed ? app.activeSessionId : undefined);
  const read = app.workSessionRead;
  const sessionRead = read?.selection?.sessionId === sessionId ? read?.selection : undefined;
  const draftTarget = read?.draftTarget?.sessionId === sessionId ? read?.draftTarget : undefined;
  const draftKey = draftTarget?.key ??
    (sessionRead?.phase === "legacy" ? JSON.stringify(["read-only", read?.draftAuthority, sessionId]) : undefined);
  const sourceDraft = moveTo && selection?.draftKey ? drafts.current.get(selection.draftKey) : undefined;
  const pendingDraft = selection?.pendingAuthority === read?.draftAuthority ? selection?.pendingDraft : undefined;
  const draft = draftKey
    ? drafts.current.get(draftKey) ?? (sourceDraft?.canMoveToReplacement ? sourceDraft : pendingDraft)
    : pendingDraft;

  useLayoutEffect(() => {
    if (!selection) return;
    if (selection.id && app.activeSessionId !== selection.id) {
      if (!moveTo) {
        setSelection(undefined);
        return;
      }
      if (!draftKey) return;
      if (selection.draftKey) moveUnusedWorkDraft(drafts.current, selection.draftKey, draftKey);
      if (!drafts.current.has(draftKey)) drafts.current.set(draftKey, new MobileMessageDraft());
      setSelection({ ...selection, id: moveTo, draftKey, viewKey: selection.viewKey ?? selection.id });
      return;
    }
    const confirmed = selection.id ?? (!creationFailed ? app.activeSessionId : undefined);
    if (!confirmed || !draftKey) return;
    if (!drafts.current.has(draftKey)) {
      drafts.current.set(draftKey, pendingDraft ?? new MobileMessageDraft());
      refreshDraft();
    }
    if (selection.pendingKey && drafts.current.get(draftKey) === selection.pendingDraft)
      drafts.current.delete(selection.pendingKey);
    if (selection.id !== confirmed || selection.draftKey !== draftKey)
      setSelection({ ...selection, id: confirmed, draftKey, pendingDraft: undefined, pendingKey: undefined });
  }, [selection, app.activeSessionId, creationFailed, moveTo, draftKey, pendingDraft, refreshDraft]);

  const selectedModel = draft?.model
    ? (draft.model.kind === "native" ? NATIVE_PREFIX : "") + draft.model.id
    : "";
  const selectedTitle = app.sessions.find((s) =>
    s.id === selection?.id && (!draftTarget?.cwd || s.cwd === draftTarget.cwd),
  )?.title ?? (draftTarget && sessionRead?.phase !== "v2" ? "原会话草稿" : app.chat.title);
  useEffect(() => {
    if (selection?.id && selection.id === app.activeSessionId && app.status === "online") {
      lastOpenRevision.current += 1;
      const remembered = { id: selection.id, title: selectedTitle || "未命名会话" };
      remotePlatform().storage()?.setItem("cs.lastSession", selection.id);
      setLastSession(remembered);
      if (sessionKey)
        void AsyncStorage.setItem(sessionKey, JSON.stringify(remembered)).catch(() => {});
    }
  }, [selection?.id, app.activeSessionId, app.status, selectedTitle, sessionKey]);
  const back = useCallback(() => {
    if (place === "cloud") {
      setPlace("computer");
      return true;
    }
    if (tab === "settings" && settingsSection) {
      setSettingsSection(parentSettingsSection(settingsSection, settingsTarget?.kind === "global"));
      return true;
    }
    if (tab === "mimi" && showMimiActivity) {
      setShowMimiActivity(false);
      return true;
    }
    if (tab !== "chat") {
      setTab(tabHistory.current.pop() ?? "chat");
      return true;
    }
    if (app.subagents?.view?.kind === "session") {
      app.subagents.close();
      return true;
    }
    if (selection) {
      app.cancelPendingCreation?.();
      setSelection(undefined);
      if (sessionOrigin.current !== "chat") setTab(sessionOrigin.current);
      sessionOrigin.current = "chat";
    } else if (page.kind === "home") {
      const previous = tabHistory.current.pop();
      if (!previous) return false;
      setTab(previous);
    } else if (page.kind === "project") {
      setPage({ kind: "projects" });
      app.refreshSessions([]);
    } else setPage({ kind: "home" });
    return true;
  }, [
    place,
    setPlace,
    tab,
    settingsSection,
    showMimiActivity,
    settingsTarget,
    selection,
    page.kind,
    app.cancelPendingCreation,
    app.refreshSessions,
    app.subagents,
  ]);

  useEffect(() => {
    const listener = BackHandler.addEventListener("hardwareBackPress", back);
    return () => listener.remove();
  }, [back]);

  const openSession = (id?: string, target?: MobileProjectMeta | null) => {
    if (!id && target === undefined) {
      setSheet("create");
      return;
    }
    // Right after returning from the background the relay is still connecting:
    // hold the tap and run it once online instead of dropping it silently.
    if (app.status !== "online") return whenOnline.defer(() => openLater.current(id, target));
    // A new conversation supersedes a pending CLI open (the Host cancels it too).
    if (!id && app.ccModeRequest) setRoomRoute(null);
    const opened = id
      ? app.selectSession(id)
      : app.newSession(
          target?.id ? { projectId: target.id } : (target?.path ?? { projectId: null }),
          undefined,
          "desktop",
        );
    if (opened) {
      setSheet(null);
      sessionOrigin.current = tab;
      setSettingsTarget(null);
      setPlace("computer");
      setTab("chat");
      const pendingKey = !id ?
        JSON.stringify(["pending-work", read?.draftAuthority, target?.id ?? target?.path ?? null]) :
        undefined;
      const pendingDraft = pendingKey
        ? drafts.current.get(pendingKey) ?? new MobileMessageDraft()
        : undefined;
      if (pendingKey && pendingDraft) drafts.current.set(pendingKey, pendingDraft);
      if (pendingDraft && pendingModel.current) {
        const carried = pendingModel.current;
        pendingModel.current = undefined;
        pendingDraft.edit(carried.text);
        pendingDraft.model = modelChoice(carried.choice, carried.label);
      }
      setSelection({ id, creationFailures: app.sessionCreationFailures ?? 0, pendingDraft, pendingKey,
        pendingAuthority: read?.draftAuthority, project: target });
    }
  };
  const whenOnline = useWhenOnline(app.status);
  const openLater = useRef(openSession);
  openLater.current = openSession;

  const openUnassigned = () => {
    setSelection(undefined);
    setSheet(null);
    setSettingsTarget(null);
    app.refreshSessions([]);
    setPlace("computer");
    setTab("chat");
    setPage({ kind: "project" });
  };
  const openProject = (item: MobileProjectMeta) => {
    if (app.status !== "online") return;
    setSettingsTarget({ kind: "project", cwd: item.path });
    app.refreshSessions([item.path, ...(item.roots ?? []).map((root) => root.path)]);
    setPlace("computer");
    setTab("chat");
    setPage({ kind: "project", key: item.id ?? item.path });
  };

  useEffect(() => {
    if (app.status === "online" && view !== "home") app.refreshSessions();
    // Mirrors the web client: pull the catalog whenever the socket comes online.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.status]);

  useEffect(() => {
    if (view !== "home" || tab !== "chat" || sheet || app.status !== "online") return;
    const refresh = () => {
      if (AppState.currentState !== "background" && AppState.currentState !== "inactive")
        app.refreshSessions([]);
    };
    refresh();
    const timer = setInterval(refresh, 15000);
    return () => clearInterval(timer);
  }, [view, tab, sheet, app.status, app.refreshSessions]);
  const leaving = useRef(false);
  const [endingRelay, setEndingRelay] = useState(false);
  const [disconnectError, setDisconnectError] = useState("");
  const logout = async () => {
    if (leaving.current) return;
    leaving.current = true;
    if (relay) setEndingRelay(true);
    try {
      if (app.mobilePush?.enabled && !(await app.mobilePush.update(null))) {
        setDisconnectError("关闭后台通知失败，请重连后再断开。");
        return;
      }
      if ((await app.logout()) !== false) onDisconnect();
    } finally {
      leaving.current = false;
      setEndingRelay(false);
    }
  };
  const chooseComputer = () => {
    onSwitchHost({
      showPlace: setPlace,
      release: async () => !relay || (await app.logout()) !== false,
    });
  };
  const picker = sheet === "sessions";
  const currentProject = selection && draftTarget
    ? app.projects.find((p) => p.id === draftTarget.projectId)
    : selection
    ? projectForCwd(
        app.sessions.find((s) => s.id === sessionId)?.cwd ?? app.activeCwd,
        app.projects,
      ) ?? selection.project ?? undefined
    : project;
  const currentCwd = selection && draftTarget ? draftTarget.cwd :
    currentProject?.path ?? app.activeCwd ?? undefined;
  const targetScope: SettingsTarget =
    settingsTarget ?? (currentCwd ? { kind: "project", cwd: currentCwd } : { kind: "global" });
  const panelCwd = selection && draftTarget ? draftTarget.cwd : selection
    ? (app.activeCwd ?? app.sessions.find((s) => s.id === selection.id)?.cwd ?? undefined)
    : currentProject?.path;
  const openPicker = () => {
    app.refreshSessions([]);
    setSheet("sessions");
  };
  const chooseSessionKind = (scope?: MobileProjectMeta | null) => {
    createFromDrawer.current = picker;
    setCreateProjectPath(scope === null ? null : (scope?.path ?? currentProject?.path));
    setSheet("choose-kind");
  };
  const startCreation = (kind: SessionKind, scope?: MobileProjectMeta | null) => {
    // Offline: the CLI form says why it cannot start yet; CodeShell waits in openSession.
    // A pending CLI open is superseded by the new session, not a reason to ignore the tap.
    if (app.ccModeRequest) setRoomRoute(null);
    if (requestedSheet !== "choose-kind") createFromDrawer.current = picker;
    app.subagents?.close();
    if (kind === "codeshell") {
      openSession(undefined, scope);
      return;
    }
    setCreateMode("desktop");
    setCreateProjectPath(scope === null ? null : (scope?.path ?? currentProject?.path));
    setSheet(kind);
  };
  const selectedCreateProject = app.projects.find((p) => p.path === createProjectPath);
  const createProblem = creatingCli
    ? cliCreateProblem(t, {
        online: app.status === "online",
        supported: !!app.ccRoomCreateSupported && !!app.createCcRoom,
        projectPath: selectedCreateProject?.path,
      })
    : undefined;
  const closeSheet = () => {
    whenOnline.cancel();
    if (
      (creatingCli || sheet === "create" || sheet === "choose-kind") &&
      createFromDrawer.current
    ) {
      setSheet("sessions");
      return;
    }
    if (picker && project)
      app.refreshSessions([project.path, ...(project.roots ?? []).map((root) => root.path)]);
    setSheet(null);
  };
  const leaveChat = () => {
    app.cancelPendingCreation?.();
    app.subagents?.close();
    setSelection(undefined);
    setSheet(null);
  };
  const returnToChatRoot = () => {
    leaveChat();
    sessionOrigin.current = "chat";
    setPage({ kind: "home" });
  };

  const roomId = app.activeRoomId;
  useEffect(() => {
    if (!roomRoute || roomId || app.ccModeRequest || app.ccRoomCreating) return;
    setRoomRoute(null);
    setSheet(roomRoute.retry ?? (roomRoute.drawer ? "sessions" : null));
  }, [roomRoute, roomId, app.ccModeRequest, app.ccRoomCreating]);
  const closeRoom = () => {
    app.leaveRoom();
    if (roomRoute) {
      setRoomRoute(null);
      setSheet(roomRoute.drawer ? "sessions" : null);
    }
  };
  const roomDraft = roomId ? drafts.current.get("room:" + roomId) : undefined;
  useEffect(() => {
    if (roomId && !drafts.current.has("room:" + roomId)) {
      drafts.current.set("room:" + roomId, new MobileMessageDraft());
      refreshDraft();
    }
  }, [roomId]);

  if (place === "computer" && relay && (app.accountAccessRequired || app.status === "unpaired")) {
    return (
      <View style={[ui.screen, styles.center]}>
        <Text style={ui.title}>请重新验证这台电脑</Text>
        <Text style={[ui.muted, styles.centerText]}>
          {endingRelay ? "正在结束授权…" : app.logoutError || deviceName + " 的授权已结束。"}
        </Text>
        <Pressable
          style={ui.button}
          disabled={endingRelay}
          onPress={app.logoutError ? logout : () => onSwitchHost()}
        >
          <Text style={ui.buttonText}>{app.logoutError ? "重试退出" : "返回我的电脑"}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={chooseComputer}>
          <Text style={ui.ghostText}>切换工作区</Text>
        </Pressable>
      </View>
    );
  }
  if (place === "computer" && app.status === "unpaired") {
    return (
      <View style={[ui.screen, styles.center, { paddingTop: insets.top }]}>
        <Text style={ui.title}>这台手机还没有和电脑配对</Text>
        <Text style={[ui.muted, styles.centerText]}>
          配对码只能用一次，10
          分钟内有效。如果这台手机曾被撤销，请先在电脑「手机遥控」的设备列表中删除对应的已撤销设备，再生成新的二维码扫码配对。
        </Text>
        <Pressable style={ui.button} onPress={() => onDisconnect()}>
          <Text style={ui.buttonText}>重新扫码</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={chooseComputer}>
          <Text style={ui.ghostText}>切换工作区</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[ui.screen, { paddingTop: insets.top }]}>
      <View
        aria-hidden={!!sheet || undefined}
        style={{ flex: 1, width: "100%", maxWidth: 1100, alignSelf: "center" }}
      >
        {disconnectError ? (
          <Text accessibilityRole="alert" style={styles.notice}>
            {disconnectError}
          </Text>
        ) : null}
        {(place !== "computer" || tab !== "mimi") && (
          <Header
            app={app}
            deviceName={deviceName}
            title={
              tab === "mimi"
                ? "Mimi"
                : tab === "settings"
                  ? "设置"
                  : view === "chat"
                    ? selectedTitle || "新会话"
                    : view === "project"
                      ? project?.name || "无项目"
                      : view === "projects"
                        ? "项目"
                        : "会话"
            }
            place={place}
            onSwitch={chooseComputer}
            onPicker={openPicker}
            onDot={place === "computer" && panelSessionId ? () => openDotPage("dot") : undefined}
          />
        )}
        <MobilePushSettings
          push={app.mobilePush}
          online={app.status === "online"}
          visible={place === "computer" && tab === "settings" && settingsSection === "phone"}
          origin={origin}
        />
        {cloudOpened ? (
          <View style={{ flex: 1, display: place === "cloud" ? "flex" : "none" }}>
            <AccountScreen
              cloud
              onBack={() => setPlace("computer")}
              onAccountSettings={() => {
                setPlace("computer");
                setCloudOpened(false);
                selectTab("settings");
                setSettingsSection("account");
              }}
            />
          </View>
        ) : null}
        <View style={{ flex: 1, display: place === "computer" ? "flex" : "none" }}>
          {app.ccRoomCreating && roomRoute && (
            <Text accessibilityLiveRegion="polite" style={styles.notice}>
              {t("startingCli", { name: cliKindNames[app.ccRoomCreating.kind] })}
            </Text>
          )}
          {app.notice ? <WorkbenchNotice text={app.notice} /> : null}
          {app.workSessionRead?.status === "upgrade" ? (
            <WorkbenchNotice text="会话读协议不匹配，请升级手机和电脑到配套版本。" />
          ) : app.workSessionRead?.status === "denied" ? (
            <WorkbenchNotice text="工作会话授权已结束，请核对电脑与设备身份。" />
          ) : null}
          <ConnectWaitNotice state={whenOnline.state} />
          <View style={{ flex: 1, display: tab === "mimi" ? "flex" : "none" }}>
            <MimiWorkspace
              onPicker={openPicker}
              appearance={mimiAppearance}
              setAppearance={setMimiAppearance}
              showNotices={showMimiActivity}
              setShowNotices={setShowMimiActivity}
              onSettings={() => setMimiSettings(true)}
              api={api}
              pushes={mimiPushes.subscribe}
              visible={mimiVisible}
              app={app}
            />
          </View>
          {tab === "chat" && view === "chat" && (
            <View style={[ui.row, { paddingLeft: 16, gap: 8 }]}>
              <Text style={[ui.muted, { flex: 1 }]} numberOfLines={1}>
                {currentProject
                  ? "项目 · " + (currentProject.name || currentProject.path)
                  : draftTarget?.projectId ? "原项目" : "无项目"}
              </Text>
              {view === "chat" &&
                app.status === "online" &&
                sessionId &&
                sessionId === app.activeSessionId &&
                !app.activeRoomId &&
                app.subagents &&
                !app.subagents.view && (
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() => app.subagents?.open(sessionId)}
                  >
                    <Text style={ui.muted}>子代理</Text>
                  </Pressable>
                )}
              {view === "chat" &&
                sessionId &&
                sessionId === app.activeSessionId &&
                app.subagents?.view?.kind !== "session" && (
                  <Pressable
                    accessibilityRole="button"
                    style={[ui.row, { paddingHorizontal: 16, paddingVertical: 8, gap: 6 }]}
                    disabled={
                      app.status !== "online" ||
                      app.loading.sessionHistory ||
                      app.historyLoadingEarlier
                    }
                    onPress={() => {
                      chatList.current?.scrollToOffset({ offset: 0, animated: false });
                      app.reloadHistory?.();
                    }}
                  >
                    <Feather name="refresh-cw" size={13} color={colors.muted} />
                    <Text style={ui.muted}>加载最新内容</Text>
                  </Pressable>
                )}
            </View>
          )}
          {tab === "mimi" ? null : tab === "chat" && view === "home" ? (
            <HostHome
              app={app}
              lastSession={lastSession}
              onCreate={chooseSessionKind}
              onOpenSession={openSession}
              onOpenProject={openProject}
              onProjects={() => setPage({ kind: "projects" })}
            />
          ) : tab === "settings" ? (
            <SettingsPanel
              onAccountChange={onAccountChange}
              onMimiSettings={() => setMimiSettings(true)}
              key={targetScope.kind === "global" ? "global" : "project-" + (targetScope.cwd ?? "")}
              target={targetScope}
              onTarget={setSettingsTarget}
              projectCwd={currentCwd}
              section={settingsSection}
              onSection={(next) => {
                if (next === "account") setCloudOpened(false);
                setSettingsSection(next);
              }}
              beforeAccountLogout={
                relay
                  ? async () => {
                      return !app.mobilePush?.enabled || (await app.mobilePush.update(null));
                    }
                  : undefined
              }
              onAccountLogout={async () => {
                setCloudOpened(false);
                if (relay && (await app.logout()) !== false) onDisconnect();
              }}
              app={app}
              api={api}
              deviceName={deviceName}
              origin={origin}
              relay={relay}
              onLogout={() => void logout()}
            />
          ) : view === "projects" ? (
            <ProjectList
              onUnassigned={openUnassigned}
              projects={app.projects}
              online={app.status === "online"}
              onOpen={openProject}
            />
          ) : view === "sessions" || view === "project" ? (
            <SessionList
              app={app}
              project={project}
              scoped={view === "project"}
              onOpen={(id) => openSession(id, project ?? (view === "project" ? null : undefined))}
            />
          ) : app.subagents?.view?.kind === "session" ? (
            <SubagentScreen
              agents={app.subagents}
              view={app.subagents.view}
              parentItems={app.chat.items}
              activeSessionId={app.activeSessionId}
              online={app.status === "online"}
            />
          ) : sessionId && sessionId === app.activeSessionId && draft && draftKey ? (
            <ChatImageScope api={api} cwd={panelCwd} id={sessionId}>
              <ChatView
                list={chatList}
                recent={recentTranscripts}
                key={selection?.viewKey ?? selection?.id ?? sessionId}
                app={app}
                sessionId={sessionId}
                draftKey={draftKey}
                composer={draft}
                refreshDraft={refreshDraft}
                bottomInset={0}
                onNewNativeSession={(model) => {
                  pendingModel.current = {
                    choice: model ? NATIVE_PREFIX + model.id : "",
                    label: model?.label ?? "",
                    text: draft.text,
                  };
                  openSession(undefined, currentProject ?? null);
                }}
                onSettings={() => setSheet("chat-settings")}
                onGoal={() => setSheet({ page: "goal", sessionId })}
                onPlugins={() => {
                  setSettingsTarget(
                    panelCwd ? { kind: "project", cwd: panelCwd } : { kind: "global" },
                  );
                  selectTab("settings");
                  setSettingsSection("plugins");
                }}
              />
            </ChatImageScope>
          ) : draft && selection?.pendingDraft ? (
            <KeyboardAvoidingBox style={{ flex: 1, justifyContent: "flex-end" }}>
              {creationFailed && (
                <Row title="重新创建会话" disabled={app.status !== "online"}
                  onPress={() => openSession(undefined, selection.project)} />
              )}
              <PhoneComposer
                draft={draft}
                online={app.status === "online" && !creationFailed}
                onChange={refreshDraft}
                bottomInset={0}
                onSend={() => draft.send(app.sendChat, undefined, refreshDraft, app.permissionMode)}
                onStop={app.stopRun}
                canStop={false}
                placeholder={t("messageCodeshell")}
              />
            </KeyboardAvoidingBox>
          ) : selection?.id && read ? (
            <WorkSessionTranscript read={read} selection={sessionRead} />
          ) : (
            <ActivityIndicator accessibilityLabel="正在打开会话" color={colors.muted} />
          )}
          {tab === "chat" && view !== "home" && !sheet && <EdgeBack onBack={back} />}
        </View>
      </View>
      {(roomRoute || tab === "mimi") && roomId && roomDraft && (
        <Modal visible onRequestClose={closeRoom} animationType="slide">
          <View style={[ui.screen, { paddingTop: insets.top }]}>
            <View style={styles.roomHeader}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("backToSessions")}
                style={styles.headerIcon}
                onPress={closeRoom}
              >
                <Feather name="chevron-left" color={colors.text} size={22} />
              </Pressable>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={ui.title} numberOfLines={1}>
                  {app.activeRoom?.name || t("sessionsBack")}
                </Text>
                <Text style={ui.muted} numberOfLines={1}>
                  {[app.activeRoom && cliKindNames[app.activeRoom.kind], deviceName]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
            </View>
            {app.notice && <WorkbenchNotice text={app.notice} />}
            <ChatImageScope api={api} cwd={app.activeRoom?.cwd} id={roomId}>
              <PhoneConversation
                key={roomId}
                app={app}
                sessionId={roomId}
                roomId={roomId}
                composer={roomDraft}
                refreshDraft={refreshDraft}
                bottomInset={insets.bottom}
                rememberScope
              />
            </ChatImageScope>
            <EdgeBack onBack={closeRoom} />
          </View>
        </Modal>
      )}
      {/* The tab bar would sit between the composer and the keyboard; drop it while typing. */}
      {!keyboardVisible && (
        <View
          aria-hidden={!!sheet || undefined}
          style={[styles.tabs, { paddingBottom: Math.max(6, insets.bottom) }]}
        >
          {(
            [
              { kind: "chat", label: "会话", icon: "message-square" },
              { kind: "mimi", label: "Mimi", icon: "aperture" },
              { kind: "settings", label: "设置", icon: "settings" },
            ] as const
          ).map((item) => (
            <Pressable
              key={item.kind}
              style={styles.tab}
              accessibilityRole="tab"
              accessibilityState={{ selected: place === "computer" && tab === item.kind }}
              accessibilityLabel={item.label}
              onPress={() => {
                // Tapping the tab already shown returns it to its first page.
                if (place === "computer" && tab === item.kind && item.kind === "chat")
                  returnToChatRoot();
                if (tab === "mimi" && item.kind === "mimi") setShowMimiActivity(false);
                setPlace("computer");
                selectTab(item.kind);
                if (item.kind === "settings") setSettingsSection(null);
              }}
            >
              <View
                style={[
                  styles.tabMark,
                  place === "computer" &&
                    tab === item.kind && { backgroundColor: colors.userBubble },
                ]}
              >
                {item.kind === "mimi" ? (
                  <MimiAvatar appearance={mimiAppearance} size={24} />
                ) : (
                  <Feather
                    name={item.icon}
                    size={21}
                    color={
                      place === "computer" && tab === item.kind ? colors.chatAccent : colors.muted
                    }
                  />
                )}
              </View>
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "600",
                  color: place === "computer" && tab === item.kind ? colors.accent : colors.muted,
                }}
              >
                {item.label}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {sheet && (
        <WorkbenchSheet
          title={
            creatingCli
              ? t("newProviderSession", { name: cliKindNames[creatingCli] })
              : sheet === "choose-kind"
                ? "新建会话"
                : sheet === "create"
                  ? t("newProviderSession", { name: "CodeShell" })
                  : sheet === "goal"
                    ? t("currentGoal")
                    : sheet === "chat-settings"
                      ? "对话设置"
                      : picker
                        ? "会话与项目"
                        : sheet === "dot"
                          ? "Dot"
                          : sheet === "panels"
                            ? "面板"
                            : "终端"
          }
          subtitle={[
            deviceName,
            dotSheet
              ? selectedTitle || "未命名会话"
              : sheet === "choose-kind"
                ? selectedCreateProject?.name
                : creatingCli || sheet === "create"
                  ? undefined
                  : currentProject?.name,
          ]
            .filter(Boolean)
            .join(" · ")}
          side={picker ? "left" : sheet === "dot" || sheet === "chat-settings" ? "right" : "full"}
          onClose={closeSheet}
          onBack={sheet === "panels" || sheet === "terminal" ? () => openDotPage("dot") : undefined}
        >
          {sheet === "choose-kind" ? (
            <View style={{ padding: 16 }}>
              <NewSessionActions
                disabled={app.status === "unpaired"}
                onCreate={(kind) =>
                  startCreation(kind, createProjectPath === null ? null : selectedCreateProject)
                }
              />
              <ConnectWaitNotice state={whenOnline.state} />
            </View>
          ) : creatingCli ? (
            <ScrollView
              contentContainerStyle={{ padding: 16, gap: 12 }}
              keyboardShouldPersistTaps="handled"
            >
              <Text style={ui.title}>{t("project")}</Text>
              {app.projects.map((item) => (
                <Pressable
                  key={item.id ?? item.path}
                  accessibilityRole="radio"
                  accessibilityLabel={item.name || item.path}
                  aria-checked={selectedCreateProject?.path === item.path}
                  accessibilityState={{ checked: selectedCreateProject?.path === item.path }}
                  style={[
                    styles.sessionRow,
                    selectedCreateProject?.path === item.path && {
                      backgroundColor: colors.panelAlt,
                    },
                  ]}
                  onPress={() => setCreateProjectPath(item.path)}
                >
                  <View style={ui.row}>
                    <Text style={[ui.text, { flex: 1 }]}>{item.name || item.path}</Text>
                    {selectedCreateProject?.path === item.path && (
                      <Feather name="check" size={18} color={colors.text} />
                    )}
                  </View>
                  {item.name && <Text style={ui.muted}>{item.path}</Text>}
                </Pressable>
              ))}
              {!app.projects.length && <Text style={ui.muted}>{t("noProjects")}</Text>}
              {app.notice && <WorkbenchNotice text={app.notice} />}
              <CliCreateForm
                kind={creatingCli}
                mode={createMode}
                setMode={setCreateMode}
                createProblem={createProblem}
                opening={!!app.ccRoomCreating}
                creating={!!app.ccRoomCreating}
                onSubmit={() => {
                  // A pending CLI open does not block: room.create supersedes it.
                  if (
                    createProblem ||
                    !selectedCreateProject ||
                    app.ccRoomCreating ||
                    !app.createCcRoom
                  )
                    return;
                  setRoomRoute({ drawer: createFromDrawer.current, retry: creatingCli });
                  app.createCcRoom(
                    selectedCreateProject.path,
                    creatingCli,
                    createMode === "desktop" ? undefined : createMode,
                  );
                  setSheet(null);
                }}
              />
            </ScrollView>
          ) : sheet === "create" ? (
            <ProjectList
              projects={app.projects}
              online={app.status === "online"}
              onUnassigned={() => openSession(undefined, null)}
              onOpen={(item) => openSession(undefined, item)}
            />
          ) : sheet === "goal" && panelSessionId ? (
            <ScrollView contentContainerStyle={{ padding: 16 }}>
              <SessionGoal sessionId={panelSessionId} app={app} />
            </ScrollView>
          ) : sheet === "chat-settings" ? (
            <ChatSettings
              app={app}
              api={api}
              cwd={currentProject?.path}
              sessionId={sessionId}
              model={selectedModel}
              draftLocked={!!draft?.sending || !!draft?.deliveryUncertain}
              onModel={(choice, label) => {
                if (!sessionId) return;
                // The Desktop switches this same Session between native and CLI models.
                if (draft) draft.model = modelChoice(choice, label);
                refreshDraft();
              }}
            />
          ) : picker ? (
            <>
              {app.notice && <WorkbenchNotice text={app.notice} />}
              <ConnectWaitNotice state={whenOnline.state} />
              <SessionDrawer
                app={app}
                api={api}
                options={drawer}
                onChange={setDrawer}
                current={panelSessionId}
                onCreate={chooseSessionKind}
                onOpen={(id) => {
                  app.subagents?.close();
                  setPage({ kind: "sessions" });
                  openSession(id);
                }}
                onExternal={(row) => {
                  if (app.status !== "online" || app.ccModeRequest) return;
                  setRoomRoute({ drawer: true });
                  setSheet(null);
                  // No mode: the Host keeps the room's, else the CLI's own last one.
                  app.openCcSession(
                    row.sessionId,
                    row.cwd,
                    undefined,
                    row.source === "codex" ? "codex" : "claude-code",
                  );
                }}
              />
            </>
          ) : sheet === "terminal" ? (
            <NativeTerminal
              key={panelSessionId}
              channel={app.terminal}
              online={app.status === "online"}
              project={currentProject}
            />
          ) : sheet === "panels" ? (
            <PanelsTool
              online={app.status === "online"}
              api={api}
              origin={origin}
              key={JSON.stringify([origin, panelCwd, panelSessionId])}
              cwd={panelCwd}
              sessionId={panelSessionId}
              onSubmit={async (request) => {
                if (
                  !panelSessionId ||
                  request.sessionId !== panelSessionId ||
                  app.status !== "online" ||
                  app.loading.sessionHistory ||
                  app.outputHistoryFailed ||
                  !draft ||
                  draft.sending ||
                  !draft.empty ||
                  app.chat.run === "running" ||
                  app.chat.run === "waiting" ||
                  app.approvals.some(
                    (a) => !a.asynchronous && (!a.sessionId || a.sessionId === panelSessionId),
                  )
                )
                  throw new Error("请先处理当前会话中的任务、审批或草稿，再发送面板任务。");
                const accepted = await app.sendChat({
                  text: request.prompt,
                  attachments: [],
                  expectedSessionId: panelSessionId,
                  expectedDraftKey: draftKey,
                  modelTraceSource: request.modelTraceSource,
                  ...modelRoute(selectedModel),
                  permissionMode: app.permissionMode,
                });
                if (!accepted) throw new Error("未确认送达，请先在当前会话查看发送结果。");
              }}
            />
          ) : (
            <ScrollView contentContainerStyle={{ padding: 16, gap: 10 }}>
              <PhonePanelBrowser origin={origin} workspace={panelCwd} />
              <Row
                icon="layers"
                title="面板"
                detail="在当前会话中打开面板"
                onPress={() => openDotPage("panels")}
              />
              <Row
                icon="terminal"
                title="终端"
                detail={
                  terminals
                    ? terminals.enabled
                      ? (currentProject
                          ? terminals.terminals.filter((t) =>
                              projectForCwd(t.cwd, [currentProject]),
                            ).length
                          : terminals.terminals.length) + " 个运行中的终端"
                      : "电脑尚未开启远程终端"
                    : "查看桌面终端共享状态"
                }
                onPress={() => openDotPage("terminal")}
              />
            </ScrollView>
          )}
        </WorkbenchSheet>
      )}
      {mimiSettings && <MimiSettings api={api} app={app} onClose={() => setMimiSettings(false)} />}
      {place === "computer" &&
        !sheet &&
        !mimiSettings &&
        (tab !== "chat" ||
          !!selection ||
          page.kind !== "home" ||
          tabHistory.current.length > 0) && <EdgeBack onBack={back} />}
    </View>
  );
}

function WorkbenchNotice({ text }: { text: string }) {
  return writerConflict.test(text) ? (
    <TranscriptError text={text} />
  ) : (
    <Text accessibilityRole="alert" style={styles.notice}>
      {text}
    </Text>
  );
}
function Header({
  app,
  deviceName,
  title,
  place,
  onSwitch,
  onPicker,
  onDot,
}: {
  app: RemoteApp;
  deviceName: string;
  title: string;
  place: Place;
  onSwitch: () => void;
  onPicker: () => void;
  onDot?: () => void;
}) {
  const online = app.status === "online";
  return (
    <View style={styles.header}>
      <View style={styles.headerBar}>
        {place === "computer" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="会话与项目"
            onPress={onPicker}
            style={styles.headerIcon}
          >
            <Feather name="sidebar" size={21} color={colors.text} />
          </Pressable>
        ) : (
          <View style={styles.headerIcon} />
        )}
        {place === "computer" ? (
          <Pressable
            disabled={app.status !== "offline"}
            onPress={app.reconnectNow}
            accessibilityLabel={title + "，" + deviceName + "，" + STATUS_LABEL[app.status]}
            style={styles.headerCaption}
          >
            <Text style={styles.headerTitle} numberOfLines={1}>
              {title}
            </Text>
            <Text style={ui.muted} numberOfLines={1}>
              {online ? deviceName : STATUS_LABEL[app.status]}
            </Text>
          </Pressable>
        ) : (
          <View style={styles.headerCaption}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              云端工作区
            </Text>
            <Text style={ui.muted} numberOfLines={1}>
              账号
            </Text>
          </View>
        )}
        {onDot ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开 Dot"
            style={styles.headerIcon}
            onPress={onDot}
          >
            <Feather name="grid" size={21} color={colors.text} />
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="切换工作区"
          onPress={onSwitch}
          style={styles.headerIcon}
        >
          <Feather name="repeat" size={20} color={colors.text} />
        </Pressable>
      </View>
    </View>
  );
}

function SessionList({
  app,
  project,
  scoped,
  onOpen,
}: {
  app: RemoteApp;
  project?: MobileProjectMeta;
  scoped: boolean;
  onOpen: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const sessions = (
    scoped
      ? app.sessions.filter((s) => projectForCwd(s.cwd, app.projects) === project)
      : app.sessions
  ).filter(
    (s) =>
      !needle ||
      (s.title || "").toLowerCase().includes(needle) ||
      (projectForCwd(s.cwd, app.projects)?.name || "无项目").toLowerCase().includes(needle) ||
      s.cwd?.toLowerCase().includes(needle),
  );
  const renderItem = useCallback(
    ({ item }: { item: MobileSessionMeta }) => {
      const unread = app.unreadSessionIds.has(item.id);
      return (
        <Pressable
          style={({ pressed }) => [
            styles.sessionRow,
            pressed && { backgroundColor: colors.panelAlt },
          ]}
          disabled={app.status !== "online"}
          onPress={() => onOpen(item.id)}
        >
          <View style={ui.row}>
            {unread ? <View style={[styles.dot, { backgroundColor: colors.accent }]} /> : null}
            <Text style={[ui.text, { flex: 1, fontWeight: "500" }]} numberOfLines={2}>
              {item.title || "未命名会话"}
            </Text>
            {item.awaitingApproval ? <Text style={styles.badge}>待审批</Text> : null}
          </View>
          <View style={[ui.row, { marginTop: 2 }]}>
            <Text style={[ui.muted, { flex: 1 }]} numberOfLines={1}>
              {projectForCwd(item.cwd, app.projects)?.name || "无项目"}
              {item.model ? ` · ${item.model}` : ""}
            </Text>
            <Text style={ui.muted}>
              {formatSessionActivity(item.lastActivityAt, item.createdAt)}
            </Text>
          </View>
        </Pressable>
      );
    },
    [app.projects, app.unreadSessionIds, app.status, onOpen],
  );

  return (
    <View style={{ flex: 1 }}>
      {!scoped && <Text style={[styles.sectionTitle, { margin: 16, marginBottom: 0 }]}>历史</Text>}
      <View style={styles.listTools}>
        <View style={styles.search}>
          <Feather name="search" size={15} color={colors.muted} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索会话或项目"
            placeholderTextColor={colors.muted}
            style={styles.searchInput}
            autoCorrect={false}
            autoCapitalize="none"
            clearButtonMode="while-editing"
            accessibilityLabel="搜索会话"
          />
        </View>
      </View>
      <FlatList
        data={sessions}
        keyExtractor={(s) => s.id}
        renderItem={renderItem}
        refreshControl={
          <RefreshControl
            refreshing={app.loading.sessions}
            onRefresh={() => app.refreshSessions()}
            tintColor={colors.muted}
          />
        }
        onEndReached={() => app.sessionsHasMore && app.loadMoreSessions?.()}
        ListFooterComponent={
          app.sessionsHasMore ? (
            <Pressable
              accessibilityRole="button"
              disabled={app.loading.sessions}
              onPress={() => app.loadMoreSessions?.()}
              style={ui.ghostButton}
            >
              <Text style={ui.ghostText}>加载更多会话</Text>
            </Pressable>
          ) : undefined
        }
        ListEmptyComponent={
          <Text style={[ui.muted, styles.centerText]}>
            {app.status === "online"
              ? app.loading.sessions
                ? "正在读取会话…"
                : needle
                  ? "没有匹配的会话"
                  : "还没有会话"
              : "连接后显示电脑上的会话"}
          </Text>
        }
      />
    </View>
  );
}

function ChatView({
  list,
  recent,
  app,
  sessionId,
  draftKey,
  composer,
  refreshDraft,
  bottomInset,
  onNewNativeSession,
  onSettings,
  onPlugins,
  onGoal,
}: {
  app: RemoteApp;
  sessionId: string;
  draftKey: string;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  bottomInset: number;
  onNewNativeSession: (model?: PhoneModelChoice) => void;
  onSettings: () => void;
  onPlugins: () => void;
  onGoal: () => void;
  list: React.RefObject<FlatList<TranscriptRow> | null>;
  recent: RecentTranscripts<TranscriptRow>;
}) {
  // Offset zero is the live tail, even before variable-height Markdown rows are measured.
  const read = app.workSessionRead;
  const selectedRead = read?.selection?.sessionId === sessionId ? read.selection : undefined;
  const v2View = read && selectedRead?.phase !== "legacy";
  const running = v2View
    ? selectedRead?.output?.turns.at(-1)?.status.kind === "active"
    : app.chat.run === "running" || app.chat.run === "waiting";
  const fresh = useMemo(
    () => transcriptRows(app.chat.items, running).reverse(),
    [app.chat.items, running],
  );
  const loadingHistory = app.loading.sessionHistory;
  const settled = !v2View && !loadingHistory && !app.outputHistoryFailed;
  useEffect(() => {
    if (settled && app.activeSessionId === sessionId) recent.remember(sessionId, fresh);
  }, [recent, settled, app.activeSessionId, sessionId, fresh]);
  // A reopened Session shows what it last showed (without detail loading)
  // instead of a blank list until its fresh, verified view arrives.
  const preview = transcriptPreview(loadingHistory, fresh, recent.recall(sessionId));
  const rows = preview.rows;
  const scroll = useInvertedChatScroll();
  const { t } = usePhoneLanguage();
  const { sending } = composer;
  const replacement = app.emptySessionReplacement;
  const replacing = replacement?.fromSessionId === sessionId && replacement.status !== "complete";
  const online = !replacing && app.status === "online" && (v2View
    ? selectedRead?.phase === "v2" && (!!selectedRead.fresh || (!!selectedRead.output && !selectedRead.coverage))
    : !app.loading.sessionHistory && !app.outputHistoryFailed);
  const approvals = app.approvals.filter(
    (a) => !a.roomId && (!a.sessionId || a.sessionId === sessionId),
  );

  useEffect(() => {
    if (composer.reconcile(app, sessionId)) refreshDraft();
  }, [composer, app.chat, app.turnQueue, app.activeSessionId, sessionId, refreshDraft, sending]);

  const renderItem = useCallback(
    ({ item }: { item: TranscriptRow }) => (
      <ChatItemView
        item={item}
        previews={
          item.kind === "user" && item.clientMessageId
            ? composer.sentPreviews.get(item.clientMessageId)
            : undefined
        }
        load={preview.stale ? undefined : app.loadHistoryDetail}
      />
    ),
    [app.loadHistoryDetail, preview.stale, composer],
  );

  const send = () => {
    list.current?.scrollToOffset({ offset: 0, animated: false });
    return composer.send(app.sendChat, sessionId, refreshDraft, app.permissionMode, "session", draftKey);
  };

  return (
    <KeyboardAvoidingBox style={{ flex: 1 }}>
      {app.chat.goal ? (
        <Text style={styles.goal} numberOfLines={2}>
          🎯 {app.chat.goal}
        </Text>
      ) : null}
      {v2View ? (
        <WorkSessionTranscript key={sessionId} read={read} selection={selectedRead} />
      ) : <>
      {app.loading.sessionHistory ? (
        <View style={[ui.row, styles.loading]}>
          <ActivityIndicator color={colors.muted} />
          <Text style={[ui.muted, { marginLeft: 8 }]}>正在载入会话…</Text>
        </View>
      ) : null}
      {app.activeSessionId === sessionId &&
      !app.activeRoomId &&
      app.getSessionOutputRecoveryPlan &&
      app.applySessionOutputRecovery ? (
        <HistoryRecovery
          key={app.outputRecoveryIdentity ?? sessionId}
          sessionId={sessionId}
          identity={app.outputRecoveryIdentity ?? sessionId}
          failed={!!app.outputHistoryFailed}
          historicalGap={app.outputHistoricalGap}
          disabled={app.status !== "online" || sending || app.loading.sessionHistory}
          reloading={app.loading.sessionHistory}
          plan={app.getSessionOutputRecoveryPlan}
          apply={app.applySessionOutputRecovery}
          reload={app.reloadHistory}
          onApplied={() => {
            composer.retireDeliveryIdentity();
            refreshDraft();
          }}
        />
      ) : app.outputHistoryFailed && !app.loading.sessionHistory ? (
        <Text style={[ui.muted, styles.loading]} accessibilityRole="alert">
          未能同步最新消息，点「加载最新内容」可重试。
        </Text>
      ) : null}
      <FlatList
        {...transcriptPaint(sessionId, loadingHistory && !preview.stale)}
        ref={list}
        inverted
        maintainVisibleContentPosition={scroll.maintainVisibleContentPosition}
        style={{ flex: 1 }}
        data={rows}
        keyExtractor={transcriptKey}
        renderItem={renderItem}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: "flex-end",
          paddingTop: 8,
          paddingBottom: 12,
        }}
        {...historyPaging(app, loadingHistory)}
        onScroll={scroll.onScroll}
        scrollEventThrottle={64}
        ListEmptyComponent={
          app.loading.sessionHistory || app.outputHistoryFailed ? undefined : (
            <Text style={[ui.muted, styles.centerText]}>发一条消息开始</Text>
          )
        }
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
      />
      {scroll.scrolledUp && (
        <LatestMessageButton
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
        />
      )}
      </>}
      {app.goalConsent?.sessionId === sessionId && app.replyGoalConsent && (
        <GoalConsentCard
          consent={app.goalConsent}
          disabled={!online}
          reply={app.replyGoalConsent}
        />
      )}
      {approvals.map((approval) => (
        <ApprovalCard
          key={approval.requestId}
          approval={approval}
          online={online}
          keepWaiting={app.keepWaitingApproval}
          rememberScope
          respond={app.respondApproval}
        />
      ))}
      {app.turnQueue?.target.kind === "session" &&
        app.turnQueue.target.sessionId === sessionId &&
        app.turnQueue.entries
          .filter(
            (entry) =>
              entry.ownDevice && (entry.status === "draft" || entry.status === "uncertain"),
          )
          .map((entry) => (
            <View key={entry.id} style={{ paddingHorizontal: 12, paddingVertical: 6 }}>
              <Text style={ui.muted} numberOfLines={2}>
                {entry.status === "draft" ? "待重发的草稿" : "等待核对送达记录"} ·{" "}
                {entry.text || "图片"}
              </Text>
              {entry.status === "draft" && (
                <Pressable
                  accessibilityRole="button"
                  style={ui.ghostButton}
                  disabled={!online}
                  onPress={() => app.retryQueuedTurn?.(entry.id)}
                >
                  <Text style={ui.ghostText}>重新发送</Text>
                </Pressable>
              )}
            </View>
          ))}
      <SessionChatControls
        app={app}
        sessionId={sessionId}
        composer={composer}
        onChange={refreshDraft}
        onNewNativeSession={onNewNativeSession}
        onDetails={onSettings}
      />
      {replacing && replacement.status === "failed" && (
        <Row title="重新创建会话" disabled={app.status !== "online"}
          onPress={() => app.retryEmptySessionReplacement?.()} />
      )}
      <PhoneComposer
        draft={composer}
        onGoal={onGoal}
        onPlugins={onPlugins}
        online={online || (!replacing && composer.deliveryUncertain && app.status === "online")}
        onChange={refreshDraft}
        bottomInset={bottomInset}
        onSend={send}
        onStop={app.stopRun}
        canStop={running && app.status === "online"}
        placeholder={t(app.status === "online" ? "messageCodeshell" : "sendAfterReconnect")}
      />
    </KeyboardAvoidingBox>
  );
}

const styles = StyleSheet.create({
  sectionTitle: { fontSize: 28, color: colors.text, fontWeight: "700" },
  tabs: {
    flexDirection: "row",
    paddingTop: 6,
    backgroundColor: colors.panel,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  tabMark: {
    minWidth: 52,
    height: 32,
    borderRadius: 12,
    justifyContent: "center",
    alignItems: "center",
  },
  tab: { flex: 1, alignItems: "center", justifyContent: "center", gap: 2, minHeight: 44 },
  center: { alignItems: "center", justifyContent: "center", paddingHorizontal: 28 },
  centerText: { textAlign: "center", marginVertical: 20, lineHeight: 20 },
  roomHeader: { ...ui.row, gap: 8, paddingHorizontal: 10, paddingBottom: 6 },
  header: {
    backgroundColor: colors.panel,
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  headerBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  headerCaption: {
    gap: 2,
    alignItems: "center",
    justifyContent: "center",
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 4,
  },
  headerTitle: { color: colors.text, fontSize: 16, fontWeight: "600", flexShrink: 1 },
  headerIcon: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  dotButton: {
    flexDirection: "row",
    gap: 6,
    minHeight: 40,
    alignItems: "center",
    paddingHorizontal: 10,
    borderRadius: 12,
    marginLeft: 8,
    backgroundColor: colors.panelAlt,
  },
  headerAction: { color: colors.accent, fontSize: 15 },
  dot: { width: 7, height: 7, borderRadius: 4, marginRight: 6 },
  notice: {
    color: colors.err,
    backgroundColor: "rgba(255,107,107,0.12)",
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  sessionRow: {
    marginHorizontal: 12,
    marginBottom: 8,
    backgroundColor: colors.panel,
    gap: 4,
    paddingHorizontal: 14,
    paddingVertical: 14,
    borderRadius: 12,
  },
  badge: {
    color: colors.warn,
    fontSize: 11,
    fontWeight: "600",
    marginRight: 8,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    overflow: "hidden",
    backgroundColor: "rgba(245,165,36,0.14)",
  },
  goal: {
    color: colors.text,
    backgroundColor: colors.panel,
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  loading: { paddingHorizontal: 14, paddingVertical: 8 },
  listTools: { flexDirection: "row", alignItems: "center", gap: 8, margin: 12 },
  search: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    height: 46,
    borderRadius: 14,
    backgroundColor: colors.panelAlt,
  },
  searchInput: { flex: 1, color: colors.text, fontSize: 15, paddingVertical: 0 },
});
