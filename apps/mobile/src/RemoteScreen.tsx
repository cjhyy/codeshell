import { MobilePushSettings, useNotificationOpen } from "./MobilePushSettings";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CurrentComputer } from "./direct-computer-list";
import { updateRecentComputer } from "./recent-computers";
import { type HostTarget } from "./host-target";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRemoteApp, type RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { MobileProjectMeta, MobileSessionMeta } from "@cjhyy/code-shell-core";
import { projectForCwd } from "@codeshell/web/lib/format";
import { remotePlatform } from "@codeshell/web/lib/platform";
import { HostHome, Row, ProjectList, useTerminalList } from "./HostHome";
import { EdgeBack } from "./EdgeBack";
import { MimiSettings } from "./MimiSettings";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { Catalog } from "./WorkspaceTools";
import { MimiWorkspace } from "./MimiWorkspace";
import { workbenchApi } from "./workbench-api";
import { PanelsTool } from "./PanelsTool";
import { NativeTerminal } from "./NativeTerminal";
import { ChatItemView, transcriptRows, type TranscriptRow } from "./ChatItemView";
import { AccountScreen } from "./AccountScreen";
import { ChatSettings, modelRoute, NATIVE_PREFIX } from "./ChatSettings";
import { SettingsPanel, type SettingsSection, type SettingsTarget } from "./SettingsPanel";
import { SubagentScreen } from "./SubagentScreen";
import { ApprovalCard } from "./ApprovalCard";
import { formatSessionActivity } from "./session-activity";
import { MobileMessageDraft } from "./message-draft";
import { pickImages } from "./image-attachments";
import { colors, ui } from "./theme";

const STATUS_LABEL: Record<RemoteApp["status"], string> = {
  connecting: "连接中…",
  authenticating: "验证中…",
  unpaired: "未配对",
  online: "已连接",
  offline: "已断开，正在重连…",
};

function projectName(cwd: string | null | undefined): string {
  if (!cwd) return "无项目";
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
}

type Place = "computer" | "cloud";
type WorkbenchTab = "chat" | "mimi" | "settings";

const EXTERNAL_MODEL = /^(codex|claude-code)\//;

/** CodeShell sessions whose current model route uses a CLI provider. */
function usesCliProvider(session?: MobileSessionMeta) {
  return (
    session?.provider === "codex" ||
    session?.provider === "claude-code" ||
    (!session?.provider && EXTERNAL_MODEL.test(session?.model ?? ""))
  );
}

type DotPage = "dot" | "panels" | "terminal";
type Sheet =
  | "sessions"
  | "projects"
  | "skills"
  | "plugins"
  | "chat-settings"
  | { page: DotPage; sessionId: string };

type Page = { kind: "home" | "sessions" | "projects" } | { kind: "project"; key: string };

