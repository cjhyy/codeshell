import {
  BotList,
  BotContext,
  BotInfo,
  BotTaskBar,
  BotRelayHeader,
  BotMentions,
  BotWelcome,
} from "./BotChats";
import type { BotStart } from "@cjhyy/code-shell-core/session-v2";
import { workDraftKey } from "@codeshell/web/hooks/mobileSessionReads";
import { useBotDraftList } from "@codeshell/web/hooks/useBotDraftList";
import { chatMentions, relayMember } from "@codeshell/web/lib/botChats";
import type { BotStartAction } from "@codeshell/web/hooks/useBotChats";
import { initialHome, scopeOf, type HomeFilter } from "./session-home";
import { useQuickChat } from "./QuickChatSheet";
import { SessionSearch } from "./SessionSearch";
import { SessionListRow } from "./SessionListRow";
import { ConversationSearch, PendingConversationSearch } from "./ConversationSearch";
import { WorkSessionTranscript, type ShowLatest } from "./WorkSessionTranscript";
import { useSessionDelivery } from "./session-delivery";
import { gatewayNotice } from "./gateway";
import { messageDrafts } from "./message-draft-storage";
import { useMessageDrafts } from "./use-message-drafts";
import { registerPhoneAddress } from "./mobile-account";
import { MobilePushSettings, useNotificationOpen } from "./MobilePushSettings";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CurrentComputer } from "./direct-computer-list";
import { updateRecentComputer } from "./recent-computers";
import { type HostTarget } from "./host-target";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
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
import { sessionModelRow, sessionRowModel } from "@codeshell/web/hooks/sessionModel";
import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import { projectForCwd } from "@codeshell/web/lib/format";
import { remotePlatform } from "@codeshell/web/lib/platform";
import { ConnectWaitNotice, NewSessionActions, type SessionKind } from "./NewSessionActions";
import { useWhenOnline } from "./create-when-online";
import { CliCreateForm } from "./CliSessionBrowser";
import { cliCreateProblem, cliKindNames } from "./cli-room-create";
import { HostHome, Row, ProjectList, useTerminalList } from "./HostHome";
import { ToolsHome } from "./ToolsHome";
import { ProjectFiles, RoomFiles } from "./ProjectFiles";
import type { MimiRecentExternalSession } from "../../../packages/pet/src/browser/mimi-recent-sessions";
import { SessionDrawer } from "./SessionDrawer";
import { DEFAULT_DRAWER_SOURCE, drawerSource, type DrawerSource } from "./paired-display";
import { EdgeBack } from "./EdgeBack";
import { MimiSettings, useSettingsPortrait } from "./MimiSettings";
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
import {
  MobileMessageDraft,
  moveUnusedWorkDraft,
  roomDraftKey,
  type PhoneModelChoice,
} from "./message-draft";
import { PhoneComposer } from "./PhoneComposer";
import { SyncingComposer } from "./ComposerBar";
import { SessionChatControls } from "./SessionChatControls";
import { usePhoneLanguage } from "./phone-language";
import { PhonePanelBrowser } from "./PhonePanelBrowser";
import { PhoneConversation } from "./PhoneConversation";
import { SessionTurnQueue } from "./RoomTurnQueue";
import { KeyboardAvoidingBox, useKeyboardVisible } from "./KeyboardAvoidingBox";
import { colors, ui } from "./theme";
import { useMimiChatPushes } from "./useMimiChat";
import { WorkWriterNotice } from "./WorkWriterNotice";
import { workRunning, workScreen, workWritable } from "./work-session-state";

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
type WorkbenchTab = "chat" | "mimi" | "tools" | "settings";

