import { useQuickChat } from "./QuickChatSheet";
import { SessionSearch } from "./SessionSearch";
import { SessionListRow } from "./SessionListRow";
import { WorkSessionTranscript } from "./WorkSessionTranscript";
import { HistoryRecovery } from "./HistoryRecovery";
import { historyPaging, LatestMessageButton } from "./HistoryPaging";
import { MobilePushSettings, useNotificationOpen } from "./MobilePushSettings";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CurrentComputer } from "./direct-computer-list";
import { updateRecentComputer } from "./recent-computers";
import { type HostTarget } from "./host-target";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  RefreshControl,
  StyleSheet,
  Text,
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
import { SessionDrawer } from "./SessionDrawer";
import { DEFAULT_DRAWER_SOURCE, drawerSource, type DrawerSource } from "./paired-display";
import { EdgeBack } from "./EdgeBack";
import { MimiSettings } from "./MimiSettings";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { MimiAvatar } from "./MimiAvatar";
import { MimiWorkspace } from "./MimiWorkspace";
import { useWorkbenchActivity } from "./WorkbenchActivity";
import { workbenchApi, type WorkbenchApi } from "./workbench-api";
import { useHostConfiguration } from "./host-configuration";
import { DisplayStore, displayOwner } from "./display-state";
import { DirectoryStatus, ReadStatus } from "./ReadStatus";
import { useDisplayPreference } from "./use-display-preference";
import { forgetPairedDisplay, usePairedDisplay } from "./use-paired-display";
import { PanelsTool } from "./PanelsTool";
import { NativeTerminal, terminalInProject } from "./NativeTerminal";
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
import { SessionTurnQueue } from "./RoomTurnQueue";
import { RecentTranscripts, transcriptPreview } from "./session-preview";
import { transcriptPaint, useInvertedChatScroll } from "./inverted-chat-scroll";
import { KeyboardAvoidingBox, useKeyboardVisible } from "./KeyboardAvoidingBox";
import { colors, ui } from "./theme";
import { useMimiChatPushes } from "./useMimiChat";