export function RemoteScreen({
  target,
  onSwitchHost,
  onConnectionChange,
  onDisconnect,
}: {
  target: HostTarget;
  onSwitchHost: (current?: { release: () => Promise<boolean> }) => void;
  onConnectionChange: (computer: CurrentComputer) => void;
  onDisconnect: (reason?: string) => void;
}) {
  const [tab, setTab] = useState<WorkbenchTab>("chat");
  const app = useRemoteApp({ externalCliSessions: false, externalRoomApprovals: tab === "mimi" });
  useNotificationOpen(app.reauthenticate ?? app.reconnectNow);
  const relay = !!(target.relay || target.accountRelay);
  const insets = useSafeAreaInsets();
  const [selection, setSelection] = useState<{ id?: string; creationFailures: number }>();
  const chatList = useRef<FlatList<TranscriptRow>>(null);
  const drafts = useRef(new Map<string, MobileMessageDraft>());
  const [, refreshDraft] = useReducer((revision: number) => revision + 1, 0);
  const [page, setPage] = useState<Page>({ kind: "home" });
  const tabHistory = useRef<WorkbenchTab[]>([]);
  const sessionOrigin = useRef<WorkbenchTab>("chat");
  const [mimiTab, setMimiTab] = useState<"activity" | "chat">("activity");
  const selectTab = (next: WorkbenchTab) => {
    if (next === tab) return;
    tabHistory.current = [
      ...tabHistory.current.filter((item) => item !== next && item !== tab),
      tab,
    ];
    setTab(next);
  };
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget | null>(null);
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
  const [requestedSheet, setSheet] = useState<Sheet | null>(null);
  // Per-session model choice for the next message; "" keeps the session's model.
  const pendingModel = useRef<{ choice: string; label: string; text: string }>(undefined);
  const [models, setModels] = useState<Record<string, { choice: string; label: string }>>({});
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
    if (!relay && app.status === "online")
      void updateRecentComputer(origin, deviceName, environmentId).catch(() => {});
  }, [origin, deviceName, environmentId, relay, app.status, onConnectionChange]);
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
  const sessionId = selection?.id ?? app.activeSessionId;
  const draft = sessionId ? drafts.current.get(sessionId) : undefined;

  useEffect(() => {
    if (!selection) return;
    if (
      (selection.id && app.activeSessionId !== selection.id) ||
      (!selection.id && (app.sessionCreationFailures ?? 0) !== selection.creationFailures)
    ) {
      // A failed switch must not hand its model and draft to a later new chat.
      if (!selection.id) pendingModel.current = undefined;
      setSelection(undefined);
    } else if (!selection.id && app.activeSessionId) {
      setSelection({ ...selection, id: app.activeSessionId });
    }
    if (sessionId && !drafts.current.has(sessionId)) {
      const next = new MobileMessageDraft();
      const carried = pendingModel.current;
      if (carried && selection && !selection.id) {
        // The native session created by a model switch inherits the draft.
        pendingModel.current = undefined;
        next.edit(carried.text);
        setModels((current) => ({
          ...current,
          [sessionId]: { choice: carried.choice, label: carried.label },
        }));
      }
      drafts.current.set(sessionId, next);
      refreshDraft();
    }
  }, [selection, sessionId, app.activeSessionId, app.sessionCreationFailures]);

  const selectedTitle = app.sessions.find((s) => s.id === selection?.id)?.title ?? app.chat.title;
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
      setSettingsSection(null);
      return true;
    }
    if (tab === "mimi" && mimiTab === "chat") {
      setMimiTab("activity");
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
    mimiTab,
    selection,
    page.kind,
    app.refreshSessions,
    app.subagents,
  ]);

  useEffect(() => {
    const listener = BackHandler.addEventListener("hardwareBackPress", back);
    return () => listener.remove();
  }, [back]);

  const openSession = (id?: string, target?: MobileProjectMeta) => {
    if (app.status !== "online") return;
    const opened = id
      ? id === app.activeSessionId || app.selectSession(id)
      : app.newSession(
          target?.id ? { projectId: target.id } : (target?.path ?? { projectId: null }),
        );
    if (opened) {
      if (id && id === app.activeSessionId && !app.loading.sessionHistory) app.reloadHistory?.();
      sessionOrigin.current = tab;
      setSettingsTarget(null);
      setPlace("computer");
      setTab("chat");
      setSelection({ id, creationFailures: app.sessionCreationFailures ?? 0 });
    }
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
    setCloudOpened(false);
    onSwitchHost({
      release: async () => !relay || (await app.logout()) !== false,
    });
  };
  const picker =
    sheet === "sessions" || sheet === "projects" || sheet === "plugins" || sheet === "skills";
  const currentProject = selection
    ? projectForCwd(
        app.sessions.find((s) => s.id === sessionId)?.cwd ?? app.activeCwd,
        app.projects,
      )
    : project;
  const currentCwd = currentProject?.path ?? app.activeCwd ?? undefined;
  const targetScope: SettingsTarget =
    settingsTarget ??
    (currentCwd || relay ? { kind: "project", cwd: currentCwd } : { kind: "global" });
  const panelCwd = selection
    ? (app.activeCwd ?? app.sessions.find((s) => s.id === selection.id)?.cwd ?? undefined)
    : currentProject?.path;
  const openPicker = () => {
    app.refreshSessions([]);
    setSheet("sessions");
  };
  const closeSheet = () => {
    if (picker && project)
      app.refreshSessions([project.path, ...(project.roots ?? []).map((root) => root.path)]);
    setSheet(null);
  };
  const leaveChat = () => {
    app.subagents?.close();
    setSelection(undefined);
    setSheet(null);
  };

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
        <Pressable
          accessibilityRole="button"
          style={ui.ghostButton}
          onPress={() => setPlace("cloud")}
        >
          <Text style={ui.ghostText}>打开云端工作区</Text>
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
        <Pressable
          accessibilityRole="button"
          style={ui.ghostButton}
          onPress={() => setPlace("cloud")}
        >
          <Text style={ui.ghostText}>打开云端工作区</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[ui.screen, { paddingTop: insets.top }]}>
      <View style={{ flex: 1, width: "100%", maxWidth: 1100, alignSelf: "center" }}>
        <MobilePushSettings
          push={app.mobilePush}
          online={app.status === "online"}
          visible={place === "computer" && tab === "settings" && !settingsSection}
          origin={origin}
        />
        {disconnectError ? (
          <Text accessibilityRole="alert" style={styles.notice}>
            {disconnectError}
          </Text>
        ) : null}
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
                    ? project?.name || "项目"
                    : view === "projects"
                      ? "项目"
                      : "会话"
          }
          place={place}
          onPlace={setPlace}
          onPicker={openPicker}
          onDot={panelSessionId ? () => openDotPage("dot") : undefined}
        />
        {cloudOpened ? (
          <View style={{ flex: 1, display: place === "cloud" ? "flex" : "none" }}>
            <AccountScreen cloud onBack={() => setPlace("computer")} />
          </View>
        ) : null}
        <View style={{ flex: 1, display: place === "computer" ? "flex" : "none" }}>
          {app.notice ? <Text style={styles.notice}>{app.notice}</Text> : null}
          <View style={{ flex: 1, display: tab === "mimi" ? "flex" : "none" }}>
            <MimiWorkspace
              tab={mimiTab}
              onTab={setMimiTab}
              onSettings={relay ? undefined : () => setMimiSettings(true)}
              api={api}
              onOpen={openSession}
              visible={mimiVisible}
              app={app}
            />
          </View>
          {tab === "chat" && view !== "home" && (
            <View style={[ui.row, { justifyContent: "space-between" }]}>
              <Pressable
                accessibilityRole="button"
                style={{ paddingHorizontal: 16, paddingVertical: 8, alignSelf: "flex-start" }}
                onPress={back}
              >
                <Text style={ui.muted}>
                  ‹{" "}
                  {view === "project"
                    ? "项目列表"
                    : view === "chat" && project
                      ? project.name
                      : "会话工作台"}
                </Text>
              </Pressable>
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
              onOpenSession={openSession}
              onOpenProject={openProject}
              onProjects={() => setPage({ kind: "projects" })}
            />
          ) : tab === "settings" ? (
            <SettingsPanel
              onMimiSettings={() => setMimiSettings(true)}
              key={targetScope.kind === "global" ? "global" : "project-" + (targetScope.cwd ?? "")}
              target={targetScope}
              onTarget={setSettingsTarget}
              section={settingsSection}
              onSection={setSettingsSection}
              app={app}
              api={api}
              deviceName={deviceName}
              origin={origin}
              relay={relay}
              onSwitchComputer={() => void chooseComputer()}
              onLogout={() => void logout()}
            />
          ) : view === "projects" ? (
            <ProjectList
              projects={app.projects}
              online={app.status === "online"}
              onOpen={openProject}
            />
          ) : view === "sessions" || view === "project" ? (
            <SessionList
              app={app}
              project={project}
              scoped={view === "project"}
              onOpen={(id) => openSession(id, project)}
            />
          ) : app.subagents?.view?.kind === "session" ? (
            <SubagentScreen
              agents={app.subagents}
              view={app.subagents.view}
              parentItems={app.chat.items}
              activeSessionId={app.activeSessionId}
              online={app.status === "online"}
            />
          ) : sessionId && sessionId === app.activeSessionId && draft ? (
            <ChatView
              list={chatList}
              key={sessionId}
              app={app}
              sessionId={sessionId}
              composer={draft}
              refreshDraft={refreshDraft}
              bottomInset={0}
              model={models[sessionId]?.choice ?? ""}
              modelName={models[sessionId]?.label}
              onSettings={() => setSheet("chat-settings")}
            />
          ) : (
            <ActivityIndicator accessibilityLabel="正在打开会话" color={colors.muted} />
          )}
        </View>
      </View>
      <View style={[styles.tabs, { paddingBottom: Math.max(6, insets.bottom) }]}>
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
              setPlace("computer");
              selectTab(item.kind);
              if (item.kind === "settings") setSettingsSection(null);
            }}
          >
            <Feather
              name={item.icon}
              size={21}
              color={place === "computer" && tab === item.kind ? colors.accent : colors.muted}
            />
            <Text
              style={{
                fontSize: 11,
                fontWeight: "500",
                color: place === "computer" && tab === item.kind ? colors.accent : colors.muted,
              }}
            >
              {item.label}
            </Text>
          </Pressable>
        ))}
      </View>
      {sheet && (
        <WorkbenchSheet
          title={
            sheet === "chat-settings"
              ? "对话设置"
              : picker
                ? "会话与能力"
                : sheet === "dot"
                  ? "Dot"
                  : sheet === "panels"
                    ? "面板"
                    : "终端"
          }
          subtitle={[deviceName, dotSheet ? selectedTitle || "未命名会话" : currentProject?.name]
            .filter(Boolean)
            .join(" · ")}
          side={picker ? "left" : sheet === "dot" || sheet === "chat-settings" ? "right" : "full"}
          onClose={closeSheet}
          onBack={
            !picker && sheet !== "dot" && sheet !== "chat-settings"
              ? () => openDotPage("dot")
              : undefined
          }
        >
          {sheet === "chat-settings" ? (
            <ChatSettings
              app={app}
              api={api}
              cwd={currentProject?.path}
              sessionId={sessionId}
              model={(sessionId && models[sessionId]?.choice) || ""}
              onModel={(choice, label) => {
                if (!sessionId) return;
                const session = app.sessions.find((item) => item.id === sessionId);
                const previous = models[sessionId]?.choice ?? "";
                // "" on a CLI session keeps that CLI model; only a native pick leaves it.
                // A native session that already ran on a CLI override leaves it for "" too.
                const leavesCli = usesCliProvider(session)
                  ? choice.startsWith(NATIVE_PREFIX)
                  : EXTERNAL_MODEL.test(previous) &&
                    app.chat.items.length > 0 &&
                    (!choice || choice.startsWith(NATIVE_PREFIX));
                if (leavesCli) {
                  // Leaving Codex / Claude Code needs an explicit native
                  // session; the CLI session is never silently reused.
                  // The old draft stays too, in case the new session cannot be created.
                  pendingModel.current = { choice, label, text: draft?.text ?? "" };
                  setSheet(null);
                  openSession(undefined, currentProject);
                  return;
                }
                setModels((current) => ({ ...current, [sessionId]: { choice, label } }));
              }}
            />
          ) : picker ? (
            <>
              <View style={styles.segments}>
                {(["sessions", "projects", "plugins", "skills"] as const).map((tab, i) => (
                  <Pressable
                    key={tab}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: sheet === tab }}
                    style={[styles.segment, sheet === tab && { backgroundColor: colors.panelAlt }]}
                    onPress={() => setSheet(tab)}
                  >
                    <Text style={sheet === tab ? ui.text : ui.muted}>
                      {["会话", "项目", "插件", "Skill"][i]}
                    </Text>
                  </Pressable>
                ))}
              </View>
              {sheet === "plugins" || sheet === "skills" ? (
                <Catalog
                  key={sheet}
                  api={api}
                  kind={sheet}
                  cwd={currentProject?.path ?? app.activeCwd ?? undefined}
                  onManage={() => {
                    setSettingsTarget({ kind: "project", cwd: currentCwd });
                    setSettingsSection(sheet);
                    closeSheet();
                    setPlace("computer");
                    selectTab("settings");
                  }}
                />
              ) : sheet === "projects" ? (
                <ProjectList
                  projects={app.projects}
                  online={app.status === "online"}
                  onOpen={(item) => {
                    leaveChat();
                    openProject(item);
                  }}
                />
              ) : (
                <SessionList
                  app={app}
                  openSessionId={panelSessionId}
                  scoped={false}
                  compact
                  onOpen={(id) => {
                    app.subagents?.close();
                    setSheet(null);
                    setPage({ kind: "sessions" });
                    openSession(id);
                  }}
                />
              )}
              <Pressable
                accessibilityRole="button"
                style={styles.switchHost}
                onPress={() => {
                  closeSheet();
                  void chooseComputer();
                }}
              >
                <Feather name="monitor" size={16} color={colors.muted} />
                <Text style={ui.muted}>切换电脑</Text>
              </Pressable>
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
                  modelTraceSource: request.modelTraceSource,
                  ...modelRoute(models[panelSessionId]?.choice),
                  permissionMode: app.permissionMode,
                });
                if (!accepted) throw new Error("未确认送达，请先在当前会话查看发送结果。");
              }}
            />
          ) : (
            <ScrollView contentContainerStyle={{ padding: 16, gap: 10 }}>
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

function Header({
  app,
  deviceName,
  title,
  place,
  onPlace,
  onPicker,
  onDot,
}: {
  app: RemoteApp;
  deviceName: string;
  title: string;
  place: Place;
  onPlace: (place: Place) => void;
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
            accessibilityLabel="会话、项目、插件和 Skill"
            onPress={onPicker}
            style={styles.headerIcon}
          >
            <Feather name="sidebar" size={21} color={colors.text} />
          </Pressable>
        ) : (
          <View style={styles.headerIcon} />
        )}
        <View accessibilityRole="tablist" style={styles.placeSwitch}>
          {(
            [
              { kind: "computer", label: "电脑", hint: "任务在所选电脑上执行" },
              { kind: "cloud", label: "云端", hint: "使用账号下的云端工作区" },
            ] as const
          ).map((item) => {
            const selected = place === item.kind;
            return (
              <Pressable
                key={item.kind}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                accessibilityLabel={item.label}
                accessibilityHint={item.hint}
                onPress={() => onPlace(item.kind)}
                style={[styles.placeOption, selected && styles.placeSelected]}
              >
                {item.kind === "computer" ? (
                  <View
                    style={[styles.dot, { backgroundColor: online ? colors.ok : colors.warn }]}
                  />
                ) : (
                  <Feather
                    name="cloud"
                    size={13}
                    color={selected ? colors.accentText : colors.muted}
                    style={{ marginRight: 5 }}
                  />
                )}
                <Text style={[styles.placeText, selected && { color: colors.accentText }]}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {onDot ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开 Dot"
            style={styles.headerIcon}
            onPress={onDot}
          >
            <Feather name="grid" size={21} color={colors.text} />
          </Pressable>
        ) : (
          <View style={styles.headerIcon} />
        )}
      </View>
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
            {" · "}
            {online ? deviceName : STATUS_LABEL[app.status]}
          </Text>
        </Pressable>
      ) : (
        <View style={styles.headerCaption}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            云端工作区
          </Text>
          <Text style={ui.muted} numberOfLines={1}>
            {" · 账号"}
          </Text>
        </View>
      )}
    </View>
  );
}