type DotPage = "dot" | "panels" | "terminal" | "panelCli" | "files";
type Sheet =
  | "home-more"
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
  // It stays through a lost connection. After a change of identity `display` below
  // ignores it until it matches: a new computer never sees another one's choices.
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
  const [homeFilter, setHomeFilter] = useState<HomeFilter>(initialHome);
  const homePosition = useRef(0);
  const [toolProject, setToolProject] = useState<MobileProjectMeta>();
  const drawerCli =
    requestedSheet === "sessions" && (pairedOwner ? paired.source.external : transient.external);
  const mimiPushes = useMimiChatPushes();
  const app = useRemoteApp({
    externalGoalConsent: true,
    roomBrowser: true,
    externalCliSessions:
      tab === "mimi" ||
      (tab === "chat" && homeFilter.tab === "external") ||
      drawerCli ||
      !!roomRoute ||
      !!creatingCli,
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
    bot?: { start: BotStart; title: string };
    pendingKey?: string;
    pendingAuthority?: string;
    project?: MobileProjectMeta | null;
  }>();
  const draftViewId = useRef(0);
  const latestMessage: ShowLatest = useRef(null);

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
  const [shortcutFrom, setShortcutFrom] = useState<"tools" | "settings">();
  useEffect(() => {
    if (!settingsSection || tab !== "settings") setShortcutFrom(undefined);
  }, [settingsSection, tab]);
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
  const { drafts, refreshDraft } = useMessageDrafts(
    messageDrafts,
    origin,
    authority,
    app.status === "unpaired" ||
      (app.gatewayReason
        ? ["access_removed", "device_revoked", "target_unavailable"].includes(app.gatewayReason)
        : !!app.accountAccessRequired || app.workSessionRead?.status === "denied"),
  );
  const owner = displayOwner(
    origin,
    target.accountRelay ? "account" : relay ? "relay" : "direct",
    environmentId,
    authority,
  );
  // A lost connection keeps the identity, and with it everything on the screen.
  // Another device, a sign-out or a revocation ends it.
  const authorized =
    (app.status === "online" || !!authority) &&
    !app.accountAccessRequired &&
    app.workSessionRead?.status !== "denied" &&
    app.workSessionRead?.status !== "upgrade";
  // Another identity gets its own read scope, even if the origin stays the same.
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
  useSettingsPortrait(
    api,
    authorized &&
      identityReady &&
      place === "computer" &&
      tab === "settings" &&
      !settingsSection &&
      !mimiSettings,
    paired.beginAppearanceRead,
  );
  const mimiVisible =
    place === "computer" && tab === "mimi" && !sheet && !mimiSettings && !roomRoute;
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
  // Keep the current list in place for fast reads. Only defer the first paint,
  // never a retry, an error, or the actual request to the Host.
  const [openingFromHome, setOpeningFromHome] = useState<string>();
  const keepList =
    !!openingFromHome &&
    selection?.id === openingFromHome &&
    workScreen(sessionRead).kind === "loading" &&
    !read?.status &&
    app.status === "online";
  useEffect(() => {
    if (!openingFromHome) return;
    if (!keepList) {
      setOpeningFromHome(undefined);
      return;
    }
    const timer = setTimeout(() => setOpeningFromHome(undefined), 200);
    return () => clearTimeout(timer);
  }, [openingFromHome, keepList]);
  const view = selection && !keepList ? "chat" : page.kind;
  const homeVisible = place === "computer" && tab === "chat" && view === "home";
  const chatVisible = place === "computer" && tab === "chat" && view === "chat";
  const pendingBot = !!(chatVisible && selection?.bot && !selection.id);
  const draftTarget = read?.draftTarget?.sessionId === sessionId ? read?.draftTarget : undefined;
  const draftKey = draftTarget?.key;
  const displayedSession = sessionId === app.activeSessionId && draftKey ? sessionId : undefined;
  const localBotDraft = (key: string) => {
    const entry = drafts.current.get(key);
    return (
      !!entry && entry.canMoveToReplacement && !entry.deliveryUncertain && !entry.empty && entry
    );
  };
  const botList = useBotDraftList(
    app.bots,
    draftKey,
    localBotDraft,
    (row) =>
      !!authority &&
      localBotDraft(workDraftKey(authority, row.projectId, row.workspace?.root, row.sessionId)),
  );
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

  const previousAuthority = useRef(authority);
  useLayoutEffect(() => {
    const previous = previousAuthority.current;
    previousAuthority.current = authority;
    if (!previous || authority === previous) return;
    // A new pairing may reuse both session and project ids. A lost connection
    // and a reconnect preserve draftAuthority and must leave pending input and selection alone.
    pendingModel.current = undefined;
    setSelection(undefined);
    setPage({ kind: "home" });
    setSheet(null);
    setRoomRoute(null);
    setMimiSettings(false);
    setSettingsSection(null);
    setTab("chat");
    tabHistory.current = [];
    sessionOrigin.current = "chat";
    setTransient(DEFAULT_DRAWER_SOURCE);
    homePosition.current = 0;
    setHomeFilter(initialHome);
    setToolProject(undefined);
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
    (draftTarget && !workWritable(sessionRead) ? t("originalSessionDraft") : app.chat.title);
  useEffect(() => {
    if (
      !keepList &&
      selection?.id &&
      selection.id === app.activeSessionId &&
      app.status === "online"
    ) {
      lastOpenRevision.current += 1;
      const remembered = { id: selection.id, title: selectedTitle || t("untitledSession") };
      remotePlatform().storage()?.setItem("cs.lastSession", selection.id);
      setLastSession(remembered);
      if (sessionKey)
        void AsyncStorage.setItem(sessionKey, JSON.stringify(remembered)).catch(() => {});
    }
  }, [keepList, selection?.id, app.activeSessionId, app.status, selectedTitle, sessionKey]);
  const back = useCallback(() => {
    if (place === "cloud") {
      setPlace("computer");
      return true;
    }
    if (tab === "settings" && settingsSection) {
      if (shortcutFrom) {
        setSettingsSection(null);
        setSettingsTarget(null);
        if (shortcutFrom === "tools") setTab(tabHistory.current.pop() ?? "tools");
      } else
        setSettingsSection(
          parentSettingsSection(settingsSection, settingsTarget?.kind === "global"),
        );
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
    shortcutFrom,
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

  const openSession = (
    id?: string,
    target?: MobileProjectMeta | null,
    branchText?: string,
    bot?: { start: BotStart; title: string; resumeKey?: string },
  ) => {
    if (id && read?.status === "error") return;
    if (!id && target === undefined) {
      setSheet("create");
      return;
    }
    // Right after returning from the background the relay is still connecting:
    // hold the tap and run it once online instead of dropping it silently.
    if (app.status !== "online")
      return whenOnline.defer(() => openLater.current(id, target, branchText, bot));
    // A new conversation supersedes a pending CLI open (the Host cancels it too).
    if (!id && app.ccModeRequest) setRoomRoute(null);
    const opened = id
      ? app.selectSession(id)
      : app.newSession(
          target?.id ? { projectId: target.id } : (target?.path ?? { projectId: null }),
          bot?.title,
          "desktop",
          bot?.start,
        );
    if (opened) {
      setOpeningFromHome(homeVisible && !sheet ? id : undefined);
      setSheet(null);
      if (id && app.sessions.find((session) => session.id === id)?.cliRoomId) {
        setRoomRoute({ drawer: sheet === "sessions" });
        return;
      }
      sessionOrigin.current = tab;
      setSettingsTarget(null);
      setPlace("computer");
      setTab("chat");
      const pendingKey = !id
        ? JSON.stringify([
            "pending-work",
            read?.draftAuthority,
            target?.id ?? target?.path ?? null,
            ...(bot ? [bot.start] : []),
          ])
        : undefined;
      if (pendingKey && bot?.resumeKey)
        moveUnusedWorkDraft(drafts.current, bot.resumeKey, pendingKey);
      const pendingDraft = pendingKey
        ? (drafts.current.get(pendingKey) ?? new MobileMessageDraft(pendingKey))
        : branchText
          ? new MobileMessageDraft()
          : undefined;
      if (branchText) pendingDraft?.carry(branchText);
      if (pendingKey && pendingDraft) drafts.current.set(pendingKey, pendingDraft);
      if (pendingDraft && pendingModel.current && !bot) {
        const carried = pendingModel.current;
        pendingModel.current = undefined;
        pendingDraft.carry(carried.text);
        pendingDraft.model = modelChoice(carried.choice, carried.label);
      }
      setSelection({
        id,
        // Keep one editor through confirmation, including an in-progress
        // keyboard composition. Never share it with another new chat.
        viewKey: pendingKey ? "draft:" + ++draftViewId.current : undefined,
        creationFailures: app.sessionCreationFailures ?? 0,
        pendingDraft,
        pendingKey,
        bot,
        pendingAuthority: read?.draftAuthority,
        project: target,
      });
    }
  };
  const startBot: BotStartAction = (projectId, start, title, resumeKey) => {
    const target = app.projects.find((p) => p.id === projectId);
    if (target) openSession(undefined, target, undefined, { start, title, resumeKey });
  };
  const openBot = (id?: string) => {
    if (id) {
      openSession(id);
      return;
    }
    if (!app.activeSessionId || !app.bots?.current?.draft || !draftKey) return;
    setSelection({
      id: app.activeSessionId,
      draftKey,
      creationFailures: app.sessionCreationFailures ?? 0,
    });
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
      // A gateway switch unmounts this screen and closes only its channel.
      // Explicit logout would erase the current computer's local drafts.
      release: async () => !!target.gateway || !relay || (await app.logout()) !== false,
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
          : (project ?? app.projects.find((p) => scopeOf(p) === homeFilter.project));
  const selectedTool =
    toolProject &&
    app.projects.find((p) => scopeOf(p) === scopeOf(toolProject) && p.path === toolProject.path);
  const currentCwd =
    selection && draftTarget
      ? draftTarget.cwd
      : !selection && selectedTool
        ? selectedTool.path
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
  const openExternal = (row: MimiRecentExternalSession) => {
    if (app.status !== "online" || app.ccModeRequest || app.ccRoomCreating) return;
    setRoomRoute({ drawer: picker });
    setSheet(null);
    // A view request reads the transcript. The Host retains its existing mode.
    app.openCcSession(
      row.sessionId,
      row.cwd,
      undefined,
      row.source === "codex" ? "codex" : "claude-code",
    );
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
  const roomKey = roomId ? roomDraftKey(app, roomId) : undefined;
  const roomDraft = roomKey ? drafts.current.get(roomKey) : undefined;
  useEffect(() => {
    if (roomKey && !drafts.current.has(roomKey)) {
      drafts.current.set(roomKey, new MobileMessageDraft());
      refreshDraft();
    }
  }, [roomKey]);
  const roomThread = app.activeRoom?.id === roomId ? app.activeRoom?.sessionId : undefined;
  useLayoutEffect(() => {
    if (roomDraft?.bindRoomThread(roomThread)) refreshDraft();
  }, [roomDraft, roomDraft?.sending, roomThread, refreshDraft]);

  const quick = useQuickChat({
    open: app.openQuickChat,
    read,
    owner,
    device: deviceName,
    online: app.status === "online",
    choose: (id) => {
      if (app.activeRoomId) closeRoom();
      app.subagents?.close();
      openSession(id);
    },
    lost:
      app.status === "unpaired" ||
      !!app.accessRequired ||
      !!app.accountAccessRequired ||
      read?.status === "denied" ||
      read?.status === "upgrade" ||
      read?.selection?.phase === "denied",
  });
  const activity = useWorkbenchActivity({
    app,
    api,
    owner,
    deviceName,
    visible:
      place === "computer" &&
      (picker || sheet === "home-more" || (!sheet && (tab === "tools" || homeVisible))),
    promptAllowed: !quick.panel && place === "computer" && !sheet && !mimiSettings && !roomRoute,
    onSession: (id) => {
      if (id === panelSessionId) setSheet(null);
      else openSession(id);
    },
  });
  const showingRoom = !!((roomRoute || tab === "mimi") && roomId && roomDraft);
  const roomAgentView =
    showingRoom && app.subagents?.view?.kind === "session" ? app.subagents.view : undefined;
  const backInRoom = () => (roomAgentView ? app.subagents?.back() : closeRoom());
  // Generic reminders wait for confirmation on this computer.
  useNotificationOpen(app.reauthenticate ?? app.reconnectNow, activity.reminder, (kind) => {
    if (kind === "newDevice") {
      activity.dismiss();
      setPlace("computer");
      setCloudOpened(false);
      selectTab("settings");
      setSettingsSection("account");
      return;
    }
    if (kind !== "mimiReply" && kind !== "mimiFailed") return;
    activity.dismiss();
    setMimiSettings(false);
    setShowMimiActivity(false);
    setPlace("computer");
    selectTab("mimi");
  });
  if (place === "computer" && relay && (app.accountAccessRequired || app.status === "unpaired")) {
    return (
      <View style={[ui.screen, styles.center]}>
        <Text style={ui.title}>
          {app.gatewayReason ? t(gatewayNotice(app.gatewayReason)) : t("verifyThisComputerAgain")}
        </Text>
        <Text style={[ui.muted, styles.centerText]}>
          {endingRelay
            ? t("endingAccess")
            : app.logoutError ||
              (app.gatewayReason ? deviceName : deviceName + " " + t("accessHasEnded"))}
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
        {!homeVisible && (place !== "computer" || tab !== "mimi") && (
          <Header
            app={app}
            deviceName={deviceName}
            title={
              tab === "mimi"
                ? "Mimi"
                : shortcutFrom && tab === "settings" && settingsSection
                  ? shortcutFrom === "tools" && targetScope.kind === "project"
                    ? app.projects.find((p) => p.path === targetScope.cwd)?.name ||
                      targetScope.cwd ||
                      t("projectSettings")
                    : t("computerSettings")
                  : tab === "tools"
                    ? t("toolsTab")
                    : tab === "settings"
                      ? t("settingsTab")
                      : view === "chat"
                        ? app.bots?.current?.title ||
                          selection?.bot?.title ||
                          selectedTitle ||
                          t("freshSession")
                        : view === "project"
                          ? project?.name || t("noProject")
                          : view === "projects"
                            ? t("project")
                            : t("sessionsTab")
            }
            place={place}
            onSwitch={chooseComputer}
            onBack={place === "computer" ? back : undefined}
            preparingBot={pendingBot && !creationFailed}
            botChat={chatVisible && app.bots?.current ? app.bots.current : undefined}
            projectName={
              chatVisible
                ? currentProject?.name ||
                  currentProject?.path ||
                  (draftTarget?.projectId ? t("originalProject") : t("noProject"))
                : undefined
            }
            onPicker={openPicker}
            quick={
              place === "computer" && tab === "chat" && view === "chat" ? (
                <>
                  {botList?.current && <BotInfo bots={botList} start={startBot} open={openBot} />}
                  {!read?.status &&
                    (sessionRead?.phase === "loading" && sessionRead.session ? (
                      <PendingConversationSearch />
                    ) : (
                      panelSessionId && (
                        <ConversationSearch
                          key={JSON.stringify([authority, panelSessionId])}
                          read={read}
                          sessionId={panelSessionId}
                          title={selectedTitle || t("sessionsTab")}
                        />
                      )
                    ))}
                  {!pendingBot &&
                    !app.bots?.current &&
                    !app.bots?.awaiting &&
                    quick.launch(
                      panelSessionId,
                      true,
                      read?.status === "error" || (!!selection?.id && !sessionRead),
                    )}
                </>
              ) : null
            }
            onDot={place === "computer" && panelSessionId ? () => openDotPage("dot") : undefined}
          />
        )}
        <MobilePushSettings
          push={app.mobilePush}
          onAddress={registerPhoneAddress}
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
          {app.ccModeRequest && roomRoute && !roomId && <OpeningSessionNotice />}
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
              deviceName={deviceName}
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
          {tab === "mimi" ? null : tab === "chat" && view === "home" ? (
            <HostHome
              botHome={
                botList && (
                  <BotList
                    bots={botList}
                    unread={app.unreadSessionIds}
                    start={startBot}
                    open={openBot}
                  />
                )
              }
              quick={quick.launch(undefined, true)}
              key={authority}
              api={api}
              onExternal={openExternal}
              onNewCli={(scope) =>
                homeFilter.provider && homeFilter.provider !== "all"
                  ? startCreation(homeFilter.provider === "codex" ? "codex" : "claude-code", scope)
                  : chooseSessionKind(scope)
              }
              app={app}
              deviceName={deviceName}
              lastSession={lastSession}
              filter={homeFilter}
              scrollPosition={homePosition}
              onFilter={(next) => {
                homePosition.current = 0;
                if (next.project !== undefined && next.project !== homeFilter.project) {
                  setToolProject(app.projects.find((p) => scopeOf(p) === next.project));
                }
                setHomeFilter(next);
              }}
              onPicker={openPicker}
              onCreate={(scope) => startCreation("codeshell", scope)}
              onOpenSession={openSession}
              onSwitch={chooseComputer}
              onMore={() => setSheet("home-more")}
            />
          ) : tab === "tools" ? (
            <ToolsHome
              key={owner}
              app={app}
              api={api}
              origin={origin}
              scope={
                toolProject ??
                app.projects.find((p) => scopeOf(p) === homeFilter.project) ??
                (homeFilter.project === undefined && app.projects.length === 1
                  ? app.projects[0]
                  : undefined)
              }
              onSelect={setToolProject}
              activity={activity.entries}
              onCreate={startCreation}
              onManage={(section, targetProject) => {
                setSettingsTarget({ kind: "project", cwd: targetProject.path });
                setShortcutFrom("tools");
                setSettingsSection(section);
                selectTab("settings");
              }}
              onSessions={(external, scope) => {
                returnToChatRoot();
                homePosition.current = 0;
                setHomeFilter({
                  ...initialHome,
                  tab: external ? "external" : "all",
                  project: scope && scopeOf(scope),
                });
                selectTab("chat");
              }}
            />
          ) : tab === "settings" ? (
            <SettingsPanel
              shortcut={!!shortcutFrom}
              appearance={avatar}
              onAccountChange={onAccountChange}
              onMimiSettings={() => setMimiSettings(true)}
              key={JSON.stringify([
                owner,
                targetScope.kind,
                targetScope.kind === "project" ? targetScope.cwd : null,
              ])}
              target={targetScope}
              onTarget={(target) => {
                setSettingsTarget(target);
                if (target.kind === "project" && target.cwd) {
                  setToolProject(app.projects.find((p) => p.path === target.cwd));
                }
              }}
              projectCwd={currentCwd}
              section={settingsSection}
              onSection={(next) => {
                if (settingsSection && shortcutFrom) {
                  back();
                  return;
                }
                if (!settingsSection && parentSettingsSection(next, true))
                  setShortcutFrom("settings");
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
          ) : app.subagents?.view?.kind === "session" && !showingRoom ? (
            <SubagentScreen
              agents={app.subagents}
              view={app.subagents.view}
              read={app.workSessionRead}
              online={app.status === "online"}
            />
          ) : draft && (displayedSession || selection?.pendingDraft) ? (
            <ChatImageScope api={api} cwd={panelCwd} id={displayedSession}>
              <ChatView
                onOpenBot={openBot}
                api={api}
                latest={latestMessage}
                key={selection?.viewKey ?? selection?.id ?? sessionId}
                app={app}
                sessionId={displayedSession}
                draftKey={draftKey}
                pendingBot={pendingBot}
                retryCreation={
                  creationFailed && selection
                    ? () => openSession(undefined, selection.project, undefined, selection.bot)
                    : undefined
                }
                composer={draft}
                refreshDraft={refreshDraft}
                bottomInset={insets.bottom}
                onFork={(id) =>
                  openSession(
                    id,
                    currentProject ?? null,
                    draft.deliveryUncertain ? undefined : draft.text || draft.unsent.at(-1)?.text,
                  )
                }
                onNewNativeSession={(model) => {
                  pendingModel.current = {
                    choice: model ? NATIVE_PREFIX + model.id : "",
                    label: model?.label ?? "",
                    text: draft.text,
                  };
                  openSession(undefined, currentProject ?? null);
                }}
                onSettings={() => setSheet("chat-settings")}
                onGoal={() =>
                  displayedSession && setSheet({ page: "goal", sessionId: displayedSession })
                }
                onPlugins={() => {
                  setSettingsTarget(
                    panelCwd ? { kind: "project", cwd: panelCwd } : { kind: "global" },
                  );
                  selectTab("settings");
                  setSettingsSection("plugins");
                }}
              />
            </ChatImageScope>
          ) : selection?.id && read ? (
            <WorkSessionTranscript
              read={read}
              selection={sessionRead}
              syncFooter={<SyncingComposer bottomInset={insets.bottom} />}
            />
          ) : (
            <ReadStatus busy text={t("openingSession")} />
          )}
        </View>
      </View>
      {showingRoom && roomId && roomDraft && (
        <Modal
          visible
          onRequestClose={backInRoom}
          animationType="none"
        >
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
              {!read?.status && (
                <ConversationSearch
                  key={roomKey}
                  read={read}
                  sessionId={"room-" + roomId}
                  title={app.activeRoom?.name || t("externalSession")}
                />
              )}
              {app.activeRoom?.cwd && app.status === "online" && (
                <RoomFiles
                  key={roomKey}
                  api={api}
                  project={projectForCwd(app.activeRoom.cwd, app.projects)}
                />
              )}
              {quick.launch(undefined, true, !app.activeRoom)}
            </View>
            {app.notice && <WorkbenchNotice text={app.notice} />}
            {/* This popup covers the screen behind it, so the room's sub-agent opens here. */}
            {roomAgentView && app.subagents && (
              <SubagentScreen
                agents={app.subagents}
                view={roomAgentView}
                read={app.workSessionRead}
                online={app.status === "online"}
              />
            )}
            <View style={{ flex: 1, display: roomAgentView ? "none" : "flex" }}>
            <ChatImageScope api={api} cwd={app.activeRoom?.cwd} id={"room-" + roomId}>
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
            </View>
            <EdgeBack onBack={backInRoom} />
            {quick.panel}
          </View>
        </Modal>
      )}
      {/* The tab bar would sit between the composer and the keyboard; drop it while typing. */}
      {!keyboardVisible &&
        place === "computer" &&
        (homeVisible ||
          tab === "mimi" ||
          tab === "tools" ||
          (tab === "settings" && !settingsSection && !selection)) && (
          <View
            aria-hidden={!!sheet || !!activity.panel || !!quick.panel || undefined}
            accessibilityRole="tablist"
            style={[styles.tabs, { paddingBottom: Math.max(6, insets.bottom) }]}
          >
            {(["chat", "mimi", "tools", "settings"] as const).map((kind) => {
              const active = tab === kind;
              const label =
                kind === "mimi"
                  ? "Mimi"
                  : t(
                      kind === "chat"
                        ? "sessionsTab"
                        : kind === "tools"
                          ? "toolsTab"
                          : "settingsTab",
                    );
              return (
                <Pressable
                  key={kind}
                  style={styles.tab}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={label}
                  onPress={() => {
                    if (kind === "chat" && view !== "home") returnToChatRoot();
                    if (kind === "mimi") setShowMimiActivity(false);
                    if (kind === "settings") {
                      setSettingsTarget(null);
                      setSettingsSection(null);
                    }
                    selectTab(kind);
                  }}
                >
                  <View style={styles.tabMark}>
                    <View
                      style={[styles.tabIcon, active && { backgroundColor: colors.userBubble }]}
                    >
                      {kind === "mimi" ? (
                        <MimiAvatar appearance={avatar} size={26} />
                      ) : (
                        <Feather
                          name={
                            kind === "chat"
                              ? "message-square"
                              : kind === "tools"
                                ? "grid"
                                : "settings"
                          }
                          size={20}
                          color={active ? colors.chatAccent : colors.muted}
                        />
                      )}
                    </View>
                    <Text
                      numberOfLines={1}
                      style={[styles.tabText, active && { color: colors.accent }]}
                    >
                      {label}
                    </Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}
      {(sheet || activity.panel) && (
        <WorkbenchSheet
          closeLabel={t("closePanel")}
          backLabel={t("backDot")}
          title={
            sheet === "home-more"
              ? t("homeMore")
              : creatingCli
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
                            ? t("homeOptions")
                            : sheet === "panelCli"
                              ? t("panelCli")
                              : sheet === "files"
                                ? t("projectFiles")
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
          onBack={
            sheet === "panelCli" || sheet === "files" || sheet === "panels" || sheet === "terminal"
              ? () => openDotPage("dot")
              : undefined
          }
          action={
            activity.roomsOpen
              ? quick.launch(
                  undefined,
                  true,
                  !!app.roomBrowser?.detail && (!activity.room || !!app.roomBrowser?.list.stale),
                )
              : null
          }
          {...activity.panel}
        >
          {sheet === "home-more" ? (
            <ScrollView contentContainerStyle={{ padding: 16, gap: 10 }}>
              {activity.entries}
              <Row icon="sidebar" title={t("sessionsProjects")} onPress={openPicker} />
              <Row
                icon="folder"
                title={t("project")}
                onPress={() => {
                  setSheet(null);
                  setPage({ kind: "projects" });
                }}
              />
              <Row
                icon="terminal"
                title={t("newTerminalChat")}
                onPress={() =>
                  chooseSessionKind(
                    app.projects.find((p) => (p.id ?? p.path) === homeFilter.project),
                  )
                }
              />
              <Row
                icon="settings"
                title={t("settingsTab")}
                onPress={() => {
                  setSheet(null);
                  setSettingsSection(null);
                  selectTab("settings");
                }}
              />
            </ScrollView>
          ) : sheet === "choose-kind" ? (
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
            <View style={{ flex: 1 }}>
              <ProjectList
                online={app.status === "online"}
                projects={app.projects}
                selectedPath={selectedCreateProject?.path}
                onSelectionHidden={() => setCreateProjectPath(undefined)}
                onOpen={(p) => setCreateProjectPath(p.path)}
              />
              <View style={{ paddingHorizontal: 14 }}>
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
              </View>
            </View>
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
              cwd={sessionRead?.phase === "ready" ? sessionRead.cwd : undefined}
              sessionId={sessionId}
              model={selectedModel}
              draftLocked={
                sessionRead?.phase !== "ready" || !!draft?.sending || !!draft?.deliveryUncertain
              }
              onModel={(choice, label) => {
                if (!sessionId) return;
                // The Desktop switches this same Session between native and CLI models.
                if (draft) {
                  const row = sessionModelRow(app.workSessionRead, sessionId);
                  const next = modelChoice(choice, label);
                  draft.model =
                    next && next.kind !== "turn" && row
                      ? { ...next, base: sessionRowModel(row) }
                      : next;
                }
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
                  onExternal={openExternal}
                />
              ) : (
                <ReadStatus text={t("loadingDisplayPreferences")} busy />
              )}
            </>
          ) : sheet === "terminal" || sheet === "panelCli" ? (
            (draftTarget?.projectId || sheet === "panelCli") && !currentProject ? (
              <ReadStatus text={t("terminalProjectUnavailable")} />
            ) : (
              <NativeTerminal
                panelCli={sheet === "panelCli"}
                key={JSON.stringify([
                  sheet,
                  panelSessionId,
                  currentProject?.id,
                  currentProject?.path,
                ])}
                channel={app.terminal}
                online={app.status === "online"}
                project={currentProject}
                projects={app.projects}
              />
            )
          ) : sheet === "files" ? (
            panelCwd && app.status === "online" ? (
              <ProjectFiles
                key={JSON.stringify([owner, panelSessionId, panelCwd])}
                api={api}
                cwd={panelCwd}
              />
            ) : (
              <ReadStatus text={t("fileOffline")} />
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
              <Row icon="sidebar" title={t("sessionsProjects")} onPress={openPicker} />
              <Row
                title={t("loadLatest")}
                icon="refresh-cw"
                disabled={
                  app.status !== "online" || app.loading.sessionHistory || app.historyLoadingEarlier
                }
                onPress={() => {
                  setSheet(null);
                  latestMessage.current?.();
                  app.reloadHistory?.();
                }}
              />
              {app.subagents && !app.subagents.view && panelSessionId && (
                <Row
                  title={t("subagent")}
                  icon="users"
                  disabled={app.status !== "online"}
                  onPress={() => {
                    setSheet(null);
                    app.subagents?.open(panelSessionId);
                  }}
                />
              )}
              <Row
                title={t("settingsTab")}
                icon="settings"
                onPress={() => {
                  setSheet(null);
                  setSettingsSection(null);
                  selectTab("settings");
                }}
              />
              <Text style={[ui.muted, { marginTop: 6 }]}>{t("homeTools")}</Text>
              {panelCwd && (
                <Row
                  icon="download"
                  title={t("projectFiles")}
                  detail={t("downloadHint")}
                  onPress={() => openDotPage("files")}
                />
              )}
              {currentProject?.id && (
                <Row
                  icon="command"
                  title={t("panelCli")}
                  detail={t("panelCliHint")}
                  onPress={() => openDotPage("panelCli")}
                />
              )}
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
  return (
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
  projectName,
  botChat,
  preparingBot,
  onBack,
  onDot,
  quick,
}: {
  app: RemoteApp;
  deviceName: string;
  title: string;
  place: Place;
  onSwitch: () => void;
  onPicker: () => void;
  onBack?: () => void;
  projectName?: string;
  botChat?: import("@codeshell/web/lib/botChats").BotChat;
  preparingBot?: boolean;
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
            accessibilityLabel={onBack ? t("back") : t("sessionsProjects")}
            onPress={onBack ?? onPicker}
            style={styles.headerIcon}
          >
            <Feather name={onBack ? "chevron-left" : "sidebar"} size={23} color={colors.text} />
          </Pressable>
        ) : (
          <View style={styles.headerIcon} />
        )}
        {place === "computer" ? (
          <Pressable
            accessibilityRole="button"
            onPress={app.status === "offline" ? app.reconnectNow : onSwitch}
            accessibilityLabel={title + "，" + deviceName + "，" + t(STATUS_LABEL[app.status])}
            style={styles.headerCaption}
          >
            <Text style={styles.headerTitle} numberOfLines={1}>
              {title}
            </Text>
            <View style={[ui.row, { maxWidth: "100%" }]}>
              <View style={[styles.dot, { backgroundColor: online ? colors.ok : colors.warn }]} />
              <Text style={[ui.muted, { flexShrink: 1 }]} numberOfLines={1}>
                {online
                  ? botChat
                    ? [
                        botChat.leadOnly
                          ? t("botTeam")
                          : botChat.kind === "group"
                            ? botChat.people.length >= 2 &&
                              !app.bots?.legacyGroup &&
                              !app.bots?.loadingGroup
                              ? t("botMembers", { count: botChat.people.length })
                              : t("botGroup")
                            : botChat.parentGroup?.title || t("botDirect"),
                        projectName,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : [preparingBot ? t("openingSession") : deviceName, projectName]
                        .filter(Boolean)
                        .join(" · ")
                  : t(STATUS_LABEL[app.status])}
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
            accessibilityLabel={t("homeOptions")}
            style={styles.headerIcon}
            onPress={onDot}
          >
            <Feather name="more-horizontal" size={22} color={colors.text} />
          </Pressable>
        ) : null}
        {!onDot && preparingBot && <View style={styles.headerIcon} />}
        {!onDot && !preparingBot && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("switchWorkspace")}
            onPress={onSwitch}
            style={styles.headerIcon}
          >
            <Feather name="repeat" size={20} color={colors.text} />
          </Pressable>
        )}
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

// A slow external open should not push every row down and back up.
function OpeningSessionNotice() {
  const { t } = usePhoneLanguage();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 200);
    return () => clearTimeout(timer);
  }, []);
  return visible ? (
    <View pointerEvents="none" style={styles.openingNotice}>
      <ReadStatus busy text={t("openingSession")} />
    </View>
  ) : null;
}

function ChatView({
  pendingBot,
  retryCreation,
  onOpenBot,
  api,
  latest,
  app,
  sessionId,
  draftKey,
  composer,
  refreshDraft,
  bottomInset,
  onFork,
  onNewNativeSession,
  onSettings,
  onPlugins,
  onGoal,
}: {
  app: RemoteApp;
  api: WorkbenchApi;
  sessionId: string | undefined;
  draftKey?: string;
  pendingBot: boolean;
  retryCreation?: () => void;
  onOpenBot: (id: string) => void;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  bottomInset: number;
  onFork: (id: string) => void;
  onNewNativeSession: (model?: PhoneModelChoice) => void;
  onSettings: () => void;
  onPlugins: () => void;
  onGoal: () => void;
  latest: ShowLatest;
}) {
  const read = app.workSessionRead;
  const selectedRead =
    sessionId && read?.selection?.sessionId === sessionId ? read.selection : undefined;
  const bots = app.bots;
  const bot = bots?.current;
  const mentions =
    bot && !bots.blocked ? chatMentions(bot, composer.text, bots.unavailable) : undefined;
  const compact = !!bot || !!bots?.awaiting;
  // Only enrich selectable connections after a session-scoped catalog read.
  // Never guess a project for an unassigned session or use a stale settings snapshot.
  const configuration = useHostConfiguration(
    api,
    selectedRead?.cwd,
    !!sessionId &&
      !compact &&
      app.status === "online" &&
      selectedRead?.phase === "ready" &&
      !!selectedRead.cwd &&
      !!app.nativeModelSelection &&
      app.nativeModelCatalog?.sessionId === sessionId &&
      app.nativeModelCatalog.connections.length > 0,
  );
  // Run state comes from the Session's structured status, never from text.
  const running = workRunning(selectedRead);
  const { t } = usePhoneLanguage();
  const replacement = app.emptySessionReplacement;
  const replacing =
    !!sessionId && replacement?.fromSessionId === sessionId && replacement.status !== "complete";
  const writer = read.writer?.sessionId === sessionId ? read.writer : undefined;
  const online = !writer && !replacing && app.status === "online" && workWritable(selectedRead);
  const approvals = app.approvals.filter(
    (a) =>
      !a.roomId &&
      (!a.sessionId ||
        a.sessionId === sessionId ||
        (a.relayedBy?.sessionId === sessionId && relayMember(bot, a.sessionId))),
  );

  const { inputs, send } = useSessionDelivery({
    app,
    sessionId,
    selection: selectedRead,
    composer,
    refreshDraft,
    online,
    draftKey,
    latest,
  });

  if (!sessionId) {
    return (
      <KeyboardAvoidingBox style={{ flex: 1, justifyContent: "flex-end" }}>
        {retryCreation && (
          <Row
            title={t("recreateSession")}
            disabled={app.status !== "online"}
            onPress={retryCreation}
          />
        )}
        <PhoneComposer
          key="composer"
          compact={pendingBot}
          waitingForRecipient={pendingBot}
          maxUploadBytes={app.largeUploads?.maxBytes}
          draft={composer}
          online={app.status === "online" && !retryCreation}
          onChange={refreshDraft}
          bottomInset={bottomInset}
          onSend={() => composer.send(app.sendChat, undefined, refreshDraft, app.permissionMode)}
          onStop={app.stopRun}
          canStop={false}
          placeholder={t(
            pendingBot ? (bot?.leadOnly ? "botLeadMessage" : "botMessage") : "messageCodeshell",
          )}
        />
      </KeyboardAvoidingBox>
    );
  }
  return (
    <KeyboardAvoidingBox style={{ flex: 1 }}>
      {bot && <BotTaskBar chat={bot} open={onOpenBot} />}
      {app.chat.goal ? (
        <Text style={styles.goal} numberOfLines={2}>
          🎯 {app.chat.goal.replace(/^◎ /, "")}
        </Text>
      ) : null}
      {bot && selectedRead?.phase === "fresh" && !composer.sending ? (
        <BotWelcome chat={bot} />
      ) : (
        <BotContext.Provider value={bots?.transcript}>
          <WorkSessionTranscript
            key={sessionId}
            read={read}
            selection={selectedRead}
            inputs={inputs}
            latest={latest}
            openSubagent={
              app.subagents ? (item) => app.subagents?.open(sessionId, item.itemId) : undefined
            }
          />
        </BotContext.Provider>
      )}
      {app.goalConsent?.sessionId === sessionId && app.replyGoalConsent && (
        <GoalConsentCard
          consent={app.goalConsent}
          disabled={!online}
          reply={app.replyGoalConsent}
        />
      )}
      {approvals.length > 0 && (
        <ScrollView
          style={{ maxHeight: approvals.some((a) => a.relayedBy) ? "62%" : "42%", flexGrow: 0 }}
          keyboardShouldPersistTaps="handled"
        >
          {approvals.map((approval) => (
            <Fragment
              key={JSON.stringify([approval.sessionId, approval.requestId, approval.generation])}
            >
              {approval.relayedBy && bot && (
                <BotRelayHeader chat={bot} sessionId={approval.sessionId} />
              )}
              <ApprovalCard
                approval={approval}
                relayDrafts={app.relayDrafts}
                online={online}
                keepWaiting={app.keepWaitingApproval}
                rememberScope={!approval.relayedBy}
                respond={app.respondApproval}
              />
            </Fragment>
          ))}
        </ScrollView>
      )}
      <SessionTurnQueue
        app={app}
        sessionId={sessionId}
        copy={(text) => {
          if (
            !composer.empty ||
            composer.locked ||
            composer.sending ||
            composer.goalInput ||
            composer.command ||
            composer.deliveryUncertain
          )
            return false;
          composer.edit(text);
          refreshDraft();
          return true;
        }}
      />
      {writer && (
        <WorkWriterNotice
          writer={writer}
          onFork={onFork}
          disabled={running || replacing || app.status !== "online" || !selectedRead?.bound}
        />
      )}
      {replacing && replacement.status === "failed" && (
        <Row
          title={t("recreateSession")}
          detail={replacement.unconfirmed && t("recreateMayRepeat")}
          disabled={app.status !== "online"}
          onPress={() => app.retryEmptySessionReplacement?.()}
        />
      )}
      {bots?.draftIssue && (
        <Row
          icon="refresh-cw"
          title={t(
            bots.draftIssue === "retry"
              ? "botDraftRetry"
              : bots.draft?.start.kind === "direct"
                ? "botDirectChanged"
                : "botDraftChanged",
          )}
          detail={t("botDraftRefresh")}
          onPress={bots.refresh}
        />
      )}
      {bot && bots.legacyGroup && <Row title={t("retryRead")} onPress={bots.refresh} />}
      <PhoneComposer
        key="composer"
        compact={compact}
        members={mentions}
        inputWarning={
          mentions?.ambiguous
            ? t("botAmbiguous")
            : mentions?.missing
              ? t("botUnavailable")
              : undefined
        }
        maxUploadBytes={app.largeUploads?.maxBytes}
        commands={
          !compact && app.composerCatalog?.commands && composer.model?.kind !== "external"
            ? { target: app.composerCatalog.target, commands: app.composerCatalog.commands }
            : undefined
        }
        target={workWritable(selectedRead) ? { id: sessionId, kind: "work" } : undefined}
        controls={
          mentions && bots ? (
            <BotMentions
              key={sessionId}
              bots={bots}
              choice={mentions}
              disabled={composer.locked || composer.sending || composer.deliveryUncertain}
              change={(text) => {
                composer.edit(text);
                refreshDraft();
              }}
            />
          ) : compact ? null : (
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
          )
        }
        draft={composer}
        goal={
          !compact &&
          online &&
          workWritable(selectedRead) &&
          app.composerCatalog?.target.id === sessionId
            ? app.composerCatalog.goalInput
            : undefined
        }
        onGoal={compact ? undefined : onGoal}
        onPlugins={compact ? undefined : onPlugins}
        online={
          (online && !bots?.blocked) ||
          (!writer && !replacing && composer.deliveryUncertain && app.status === "online")
        }
        onChange={refreshDraft}
        bottomInset={bottomInset}
        onSend={() => send()}
        onGuide={!compact && app.guideRunId ? () => send(app.guideRunId) : undefined}
        onStop={app.stopRun}
        canStop={running && app.status === "online"}
        placeholder={t(
          app.status !== "online"
            ? "sendAfterReconnect"
            : bot?.leadOnly
              ? "botLeadMessage"
              : compact
                ? "botMessage"
                : "messageCodeshell",
        )}
      />
    </KeyboardAvoidingBox>
  );
}

const styles = StyleSheet.create({
  sectionTitle: { fontSize: 28, color: colors.text, fontWeight: "700" },
  tabs: {
    ...ui.row,
    backgroundColor: colors.panel,
    paddingTop: 2,
    paddingHorizontal: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  tabMark: { alignItems: "center", gap: 2, maxWidth: "100%" },
  tabIcon: {
    width: 46,
    height: 26,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  tab: { flex: 1, alignItems: "center", justifyContent: "center", minHeight: 48 },
  tabText: { fontSize: 12, fontWeight: "600", color: colors.muted },
  center: { alignItems: "center", justifyContent: "center", paddingHorizontal: 28 },
  centerText: { textAlign: "center", marginVertical: 20, lineHeight: 20 },
  openingNotice: {
    position: "absolute",
    alignSelf: "center",
    width: "75%",
    maxWidth: 320,
    bottom: 74,
    borderRadius: 12,
    backgroundColor: colors.panelAlt,
    zIndex: 1,
  },
  roomHeader: { ...ui.row, gap: 2, paddingHorizontal: 6, paddingBottom: 4 },
  header: {
    backgroundColor: colors.bg,
    paddingHorizontal: 8,
    paddingTop: 2,
    paddingBottom: 4,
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