const STATUS_LABEL = {
  connecting: "connecting",
  authenticating: "authenticating",
  unpaired: "unpaired",
  online: "connected",
  offline: "reconnecting",
} as const;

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
  const [mode, chooseMode] = useDisplayPreference("grouping");
  // useRemoteApp needs the drawer source before this render can name its identity, so
  // the source comes from the identity confirmed by the previous commit (set below).
  // Any change of identity passes through a render where it is not authorized, which
  // resets this to undefined first: a new computer never sees another one's choices.
  const [pairedOwner, setPairedOwner] = useState<string>();
  const paired = usePairedDisplay(pairedOwner);
  // Without a verified identity the drawer keeps its choice for this connection only,
  // in memory, exactly as before: nothing is written and a new identity starts over.
  const [transient, setTransient] = useState<DrawerSource & { owner?: string }>(
    DEFAULT_DRAWER_SOURCE,
  );
  const [roomRoute, setRoomRoute] = useState<{ drawer: boolean; retry?: CcCliKind } | null>(null);
  const [createProjectPath, setCreateProjectPath] = useState<string | null>();
  const [choosingLocation, setChoosingLocation] = useState(false);
  const createFromDrawer = useRef(false);
  const creatingCli =
    requestedSheet === "codex" || requestedSheet === "claude-code" ? requestedSheet : null;
  const drawerCli =
    requestedSheet === "sessions" && (pairedOwner ? paired.source.external : transient.external);
  const mimiPushes = useMimiChatPushes();
  const app = useRemoteApp({
    sessionCatalog: "all",
    externalGoalConsent: true,
    workSessionV2: true,
    roomBrowser: true,
    externalCliSessions: tab === "mimi" || drawerCli || !!roomRoute || !!creatingCli,
    discoverExternalCliSessions: false,
    // The existing room catalog carries pending IDs even with CLI history hidden.
    // A reconnect may be the phone's first evidence of an approval.
    externalRoomApprovals: true,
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
  const [showMimiActivity, setShowMimiActivity] = useState(false);
  const [mimiSettings, setMimiSettings] = useState(false);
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
  const environmentId = target.relay?.environmentId ?? app.hostIdentity?.environmentId;
  const authority = app.workSessionRead?.draftAuthority;
  const owner = displayOwner(
    origin,
    target.accountRelay ? "account" : relay ? "relay" : "direct",
    environmentId,
    authority,
  );
  const authorized =
    app.status === "online" &&
    !app.accountAccessRequired &&
    app.workSessionRead?.status !== "denied" &&
    app.workSessionRead?.status !== "upgrade";
  // Replace the whole read scope on disconnect, even if the origin stays the same.
  const api = useMemo(
    () => workbenchApi(origin, new DisplayStore(authorized ? owner : undefined)),
    [origin, owner, authorized],
  );
  useEffect(() => () => api.display.clear(), [api]);
  const shownOwner = authorized ? owner : undefined;
  useLayoutEffect(() => setPairedOwner(shownOwner), [shownOwner]);
  // Choices and the avatar belong to the identity confirmed for this exact render.
  const display = pairedOwner && pairedOwner === shownOwner ? paired : undefined;
  // Reads that can change the avatar start only once this connection's identity (or its
  // absence) is bound; otherwise their answer would reach the settings row but not the
  // avatar or disk.
  const identityReady = pairedOwner === shownOwner;
  // null holds the avatar's place while this identity's character is still unknown; a
  // connection without a verified identity remembers nothing and shows the default.
  const avatar = display
    ? display.appearanceReady
      ? display.appearance
      : null
    : authorized && !owner
      ? undefined
      : null;
  useEffect(() => {
    if (!shownOwner) return;
    // Revoked or refused by this computer: forget what it was shown.
    return api.onAccessLost((status) => {
      if (status === 403 || status === 410) void forgetPairedDisplay(shownOwner);
    });
  }, [api, shownOwner]);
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
  const moveTo =
    selection?.id &&
    !app.activeRoomId &&
    replacement?.status === "complete" &&
    replacement.fromSessionId === selection.id &&
    replacement.toSessionId === app.activeSessionId
      ? replacement.toSessionId
      : undefined;
  const creationFailed =
    selection?.pendingDraft &&
    !selection.id &&
    (app.sessionCreationFailures ?? 0) !== selection.creationFailures;
  const sessionId = moveTo ?? selection?.id ?? (!creationFailed ? app.activeSessionId : undefined);
  const read = app.workSessionRead;
  const sessionRead = read?.selection?.sessionId === sessionId ? read?.selection : undefined;
  const draftTarget = read?.draftTarget?.sessionId === sessionId ? read?.draftTarget : undefined;
  const draftKey =
    draftTarget?.key ??
    (sessionRead?.phase === "legacy"
      ? JSON.stringify(["read-only", read?.draftAuthority, sessionId])
      : undefined);
  const sourceDraft =
    moveTo && selection?.draftKey ? drafts.current.get(selection.draftKey) : undefined;
  const pendingDraft =
    selection?.pendingAuthority === read?.draftAuthority ? selection?.pendingDraft : undefined;
  const draft = draftKey
    ? (drafts.current.get(draftKey) ??
      (sourceDraft?.canMoveToReplacement ? sourceDraft : pendingDraft))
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
      setSelection({
        ...selection,
        id: moveTo,
        draftKey,
        viewKey: selection.viewKey ?? selection.id,
      });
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
      setSelection({
        ...selection,
        id: confirmed,
        draftKey,
        pendingDraft: undefined,
        pendingKey: undefined,
      });
  }, [
    selection,
    app.activeSessionId,
    creationFailed,
    moveTo,
    draftKey,
    pendingDraft,
    refreshDraft,
  ]);

  const recentTranscripts = useMemo(() => new RecentTranscripts<TranscriptRow>(), [authority]);
  const previousAuthority = useRef(authority);
  useLayoutEffect(() => {
    const previous = previousAuthority.current;
    previousAuthority.current = authority;
    if (!previous || authority === previous) return;
    // A new pairing may reuse both session and project ids. A normal reconnect
    // preserves draftAuthority and must leave pending input and selection alone.
    pendingModel.current = undefined;
    setSelection(undefined);
    setPage({ kind: "home" });
    setSheet((current) => (current === "sessions" ? null : current));
    setTransient(DEFAULT_DRAWER_SOURCE);
    setLastSession(null);
    setSettingsTarget(null);
    setShowMimiActivity(false);
  }, [authority]);
  const selectedModel =
    draft?.model && draft.model.kind !== "turn"
      ? (draft.model.kind === "native" ? NATIVE_PREFIX : "") + draft.model.id
      : "";
  const selectedTitle =
    app.sessions.find(
      (s) => s.id === selection?.id && (!draftTarget?.cwd || s.cwd === draftTarget.cwd),
    )?.title ??
    (draftTarget && sessionRead?.phase !== "v2" ? t("originalSessionDraft") : app.chat.title);
  useEffect(() => {
    if (selection?.id && selection.id === app.activeSessionId && app.status === "online") {
      lastOpenRevision.current += 1;
      const remembered = { id: selection.id, title: selectedTitle || t("untitledSession") };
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
    app.subagents,
  ]);

  useEffect(() => {
    const listener = BackHandler.addEventListener("hardwareBackPress", back);
    return () => listener.remove();
  }, [back]);

  const openSession = (id?: string, target?: MobileProjectMeta | null) => {
    if (id && read?.status === "error") return;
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
      const pendingKey = !id
        ? JSON.stringify(["pending-work", read?.draftAuthority, target?.id ?? target?.path ?? null])
        : undefined;
      const pendingDraft = pendingKey
        ? (drafts.current.get(pendingKey) ?? new MobileMessageDraft())
        : undefined;
      if (pendingKey && pendingDraft) drafts.current.set(pendingKey, pendingDraft);
      if (pendingDraft && pendingModel.current) {
        const carried = pendingModel.current;
        pendingModel.current = undefined;
        pendingDraft.edit(carried.text);
        pendingDraft.model = modelChoice(carried.choice, carried.label);
      }
      setSelection({
        id,
        creationFailures: app.sessionCreationFailures ?? 0,
        pendingDraft,
        pendingKey,
        pendingAuthority: read?.draftAuthority,
        project: target,
      });
    }
  };
  const whenOnline = useWhenOnline(app.status);
  const openLater = useRef(openSession);
  openLater.current = openSession;

  const openUnassigned = () => {
    setSelection(undefined);
    setSheet(null);
    setSettingsTarget(null);
    setPlace("computer");
    setTab("chat");
    setPage({ kind: "project" });
  };
  const openProject = (item: MobileProjectMeta) => {
    if (app.status !== "online") return;
    setSettingsTarget({ kind: "project", cwd: item.path });
    setPlace("computer");
    setTab("chat");
    setPage({ kind: "project", key: item.id ?? item.path });
  };

  // The shared client loads both catalogs on auth, and polls V2 independently.
  // Mobile requests the all-project catalog. A navigation change is not a new query.
  const lastRead = useRef(0);
  const reading = useRef(false);
  const wasOnline = useRef(false);
  useLayoutEffect(() => {
    reading.current = app.loading.sessions;
    if (app.loading.sessions || !wasOnline.current) lastRead.current = Date.now();
    wasOnline.current = app.status === "online";
  }, [app.loading.sessions, app.status]);
  const refreshIfDue = useCallback(() => {
    if (
      reading.current ||
      Date.now() - lastRead.current < 15000 ||
      app.status !== "online" ||
      AppState.currentState === "background" ||
      AppState.currentState === "inactive"
    )
      return;
    lastRead.current = Date.now();
    app.refreshSessions([]);
  }, [app.refreshSessions, app.status]);
  useEffect(() => {
    if (
      place !== "computer" ||
      tab !== "chat" ||
      app.status !== "online" ||
      (sheet ? sheet !== "sessions" : view === "chat")
    )
      return;
    refreshIfDue();
    const listener = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshIfDue();
    });
    const timer = view === "home" && !sheet ? setInterval(refreshIfDue, 15000) : undefined;
    return () => {
      listener.remove();
      clearInterval(timer);
    };
  }, [place, tab, view, sheet, app.status, refreshIfDue]);
  const leaving = useRef(false);
  const [endingRelay, setEndingRelay] = useState(false);
  const [disconnectError, setDisconnectError] = useState("");
  const logout = async () => {
    if (leaving.current) return;
    leaving.current = true;
    if (relay) setEndingRelay(true);
    try {
      if (app.mobilePush?.enabled && !(await app.mobilePush.update(null))) {
        setDisconnectError(t("pushDisconnectFailed"));
        return;
      }
      const ended = owner;
      if ((await app.logout()) !== false) {
        if (ended) void forgetPairedDisplay(ended);
        onDisconnect();
      }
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
  const currentProject =
    selection?.pendingDraft && !draftTarget
      ? (selection.project ?? undefined)
      : selection && draftTarget
        ? app.projects.find((p) => p.id === draftTarget.projectId)
        : selection
          ? (projectForCwd(
              app.sessions.find((s) => s.id === sessionId)?.cwd ?? app.activeCwd,
              app.projects,
            ) ??
            selection.project ??
            undefined)
          : project;
  const currentCwd =
    selection && draftTarget
      ? draftTarget.cwd
      : (currentProject?.path ?? app.activeCwd ?? undefined);
  const targetScope: SettingsTarget =
    settingsTarget ?? (currentCwd ? { kind: "project", cwd: currentCwd } : { kind: "global" });
  const panelCwd =
    selection && draftTarget
      ? draftTarget.cwd
      : selection
        ? (app.activeCwd ?? app.sessions.find((s) => s.id === selection.id)?.cwd ?? undefined)
        : currentProject?.path;
  const openPicker = () => {
    setSheet("sessions");
  };
  const chooseSessionKind = (scope?: MobileProjectMeta | null) => {
    createFromDrawer.current = picker;
    setChoosingLocation(false);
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
    // The project selected in the sheet may have disappeared during a refresh.
    // Leave it unselected instead of substituting the previous conversation's cwd.
    setCreateProjectPath(scope === null ? null : scope?.path);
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
  const returnFromCli = useRef<{ owner: string; id: string }>(undefined);
  useLayoutEffect(() => {
    if (!picker || returnFromCli.current?.owner !== shownOwner) returnFromCli.current = undefined;
  }, [picker, shownOwner]);
  const closeSheet = () => {
    whenOnline.cancel();
    const resume = returnFromCli.current;
    returnFromCli.current = undefined;
    // Opening an interactive CLI transcript deselects the work reader. If the
    // user dismisses its drawer back to the still-bound chat, resume that read.
    // A read-only room and quick chat never suspend it.
    if (
      picker &&
      resume &&
      resume.owner === shownOwner &&
      selection?.id === resume.id &&
      !app.accessRequired &&
      !app.activeRoomId &&
      !app.ccModeRequest &&
      !app.loading.sessionHistory &&
      resume.id === app.activeSessionId &&
      !read?.selection &&
      !read?.status &&
      app.sessions.filter((s) => s.id === resume.id).length === 1
    )
      app.selectSession(resume.id);
    if (
      (creatingCli || sheet === "create" || sheet === "choose-kind") &&
      createFromDrawer.current
    ) {
      setSheet("sessions");
      return;
    }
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
    if (roomRoute?.drawer && shownOwner && selection?.id && selection.id === app.activeSessionId)
      returnFromCli.current = { owner: shownOwner, id: selection.id };
    app.leaveRoom();
    if (roomRoute) {
      setRoomRoute(null);
      setSheet(roomRoute.drawer ? "sessions" : null);
    }
  };
  const roomKey = roomId
    ? JSON.stringify(["room", app.roomDraftAuthority, roomId, app.activeRoom?.sessionId])
    : undefined;
  const roomDraft = roomKey ? drafts.current.get(roomKey) : undefined;
  useEffect(() => {
    if (roomKey && !drafts.current.has(roomKey)) {
      drafts.current.set(roomKey, new MobileMessageDraft());
      refreshDraft();
    }
  }, [roomKey]);

  const quick = useQuickChat(
    api,
    owner,
    deviceName,
    app.status === "online",
    app.status === "unpaired" ||
      !!app.accessRequired ||
      !!app.accountAccessRequired ||
      read?.status === "denied" ||
      read?.status === "upgrade",
  );
  const activity = useWorkbenchActivity({
    app,
    api,
    owner,
    deviceName,
    visible: place === "computer" && (picker || (!sheet && tab === "chat" && view === "home")),
    promptAllowed: !quick.panel && place === "computer" && !sheet && !mimiSettings && !roomRoute,
    onSession: (id) => {
      if (id === panelSessionId) setSheet(null);
      else openSession(id);
    },
  });
  const showingRoom = !!((roomRoute || tab === "mimi") && roomId && roomDraft);
  // Generic reminders wait for confirmation on this computer.
  useNotificationOpen(app.reauthenticate ?? app.reconnectNow, activity.reminder, (kind) => {
    if (kind !== "mimiReply" && kind !== "mimiFailed") return;
    activity.dismiss();
    setMimiSettings(false);
    setPlace("computer");
    selectTab("mimi");
  });
  if (place === "computer" && relay && (app.accountAccessRequired || app.status === "unpaired")) {
    return (
      <View style={[ui.screen, styles.center]}>
        <Text style={ui.title}>{t("verifyThisComputerAgain")}</Text>
        <Text style={[ui.muted, styles.centerText]}>
          {endingRelay
            ? t("endingAccess")
            : app.logoutError || deviceName + " " + t("accessHasEnded")}
        </Text>
        <Pressable
          style={ui.button}
          disabled={endingRelay}
          onPress={app.logoutError ? logout : () => onSwitchHost()}
        >
          <Text style={ui.buttonText}>
            {app.logoutError ? t("retrySignOut") : t("backToMyComputers")}
          </Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={chooseComputer}>
          <Text style={ui.ghostText}>{t("switchWorkspace")}</Text>
        </Pressable>
      </View>
    );
  }
  if (place === "computer" && app.status === "unpaired") {
    return (
      <View style={[ui.screen, styles.center, { paddingTop: insets.top }]}>
        <Text style={ui.title}>{t("pairNeeded")}</Text>
        <Text style={[ui.muted, styles.centerText]}>{t("pairInstructions")}</Text>
        <Pressable style={ui.button} onPress={() => onDisconnect()}>
          <Text style={ui.buttonText}>{t("scanAgain")}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={chooseComputer}>
          <Text style={ui.ghostText}>{t("switchWorkspace")}</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View
      style={[
        ui.screen,
        { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
      ]}
    >
      <View
        aria-hidden={!!sheet || !!activity.panel || !!quick.panel || undefined}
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
                  ? t("settingsTab")
                  : view === "chat"
                    ? selectedTitle || t("freshSession")
                    : view === "project"
                      ? project?.name || t("noProject")
                      : view === "projects"
                        ? t("project")
                        : t("sessionsTab")
            }
            place={place}
            onSwitch={chooseComputer}
            onPicker={openPicker}
            quick={
              place === "computer" && tab === "chat" && view === "chat"
                ? quick.launch(
                    panelCwd,
                    true,
                    read?.status === "error" || (!!selection?.id && !sessionRead),
                  )
                : null
            }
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
            <WorkbenchNotice text={t("incompatibleVersions")} />
          ) : app.workSessionRead?.status === "denied" ? (
            <WorkbenchNotice text={t("workAccessEnded")} />
          ) : null}
          <ConnectWaitNotice state={whenOnline.state} />
          <View style={{ flex: 1, display: tab === "mimi" ? "flex" : "none" }}>
            <MimiWorkspace
              key={owner}
              onOpen={openSession}
              onPicker={openPicker}
              appearance={avatar}
              identityReady={identityReady}
              beginAppearanceRead={paired.beginAppearanceRead}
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
            <View style={[ui.row, { paddingLeft: 16, gap: 6, minHeight: 40 }]}>
              <Feather name="folder" size={15} color={colors.muted} />
              <Text style={[ui.muted, { flex: 1 }]} numberOfLines={1}>
                {currentProject
                  ? t("project") + " · " + (currentProject.name || currentProject.path)
                  : draftTarget?.projectId
                    ? t("originalProject")
                    : t("noProject")}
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
                    style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 6 }}
                    onPress={() => app.subagents?.open(sessionId)}
                  >
                    <Text style={ui.muted}>{t("subagent")}</Text>
                  </Pressable>
                )}
              {view === "chat" &&
                sessionId &&
                sessionId === app.activeSessionId &&
                app.subagents?.view?.kind !== "session" && (
                  <Pressable
                    accessibilityRole="button"
                    style={[ui.row, { paddingHorizontal: 12, minHeight: 44, gap: 6 }]}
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
                    <Text style={ui.muted}>{t("loadLatest")}</Text>
                  </Pressable>
                )}
            </View>
          )}
          {tab === "mimi" ? null : tab === "chat" && view === "home" ? (
            <HostHome
              quick={quick.launch()}
              activity={activity.entries}
              app={app}
              lastSession={lastSession}
              onPicker={openPicker}
              onCreate={chooseSessionKind}
              onOpenSession={openSession}
              onOpenProject={openProject}
              onProjects={() => setPage({ kind: "projects" })}
            />
          ) : tab === "settings" ? (
            <SettingsPanel
              onAccountChange={onAccountChange}
              onMimiSettings={() => setMimiSettings(true)}
              key={JSON.stringify([
                owner,
                targetScope.kind,
                targetScope.kind === "project" ? targetScope.cwd : null,
              ])}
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
                api={api}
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
                onCreate={() => openSession(undefined, currentProject ?? null)}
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
                <Row
                  title={t("recreateSession")}
                  disabled={app.status !== "online"}
                  onPress={() => openSession(undefined, selection.project)}
                />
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
            <ActivityIndicator accessibilityLabel={t("openingSession")} color={colors.muted} />
          )}
          {tab === "chat" && view !== "home" && !sheet && <EdgeBack onBack={back} />}
        </View>
      </View>
      {showingRoom && roomId && roomDraft && (
        <Modal visible onRequestClose={closeRoom} animationType="slide">
          <View
            style={[
              ui.screen,
              { paddingTop: insets.top, paddingLeft: insets.left, paddingRight: insets.right },
            ]}
          >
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
              {quick.launch(app.activeRoom?.cwd, true, !app.activeRoom)}
            </View>
            {app.notice && <WorkbenchNotice text={app.notice} />}
            <ChatImageScope
              api={api}
              cwd={app.activeRoom?.cwd}
              id={roomId}
              roomHost={app.status === "online" ? app.workSessionRead?.hostId : undefined}
              roomThread={app.activeRoom?.sessionId ?? ""}
            >
              <PhoneConversation
                key={roomKey}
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
            {quick.panel}
          </View>
        </Modal>
      )}
      {/* The tab bar would sit between the composer and the keyboard; drop it while typing. */}
      {!keyboardVisible && (
        <View
          aria-hidden={!!sheet || !!activity.panel || !!quick.panel || undefined}
          style={[styles.tabs, { paddingBottom: Math.max(6, insets.bottom) }]}
        >
          {(
            [
              { kind: "chat", label: t("sessionsTab"), icon: "message-square" },
              { kind: "mimi", label: "Mimi", icon: "aperture" },
              { kind: "settings", label: t("settingsTab"), icon: "settings" },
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
                  <MimiAvatar appearance={avatar} size={24} />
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
      {(sheet || activity.panel) && (
        <WorkbenchSheet
          closeLabel={t("closePanel")}
          backLabel={t("backDot")}
          title={
            creatingCli
              ? t("newProviderSession", { name: cliKindNames[creatingCli] })
              : sheet === "choose-kind"
                ? t("createSession")
                : sheet === "create"
                  ? t("newProviderSession", { name: "CodeShell" })
                  : sheet === "goal"
                    ? t("currentGoal")
                    : sheet === "chat-settings"
                      ? t("chatSettings")
                      : picker
                        ? t("sessionsProjects")
                        : sheet === "dot"
                          ? "Dot"
                          : sheet === "panels"
                            ? t("panels")
                            : t("terminal")
          }
          subtitle={[
            deviceName,
            dotSheet
              ? selectedTitle || t("untitledSession")
              : sheet === "choose-kind" || creatingCli
                ? selectedCreateProject?.name ||
                  selectedCreateProject?.path ||
                  (sheet === "choose-kind" && createProjectPath === null
                    ? t("noProject")
                    : undefined)
                : sheet === "create"
                  ? undefined
                  : currentProject?.name,
          ]
            .filter(Boolean)
            .join(" · ")}
          side={picker ? "left" : sheet === "dot" || sheet === "chat-settings" ? "right" : "full"}
          onClose={closeSheet}
          onBack={sheet === "panels" || sheet === "terminal" ? () => openDotPage("dot") : undefined}
          action={
            activity.roomsOpen
              ? quick.launch(
                  activity.room?.cwd,
                  true,
                  !!app.roomBrowser?.detail && (!activity.room || !!app.roomBrowser?.list.stale),
                )
              : null
          }
          {...activity.panel}
        >
          {sheet === "choose-kind" ? (
            <ScrollView contentContainerStyle={{ padding: 18, gap: 20 }}>
              <View>
                <Text style={ui.muted}>{t("runOn")}</Text>
                <Pressable
                  style={styles.location}
                  accessibilityLabel={t("switchComputer") + deviceName}
                  accessibilityRole="button"
                  onPress={() => {
                    setSheet(null);
                    chooseComputer();
                  }}
                >
                  <Feather name="monitor" size={19} color={colors.accent} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={ui.text}>{deviceName}</Text>
                    <Text style={ui.muted}>
                      {app.status === "online"
                        ? t("runOnThisComputer")
                        : t(STATUS_LABEL[app.status])}
                    </Text>
                  </View>
                  <Feather name="repeat" size={17} color={colors.muted} />
                </Pressable>
                <Pressable
                  style={styles.location}
                  accessibilityRole="button"
                  accessibilityLabel={t("chooseProjectForNewSession")}
                  accessibilityState={{ expanded: choosingLocation }}
                  onPress={() => setChoosingLocation(!choosingLocation)}
                >
                  <Feather name="folder" size={19} color={colors.accent} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={ui.text}>
                      {selectedCreateProject?.name ||
                        selectedCreateProject?.path ||
                        (createProjectPath === null ? t("noProject") : t("chooseProject"))}
                    </Text>
                    {selectedCreateProject && (
                      <Text style={ui.muted}>{selectedCreateProject.path}</Text>
                    )}
                  </View>
                  <Feather
                    name={choosingLocation ? "chevron-up" : "chevron-down"}
                    size={18}
                    color={colors.muted}
                  />
                </Pressable>
                {choosingLocation &&
                  [null, ...app.projects].map((item) => (
                    <Pressable
                      key={item?.path ?? "none"}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: createProjectPath === (item?.path ?? null) }}
                      onPress={() => {
                        setCreateProjectPath(item?.path ?? null);
                        setChoosingLocation(false);
                      }}
                      style={styles.location}
                    >
                      <Text style={[ui.text, { flex: 1 }]}>
                        {item ? [item.name, item.path].filter(Boolean).join(" · ") : t("noProject")}
                      </Text>
                      {createProjectPath === (item?.path ?? null) && (
                        <Feather name="check" size={18} color={colors.accent} />
                      )}
                    </Pressable>
                  ))}
              </View>
              <NewSessionActions
                nativeUnavailable={read?.status === "upgrade" || read?.status === "denied"}
                disabled={app.status === "unpaired"}
                onCreate={(kind) =>
                  startCreation(kind, createProjectPath === null ? null : selectedCreateProject)
                }
              />
              <ConnectWaitNotice state={whenOnline.state} />
            </ScrollView>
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
                  // An omitted mode can start a trusted Claude directory in bypass.
                  // Until the Host advertises choices, request only the restricted mode.
                  app.createCcRoom(selectedCreateProject.path, creatingCli, "default");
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
              cwd={sessionRead?.phase === "v2" ? sessionRead.cwd : undefined}
              sessionId={sessionId}
              model={selectedModel}
              draftLocked={
                sessionRead?.phase !== "v2" || !!draft?.sending || !!draft?.deliveryUncertain
              }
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
              {mode ? (
                <SessionDrawer
                  activity={activity.entries}
                  key={owner}
                  app={app}
                  api={api}
                  options={{
                    ...(display?.source ??
                      (transient.owner === owner ? transient : DEFAULT_DRAWER_SOURCE)),
                    mode,
                  }}
                  onChange={({ mode: next, provider, external }) => {
                    if (next !== mode) chooseMode(next);
                    if (display) paired.chooseSource({ provider, external });
                    else {
                      const source = drawerSource({ provider, external });
                      if (source) setTransient({ ...source, owner });
                    }
                    if (!external) {
                      api.display.forget("external:claude");
                      api.display.forget("external:codex");
                    }
                  }}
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
              ) : (
                <ReadStatus text={t("loadingDisplayPreferences")} busy />
              )}
            </>
          ) : sheet === "terminal" ? (
            draftTarget?.projectId && !currentProject ? (
              <ReadStatus text={t("terminalProjectUnavailable")} />
            ) : (
              <NativeTerminal
                key={JSON.stringify([panelSessionId, currentProject?.id, currentProject?.path])}
                channel={app.terminal}
                online={app.status === "online"}
                project={currentProject}
                projects={app.projects}
              />
            )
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
                  throw new Error(t("panelTaskBlocked"));
                const accepted = await app.sendChat({
                  text: request.prompt,
                  attachments: [],
                  expectedSessionId: panelSessionId,
                  expectedDraftKey: draftKey,
                  modelTraceSource: request.modelTraceSource,
                  ...modelRoute(selectedModel),
                  permissionMode: app.permissionMode,
                });
                if (!accepted) throw new Error(t("deliveryPendingHint"));
              }}
            />
          ) : sheet === "dot" ? (
            <ScrollView contentContainerStyle={{ padding: 16, gap: 10 }}>
              <PhonePanelBrowser origin={origin} workspace={panelCwd} />
              <Row
                icon="layers"
                title={t("panels")}
                detail={t("openSessionPanel")}
                onPress={() => openDotPage("panels")}
              />
              <Row
                icon="terminal"
                title={t("terminal")}
                detail={
                  terminals
                    ? terminals.enabled
                      ? t("terminalCount", {
                          count: terminals.terminals.filter((item) =>
                            terminalInProject(item.cwd, currentProject, app.projects),
                          ).length,
                        })
                      : t("terminalOff")
                    : t("terminalSharing")
                }
                onPress={() => openDotPage("terminal")}
              />
            </ScrollView>
          ) : null}
          {activity.roomsOpen && quick.panel}
        </WorkbenchSheet>
      )}
      {!showingRoom && !activity.roomsOpen && quick.panel}
      {mimiSettings && (
        <MimiSettings
          key={owner}
          api={api}
          app={app}
          identityReady={identityReady}
          beginAppearanceRead={paired.beginAppearanceRead}
          beginAppearanceWrite={paired.beginAppearanceWrite}
          onClose={() => setMimiSettings(false)}
        />
      )}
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
  quick,
}: {
  app: RemoteApp;
  deviceName: string;
  title: string;
  place: Place;
  onSwitch: () => void;
  onPicker: () => void;
  onDot?: () => void;
  quick?: React.ReactNode;
}) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online";
  return (
    <View style={styles.header}>
      <View style={styles.headerBar}>
        {place === "computer" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("sessionsProjects")}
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
            accessibilityLabel={title + "，" + deviceName + "，" + t(STATUS_LABEL[app.status])}
            style={styles.headerCaption}
          >
            <Text style={styles.headerTitle} numberOfLines={1}>
              {title}
            </Text>
            <View style={[ui.row, { maxWidth: "100%" }]}>
              <View style={[styles.dot, { backgroundColor: online ? colors.ok : colors.warn }]} />
              <Text style={[ui.muted, { flexShrink: 1 }]} numberOfLines={1}>
                {online ? deviceName : t(STATUS_LABEL[app.status])}
              </Text>
            </View>
          </Pressable>
        ) : (
          <View style={styles.headerCaption}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {t("cloudWorkspace")}
            </Text>
            <Text style={ui.muted} numberOfLines={1}>
              {t("account")}
            </Text>
          </View>
        )}
        {quick}
        {onDot ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("openDot")}
            style={styles.headerIcon}
            onPress={onDot}
          >
            <Feather name="grid" size={21} color={colors.text} />
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("switchWorkspace")}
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
  const { t } = usePhoneLanguage();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const [pulling, setPulling] = useState(false);
  useEffect(() => {
    if (!app.loading.sessions) setPulling(false);
  }, [app.loading.sessions]);
  const stale = app.workSessionRead?.status === "error";
  const sessions = useMemo(
    () =>
      (scoped
        ? app.sessions.filter((s) => projectForCwd(s.cwd, app.projects) === project)
        : app.sessions
      ).filter(
        (s) =>
          !needle ||
          (s.title || "").toLowerCase().includes(needle) ||
          (projectForCwd(s.cwd, app.projects)?.name || t("noProject"))
            .toLowerCase()
            .includes(needle) ||
          s.cwd?.toLowerCase().includes(needle),
      ),
    [scoped, app.sessions, app.projects, project, needle, t],
  );
  const renderItem = useCallback(
    ({ item }: { item: MobileSessionMeta }) => {
      const unread = app.unreadSessionIds.has(item.id);
      return (
        <SessionListRow
          title={item.title || t("untitledSession")}
          detailed
          preview={
            item.preview?.trim() ||
            [projectForCwd(item.cwd, app.projects)?.name || t("noProject"), item.model]
              .filter(Boolean)
              .join(" · ")
          }
          time={formatSessionActivity(item.lastActivityAt, item.createdAt, t)}
          source="codeshell"
          unread={unread}
          awaitingApproval={item.awaitingApproval}
          disabled={app.status !== "online" || stale}
          onPress={() => onOpen(item.id)}
        />
      );
    },
    [app.projects, app.unreadSessionIds, app.status, onOpen, stale, t],
  );

  return (
    <View style={{ flex: 1 }}>
      {!scoped && (
        <Text style={[styles.sectionTitle, { margin: 16, marginBottom: 0 }]}>{t("history")}</Text>
      )}
      <View style={styles.listTools}>
        <SessionSearch value={query} onChange={setQuery} />
      </View>
      <DirectoryStatus app={app} />
      <FlatList
        data={sessions}
        keyExtractor={(s) => s.id}
        renderItem={renderItem}
        refreshControl={
          <RefreshControl
            refreshing={pulling && app.loading.sessions}
            onRefresh={() => {
              if (app.status === "online" && !app.loading.sessions) {
                setPulling(true);
                app.refreshSessions();
              }
            }}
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
              <Text style={ui.ghostText}>{t("loadMoreSessions")}</Text>
            </Pressable>
          ) : undefined
        }
        ListEmptyComponent={
          stale ? undefined : (
            <ReadStatus
              busy={app.loading.sessions}
              text={
                app.status === "online"
                  ? app.loading.sessions
                    ? t("loadingSessions")
                    : needle
                      ? t("noMatchingSessions")
                      : t("noSessions")
                  : t("sessionsAfterConnect")
              }
            />
          )
        }
      />
    </View>
  );
}