function SessionList({
  app,
  project,
  scoped,
  compact,
  openSessionId,
  onOpen,
}: {
  app: RemoteApp;
  project?: MobileProjectMeta;
  scoped: boolean;
  compact?: boolean;
  openSessionId?: string;
  onOpen: (id?: string) => void;
}) {
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase();
  const sessions = (
    scoped
      ? app.sessions.filter((s) => project && projectForCwd(s.cwd, app.projects) === project)
      : app.sessions
  ).filter(
    (s) =>
      !needle ||
      (s.title || "").toLowerCase().includes(needle) ||
      projectName(s.cwd).toLowerCase().includes(needle),
  );
  const canCreate = app.status === "online" && (!scoped || !!project);
  const renderItem = useCallback(
    ({ item }: { item: MobileSessionMeta }) => {
      const unread = app.unreadSessionIds.has(item.id);
      const selected = item.id === openSessionId;
      return (
        <Pressable
          accessibilityState={{ selected }}
          style={[styles.sessionRow, selected && { backgroundColor: colors.panelAlt }]}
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
              {projectName(item.cwd)}
              {item.model ? ` · ${item.model}` : ""}
            </Text>
            <Text style={ui.muted}>
              {formatSessionActivity(item.lastActivityAt, item.createdAt)}
            </Text>
          </View>
        </Pressable>
      );
    },
    [app.unreadSessionIds, openSessionId, app.status, onOpen],
  );

  return (
    <View style={{ flex: 1 }}>
      {!compact && !scoped && (
        <Text style={[styles.sectionTitle, { margin: 16, marginBottom: 0 }]}>历史</Text>
      )}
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
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={scoped ? "在此项目中新建会话" : "新对话"}
          style={[styles.newButton, !canCreate && { opacity: 0.5 }]}
          onPress={() => onOpen()}
          disabled={!canCreate}
        >
          <Feather name="edit-3" size={17} color={colors.accentText} />
        </Pressable>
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
  app,
  sessionId,
  composer,
  refreshDraft,
  bottomInset,
  model,
  modelName,
  onSettings,
}: {
  app: RemoteApp;
  sessionId: string;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  bottomInset: number;
  model: string;
  modelName?: string;
  onSettings: () => void;
  list: React.RefObject<FlatList<TranscriptRow> | null>;
}) {
  // Offset zero is the live tail, even before variable-height Markdown rows are measured.
  const rows = useMemo(() => transcriptRows(app.chat.items).reverse(), [app.chat.items]);
  const [showJump, setShowJump] = useState(false);
  const session = app.sessions.find((item) => item.id === sessionId);
  const modelLabel = !model ? session?.model || "默认模型" : modelName || model;
  const permissionLabel =
    app.permissionMode === "bypassPermissions"
      ? "全部放行"
      : app.permissionMode === "acceptEdits"
        ? "自动编辑"
        : "每次询问";
  const { text: draft, sending, images } = composer;
  const canSend = !composer.empty;
  const [imageError, setImageError] = useState("");
  const addImages = async () => {
    setImageError("");
    try {
      const picked = await pickImages(composer.images.length);
      if (picked.length) {
        composer.setImages([...composer.images, ...picked]);
        refreshDraft();
      }
    } catch (cause) {
      setImageError(cause instanceof Error ? cause.message : "无法添加图片。");
    }
  };
  const running = app.chat.run === "running" || app.chat.run === "waiting";
  const approvals = app.approvals.filter(
    (a) => !a.sessionId || !app.activeSessionId || a.sessionId === app.activeSessionId,
  );

  useEffect(() => {
    if (composer.reconcile(app, sessionId)) refreshDraft();
  }, [composer, app.chat, app.turnQueue, app.activeSessionId, sessionId, refreshDraft, sending]);

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    setShowJump(e.nativeEvent.contentOffset.y > 80);
  };
  const renderItem = useCallback(
    ({ item }: { item: TranscriptRow }) => (
      <ChatItemView item={item} load={app.loadHistoryDetail} />
    ),
    [app.loadHistoryDetail],
  );

  const send = () => {
    list.current?.scrollToOffset({ offset: 0, animated: false });
    return composer.send(app.sendChat, sessionId, refreshDraft, {
      ...modelRoute(model),
      permissionMode: app.permissionMode,
    });
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={0}
    >
      {app.chat.goal ? (
        <Text style={styles.goal} numberOfLines={2}>
          🎯 {app.chat.goal}
        </Text>
      ) : null}
      {app.loading.sessionHistory ? (
        <View style={[ui.row, styles.loading]}>
          <ActivityIndicator color={colors.muted} />
          <Text style={[ui.muted, { marginLeft: 8 }]}>正在载入会话…</Text>
        </View>
      ) : null}
      {app.outputHistoryFailed && !app.loading.sessionHistory && (
        <Text style={[ui.muted, styles.loading]} accessibilityRole="alert">
          未能同步最新消息，点「加载最新内容」可重试。
        </Text>
      )}
      <FlatList
        ref={list}
        inverted
        maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 80 }}
        style={{ flex: 1 }}
        data={rows}
        keyExtractor={(item) => item.id}
        renderItem={renderItem}
        contentContainerStyle={{ paddingTop: 8, paddingBottom: 12 }}
        onScroll={onScroll}
        scrollEventThrottle={64}
        ListFooterComponent={
          app.historyHasEarlier || app.historyEarlierError ? (
            <Pressable
              style={[ui.ghostButton, { margin: 12 }]}
              onPress={() => void app.loadEarlierHistory?.().catch(() => {})}
              disabled={
                app.historyLoadingEarlier || app.loading.sessionHistory || app.status !== "online"
              }
            >
              <Text style={ui.ghostText}>
                {app.historyLoadingEarlier
                  ? "载入中…"
                  : app.historyEarlierError
                    ? "载入失败，重试更早的消息"
                    : "载入更早的消息"}
              </Text>
            </Pressable>
          ) : undefined
        }
        ListEmptyComponent={
          app.loading.sessionHistory || app.outputHistoryFailed ? undefined : (
            <Text style={[ui.muted, styles.centerText]}>发一条消息开始</Text>
          )
        }
        keyboardDismissMode="interactive"
      />
      {showJump ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="回到最新消息"
          style={styles.jump}
          onPress={() => {
            list.current?.scrollToOffset({ offset: 0, animated: true });
          }}
        >
          <Feather name="arrow-down" size={15} color={colors.text} />
          <Text style={ui.ghostText}>回到最新</Text>
        </Pressable>
      ) : null}
      {approvals.map((approval) => (
        <ApprovalCard key={approval.requestId} approval={approval} respond={app.respondApproval} />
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
                  disabled={app.status !== "online"}
                  onPress={() => app.retryQueuedTurn?.(entry.id)}
                >
                  <Text style={ui.ghostText}>重新发送</Text>
                </Pressable>
              )}
            </View>
          ))}
      <View style={[styles.composer, { paddingBottom: Math.max(bottomInset, 8) }]}>
        <View style={styles.chips}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={"模型：" + modelLabel + "，打开对话设置"}
            style={styles.chip}
            onPress={onSettings}
          >
            <Feather name="cpu" size={13} color={colors.muted} />
            <Text style={styles.chipText} numberOfLines={1}>
              {modelLabel}
            </Text>
            <Feather name="chevron-down" size={13} color={colors.muted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={"权限：" + permissionLabel + "，打开对话设置"}
            style={[styles.chip, app.permissionMode === "bypassPermissions" && styles.chipDanger]}
            onPress={onSettings}
          >
            <Feather
              name="shield"
              size={13}
              color={app.permissionMode === "bypassPermissions" ? colors.err : colors.muted}
            />
            <Text
              style={[
                styles.chipText,
                app.permissionMode === "bypassPermissions" && { color: colors.err },
              ]}
              numberOfLines={1}
            >
              {permissionLabel}
            </Text>
          </Pressable>
        </View>
        {images.length || imageError ? (
          <ScrollView
            horizontal
            contentContainerStyle={styles.thumbs}
            keyboardShouldPersistTaps="handled"
          >
            {images.map((image) => (
              <View key={image.clientId}>
                <Image
                  source={{ uri: image.uri }}
                  style={styles.thumb}
                  accessibilityLabel="待发送的图片"
                />
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="移除图片"
                  hitSlop={6}
                  disabled={sending}
                  style={styles.thumbRemove}
                  onPress={() => {
                    composer.setImages(composer.images.filter((item) => item !== image));
                    refreshDraft();
                  }}
                >
                  <Feather name="x" size={12} color={colors.text} />
                </Pressable>
              </View>
            ))}
            {imageError ? (
              <Text style={[ui.muted, { color: colors.err, alignSelf: "center" }]}>
                {imageError}
              </Text>
            ) : null}
          </ScrollView>
        ) : null}
        <View style={styles.composerBox}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="添加图片"
            style={styles.attachButton}
            disabled={sending || images.length >= 4}
            onPress={() => void addImages()}
          >
            <Feather
              name="plus"
              size={20}
              color={images.length >= 4 ? colors.border : colors.muted}
            />
          </Pressable>
          <TextInput
            style={styles.composerInput}
            value={draft}
            onChangeText={(text) => {
              composer.edit(text);
              refreshDraft();
            }}
            placeholder={app.status === "online" ? "给 CodeShell 发消息" : "连接恢复后可发送"}
            placeholderTextColor={colors.muted}
            multiline
            accessibilityLabel="消息输入框"
          />
          {running && !canSend ? (
            <Pressable
              style={[styles.sendButton, { backgroundColor: colors.text }]}
              onPress={app.stopRun}
              accessibilityRole="button"
              accessibilityLabel="停止"
            >
              <View style={styles.stopGlyph} />
            </Pressable>
          ) : (
            <Pressable
              style={[
                styles.sendButton,
                (!canSend || app.status !== "online") && { backgroundColor: colors.panelAlt },
              ]}
              onPress={send}
              disabled={!canSend || app.status !== "online" || sending}
              accessibilityRole="button"
              accessibilityLabel="发送"
            >
              {sending ? (
                <ActivityIndicator size="small" color={colors.accentText} />
              ) : (
                <Feather
                  name="arrow-up"
                  size={18}
                  color={canSend && app.status === "online" ? colors.accentText : colors.muted}
                />
              )}
            </Pressable>
          )}
        </View>
      </View>
    </KeyboardAvoidingView>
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
  tab: { flex: 1, alignItems: "center", justifyContent: "center", gap: 2, minHeight: 44 },
  center: { alignItems: "center", justifyContent: "center", paddingHorizontal: 28 },
  centerText: { textAlign: "center", marginVertical: 20, lineHeight: 20 },
  header: {
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  headerBar: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  headerCaption: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 48,
    marginTop: 2,
  },
  headerTitle: { color: colors.text, fontSize: 13, fontWeight: "600", flexShrink: 1 },
  placeSwitch: {
    flexDirection: "row",
    padding: 3,
    borderRadius: 999,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  placeOption: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 32,
    minWidth: 76,
    justifyContent: "center",
    paddingHorizontal: 14,
    borderRadius: 999,
  },
  placeSelected: { backgroundColor: colors.accent },
  placeText: { color: colors.muted, fontSize: 14, fontWeight: "600" },
  segments: {
    flexDirection: "row",
    gap: 4,
    margin: 12,
    padding: 3,
    backgroundColor: colors.panel,
    borderRadius: 10,
  },
  segment: {
    flex: 1,
    minHeight: 40,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
  },
  switchHost: {
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
    padding: 16,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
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
    marginHorizontal: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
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
    height: 40,
    borderRadius: 12,
    backgroundColor: colors.panel,
  },
  searchInput: { flex: 1, color: colors.text, fontSize: 15, paddingVertical: 0 },
  newButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accent,
  },
  chips: { flexDirection: "row", gap: 6, paddingBottom: 6, paddingHorizontal: 2 },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: "60%",
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  chipDanger: { borderColor: colors.err },
  chipText: { color: colors.muted, fontSize: 12, fontWeight: "500", flexShrink: 1 },
  composer: {
    paddingHorizontal: 12,
    paddingTop: 6,
    backgroundColor: colors.bg,
  },
  composerBox: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    paddingLeft: 4,
    paddingRight: 6,
    paddingVertical: 6,
    borderRadius: 24,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  composerInput: {
    flex: 1,
    maxHeight: 140,
    minHeight: 36,
    paddingTop: 8,
    paddingBottom: 8,
    color: colors.text,
    fontSize: 16,
    lineHeight: 21,
  },
  sendButton: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accent,
  },
  attachButton: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  thumbs: { gap: 8, paddingTop: 6, paddingBottom: 8, paddingHorizontal: 6 },
  thumb: { width: 56, height: 56, borderRadius: 12, backgroundColor: colors.panel },
  thumbRemove: {
    position: "absolute",
    top: -4,
    right: -4,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.panelAlt,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  stopGlyph: { width: 12, height: 12, borderRadius: 2, backgroundColor: colors.bg },
  jump: {
    position: "absolute",
    alignSelf: "center",
    bottom: 110,
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: 14,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.panelAlt,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
});