function ChatView({
  api,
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
  onCreate,
  onPlugins,
  onGoal,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  sessionId: string;
  draftKey: string;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  bottomInset: number;
  onNewNativeSession: (model?: PhoneModelChoice) => void;
  onSettings: () => void;
  onCreate: () => void;
  onPlugins: () => void;
  onGoal: () => void;
  list: React.RefObject<FlatList<TranscriptRow> | null>;
  recent: RecentTranscripts<TranscriptRow>;
}) {
  // Offset zero is the live tail, even before variable-height Markdown rows are measured.
  const read = app.workSessionRead;
  const selectedRead = read?.selection?.sessionId === sessionId ? read.selection : undefined;
  // Only enrich selectable connections after a session-scoped catalog read.
  // Never guess a project for an unassigned session or use a stale settings snapshot.
  const configuration = useHostConfiguration(
    api,
    selectedRead?.cwd,
    app.status === "online" &&
      selectedRead?.phase === "v2" &&
      !!selectedRead.cwd &&
      !!app.nativeModelSelection &&
      app.nativeModelCatalog?.sessionId === sessionId &&
      app.nativeModelCatalog.connections.length > 0,
  );
  const readOnly = selectedRead?.phase === "legacy";
  const v2View = read && !readOnly;
  // A long running turn can start before the latest page. In that case the
  // Host's live flag is the only current evidence for offering Stop.
  const lastTurn = selectedRead?.output?.turns.at(-1);
  const running = v2View
    ? lastTurn
      ? selectedRead?.live !== false && lastTurn.status.kind === "active"
      : selectedRead?.live === true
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
  const online =
    !replacing &&
    app.status === "online" &&
    (v2View
      ? selectedRead?.phase === "v2" &&
        (!!selectedRead.fresh || (!!selectedRead.output && !selectedRead.coverage))
      : !app.loading.sessionHistory && !app.outputHistoryFailed);
  const approvals = app.approvals.filter(
    (a) => !a.roomId && (!a.sessionId || a.sessionId === sessionId),
  );

  useEffect(() => {
    if (composer.reconcile(app, sessionId)) refreshDraft();
  }, [composer, app.chat, app.turnQueue, app.activeSessionId, sessionId, refreshDraft, sending]);

  useEffect(() => {
    if (online && lastTurn?.status.kind === "terminal")
      void composer.verify(app.checkDelivery, "session", sessionId, refreshDraft);
  }, [
    composer,
    composer.deliveryUncertain,
    online,
    lastTurn?.turnId,
    lastTurn?.status.kind,
    sessionId,
    app.checkDelivery,
    refreshDraft,
  ]);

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
    return composer.send(
      app.sendChat,
      sessionId,
      refreshDraft,
      app.permissionMode,
      "session",
      draftKey,
    );
  };

  return (
    <KeyboardAvoidingBox style={{ flex: 1 }}>
      {app.chat.goal ? (
        <Text style={styles.goal} numberOfLines={2}>
          🎯 {app.chat.goal.replace(/^◎ /, "")}
        </Text>
      ) : null}
      {v2View ? (
        <WorkSessionTranscript key={sessionId} read={read} selection={selectedRead} />
      ) : (
        <>
          {app.loading.sessionHistory ? (
            <View style={[ui.row, styles.loading]}>
              <ActivityIndicator color={colors.muted} />
              <Text style={[ui.muted, { marginLeft: 8 }]}>{t("loadingSession")}</Text>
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
              {t("messageSyncFailed")}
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
                <Text style={[ui.muted, styles.centerText]}>{t("startWithMessage")}</Text>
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
        </>
      )}
      {app.goalConsent?.sessionId === sessionId && app.replyGoalConsent && (
        <GoalConsentCard
          consent={app.goalConsent}
          disabled={!online}
          reply={app.replyGoalConsent}
        />
      )}
      {approvals.length > 0 && (
        <ScrollView style={{ maxHeight: "42%", flexGrow: 0 }} keyboardShouldPersistTaps="handled">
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
        </ScrollView>
      )}
      <SessionTurnQueue app={app} sessionId={sessionId} />
      {replacing && replacement.status === "failed" && (
        <Row
          title={t("recreateSession")}
          disabled={app.status !== "online"}
          onPress={() => app.retryEmptySessionReplacement?.()}
        />
      )}
      {readOnly ? (
        <View style={[ui.row, { padding: 12, gap: 8 }]}>
          <Text style={[ui.muted, { flex: 1 }]}>{t("oldSession")}</Text>
          <Pressable style={ui.ghostButton} accessibilityRole="button" onPress={onCreate}>
            <Text style={ui.ghostText}>{t("newProviderSession", { name: "CodeShell" })}</Text>
          </Pressable>
          <Pressable
            style={styles.headerIcon}
            accessibilityRole="button"
            accessibilityLabel={t("conversationDetails")}
            onPress={onSettings}
          >
            <Feather name="more-horizontal" size={18} color={colors.muted} />
          </Pressable>
        </View>
      ) : (
        <PhoneComposer
          commands={
            app.composerCatalog?.commands && composer.model?.kind !== "external"
              ? { target: app.composerCatalog.target, commands: app.composerCatalog.commands }
              : undefined
          }
          target={selectedRead?.phase === "v2" ? { id: sessionId, kind: "work" } : undefined}
          controls={
            <SessionChatControls
              approval={app.composerApproval}
              app={app}
              work={selectedRead}
              configuration={configuration.verified ? configuration.value : null}
              sessionId={sessionId}
              composer={composer}
              onChange={refreshDraft}
              onNewNativeSession={onNewNativeSession}
              onDetails={onSettings}
            />
          }
          draft={composer}
          goal={
            online && selectedRead?.phase === "v2" && app.composerCatalog?.target.id === sessionId
              ? app.composerCatalog.goalInput
              : undefined
          }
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
      )}
    </KeyboardAvoidingBox>
  );
}

const styles = StyleSheet.create({
  sectionTitle: { fontSize: 28, color: colors.text, fontWeight: "700" },
  tabs: {
    flexDirection: "row",
    paddingTop: 5,
    backgroundColor: colors.bg,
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
    backgroundColor: colors.bg,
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
  location: {
    ...ui.row,
    gap: 12,
    minHeight: 52,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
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
  goal: {
    color: colors.text,
    backgroundColor: colors.panel,
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  loading: { paddingHorizontal: 14, paddingVertical: 8 },
  listTools: { margin: 12 },
});
