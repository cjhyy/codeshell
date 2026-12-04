import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { type HostTarget } from "./host-target";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  FlatList,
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
import { HostHome, Row, ProjectList, TerminalList, useTerminalList } from "./HostHome";
import { ChatItemView } from "./ChatItemView";
import { SubagentScreen } from "./SubagentScreen";
import { ApprovalCard } from "./ApprovalCard";
import { MobileMessageDraft } from "./message-draft";
import { colors, ui } from "./theme";

const STATUS_LABEL: Record<RemoteApp["status"], string> = {
  connecting: "连接中…",
  authenticating: "验证中…",
  unpaired: "未配对",
  online: "已连接",
  offline: "已断开，正在重连…",
};

function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function projectName(cwd: string | null | undefined): string {
  if (!cwd) return "无项目";
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
}

type Page =
  | { kind: "home" | "sessions" | "projects" | "terminals" | "more" }
  | { kind: "project"; key: string };

export function RemoteScreen({
  target,
  onSwitchHost,
  onDisconnect,
}: {
  target: HostTarget;
  onSwitchHost: () => void;
  onDisconnect: (reason?: string) => void;
}) {
  const app = useRemoteApp();
  const insets = useSafeAreaInsets();
  const [selection, setSelection] = useState<{ id?: string; creationFailures: number }>();
  const drafts = useRef(new Map<string, MobileMessageDraft>());
  const [, refreshDraft] = useReducer((revision: number) => revision + 1, 0);
  const [page, setPage] = useState<Page>({ kind: "home" });
  const { origin } = target;
  const environmentId = target.relay?.environmentId ?? app.hostIdentity?.environmentId;
  const deviceName = target.relay?.name ?? app.hostIdentity?.name ?? new URL(origin).host;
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
  const terminals = useTerminalList(app.terminal, app.status);
  const project =
    page.kind === "project" ? app.projects.find((p) => (p.id ?? p.path) === page.key) : undefined;
  const view = selection ? "chat" : page.kind;
  const sessionId = selection?.id ?? app.activeSessionId;
  const draft = sessionId ? drafts.current.get(sessionId) : undefined;

  useEffect(() => {
    if (!selection) return;
    if (
      (selection.id && app.activeSessionId !== selection.id) ||
      (!selection.id && (app.sessionCreationFailures ?? 0) !== selection.creationFailures)
    ) {
      setSelection(undefined);
    } else if (!selection.id && app.activeSessionId) {
      setSelection({ ...selection, id: app.activeSessionId });
    }
    if (sessionId && !drafts.current.has(sessionId)) {
      drafts.current.set(sessionId, new MobileMessageDraft());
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
    if (selection) {
      app.subagents?.close();
      setSelection(undefined);
    } else if (page.kind === "home") return false;
    else if (page.kind === "project") {
      setPage({ kind: "projects" });
      app.refreshSessions([]);
    } else if (page.kind === "terminals") setPage({ kind: "more" });
    else setPage({ kind: "home" });
    return true;
  }, [selection, page.kind, app.refreshSessions, app.subagents]);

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
    if (opened) setSelection({ id, creationFailures: app.sessionCreationFailures ?? 0 });
  };

  const openProject = (item: MobileProjectMeta) => {
    if (app.status !== "online") return;
    app.refreshSessions([item.path, ...(item.roots ?? []).map((root) => root.path)]);
    setPage({ kind: "project", key: item.id ?? item.path });
  };

  useEffect(() => {
    if (app.status === "online" && view !== "home") app.refreshSessions();
    // Mirrors the web client: pull the catalog whenever the socket comes online.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.status]);

  useEffect(() => {
    if (view !== "home" || app.status !== "online") return;
    const refresh = () => {
      if (AppState.currentState !== "background" && AppState.currentState !== "inactive")
        app.refreshSessions([]);
    };
    refresh();
    const timer = setInterval(refresh, 15000);
    return () => clearInterval(timer);
  }, [view, app.status, app.refreshSessions]);
  const leaving = useRef(false);
  const [endingRelay, setEndingRelay] = useState(false);
  const logout = async () => {
    if (leaving.current) return;
    leaving.current = true;
    if (target.relay) setEndingRelay(true);
    try {
      if ((await app.logout()) !== false) onDisconnect();
    } finally {
      leaving.current = false;
      setEndingRelay(false);
    }
  };
  const chooseComputer = target.relay ? logout : onSwitchHost;

  if (target.relay && (app.accountAccessRequired || app.status === "unpaired")) {
    return (
      <View style={[ui.screen, styles.center]}>
        <Text style={ui.title}>请重新验证这台电脑</Text>
        <Text style={[ui.muted, styles.centerText]}>
          {endingRelay ? "正在结束授权…" : app.logoutError || deviceName + " 的授权已结束。"}
        </Text>
        <Pressable
          style={ui.button}
          disabled={endingRelay}
          onPress={app.logoutError ? logout : onSwitchHost}
        >
          <Text style={ui.buttonText}>{app.logoutError ? "重试退出" : "返回我的电脑"}</Text>
        </Pressable>
      </View>
    );
  }
  if (app.status === "unpaired") {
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
      </View>
    );
  }

  return (
    <View style={[ui.screen, { paddingTop: insets.top }]}>
      <Header
        app={app}
        deviceName={deviceName}
        view={view}
        projectName={project?.name}
        onBack={back}
        onSwitchHost={chooseComputer}
      />
      {app.notice ? <Text style={styles.notice}>{app.notice}</Text> : null}
      {view === "home" ? (
        <HostHome
          app={app}
          lastSession={lastSession}
          onOpenSession={openSession}
          onOpenProject={openProject}
          onProjects={() => setPage({ kind: "projects" })}
        />
      ) : view === "more" ? (
        <ScrollView contentContainerStyle={{ padding: 18, gap: 12 }}>
          <Text style={styles.sectionTitle}>更多</Text>
          <Text style={ui.muted}>连接详情</Text>
          <Text style={ui.text}>
            {deviceName} · {target.relay ? "账号中继" : "扫码 / 直连"}
          </Text>
          <Text style={ui.muted} selectable>
            {origin}
          </Text>
          {terminals && (
            <Row
              icon="terminal"
              title="运行中的终端"
              detail={terminals.length + " 个终端"}
              onPress={() => setPage({ kind: "terminals" })}
            />
          )}
          <Row icon="monitor" title="切换电脑" onPress={chooseComputer} />
          <Row
            icon="log-out"
            title={target.relay ? "结束本次授权" : "断开并忘记这台电脑"}
            onPress={logout}
          />
        </ScrollView>
      ) : view === "projects" ? (
        <ProjectList
          projects={app.projects}
          online={app.status === "online"}
          onOpen={openProject}
        />
      ) : view === "terminals" ? (
        <TerminalList terminals={terminals} />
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
          key={sessionId}
          app={app}
          sessionId={sessionId}
          composer={draft}
          refreshDraft={refreshDraft}
          bottomInset={insets.bottom}
        />
      ) : (
        <ActivityIndicator accessibilityLabel="正在打开会话" color={colors.muted} />
      )}
      {view !== "chat" && (
        <View style={[styles.tabs, { paddingBottom: Math.max(6, insets.bottom) }]}>
          {(["home", "sessions", "more"] as const).map((kind, index) => {
            const active =
              kind ===
              (view === "terminals"
                ? "more"
                : view === "sessions"
                  ? "sessions"
                  : view === "more"
                    ? "more"
                    : "home");
            const label = ["工作台", "历史", "更多"][index];
            return (
              <Pressable
                key={kind}
                style={styles.tab}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={label}
                onPress={() => {
                  if (page.kind === "project") app.refreshSessions([]);
                  setPage({ kind });
                }}
              >
                <Feather
                  name={
                    kind === "home" ? "home" : kind === "sessions" ? "clock" : "more-horizontal"
                  }
                  size={21}
                  color={active ? colors.accent : colors.muted}
                />
                <Text style={{ fontSize: 12, color: active ? colors.accent : colors.muted }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}

function Header({
  app,
  deviceName,
  view,
  projectName,
  onBack,
  onSwitchHost,
}: {
  app: RemoteApp;
  deviceName: string;
  view: Page["kind"] | "chat";
  projectName?: string;
  onBack: () => void;
  onSwitchHost: () => void;
}) {
  const top = view === "home" || view === "sessions" || view === "more";
  const title =
    view === "chat"
      ? app.chat.title || app.sessions.find((s) => s.id === app.activeSessionId)?.title || "新对话"
      : view === "project"
        ? projectName || "项目会话"
        : view === "projects"
          ? "项目"
          : "运行中的终端";
  return (
    <View style={styles.header}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={top ? "切换电脑，" + deviceName : "返回上一级，" + title}
        onPress={top ? onSwitchHost : onBack}
        style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36 }}
      >
        <Feather name={top ? "monitor" : "chevron-left"} size={20} color={colors.text} />
        <Text style={[ui.title, { flexShrink: 1 }]} numberOfLines={1}>
          {top ? deviceName : title}
        </Text>
        {top && <Feather name="chevron-down" size={15} color={colors.muted} />}
      </Pressable>
      <View style={ui.row}>
        <View
          style={[
            styles.dot,
            { backgroundColor: app.status === "online" ? colors.ok : colors.warn },
          ]}
        />
        <Text style={ui.muted}>{STATUS_LABEL[app.status]}</Text>
      </View>
      {app.status === "offline" && (
        <Pressable onPress={app.reconnectNow} hitSlop={8}>
          <Text style={styles.headerAction}> 重连</Text>
        </Pressable>
      )}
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
  onOpen: (id?: string) => void;
}) {
  const sessions = scoped
    ? app.sessions.filter((s) => project && projectForCwd(s.cwd, app.projects) === project)
    : app.sessions;
  const canCreate = app.status === "online" && (!scoped || !!project);
  const renderItem = useCallback(
    ({ item }: { item: MobileSessionMeta }) => {
      const unread = app.unreadSessionIds.has(item.id);
      const active = item.id === app.activeSessionId;
      return (
        <Pressable
          style={[styles.sessionRow, active && { backgroundColor: colors.panelAlt }]}
          disabled={app.status !== "online"}
          onPress={() => onOpen(item.id)}
        >
          <View style={ui.row}>
            {unread ? <View style={[styles.dot, { backgroundColor: colors.accent }]} /> : null}
            <Text style={[ui.text, { flex: 1, fontWeight: "500" }]} numberOfLines={1}>
              {item.title || "未命名会话"}
            </Text>
            <Text style={ui.muted}>{relativeTime(item.updatedAt)}</Text>
          </View>
          <Text style={[ui.muted, { marginTop: 2 }]} numberOfLines={1}>
            {projectName(item.cwd)}
            {item.model ? ` · ${item.model}` : ""}
          </Text>
        </Pressable>
      );
    },
    [app.unreadSessionIds, app.activeSessionId, app.status, onOpen],
  );

  return (
    <View style={{ flex: 1 }}>
      {!scoped && <Text style={[styles.sectionTitle, { margin: 16, marginBottom: 0 }]}>历史</Text>}
      <Pressable style={[ui.button, { margin: 12 }]} onPress={() => onOpen()} disabled={!canCreate}>
        <Text style={ui.buttonText}>{scoped ? "在此项目中新建会话" : "新对话"}</Text>
      </Pressable>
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
                : "还没有会话"
              : "连接后显示电脑上的会话"}
          </Text>
        }
      />
    </View>
  );
}

function ChatView({
  app,
  sessionId,
  composer,
  refreshDraft,
  bottomInset,
}: {
  app: RemoteApp;
  sessionId: string;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  bottomInset: number;
}) {
  const list = useRef<FlatList>(null);
  const atBottom = useRef(true);
  const { text: draft, sending } = composer;
  const running = app.chat.run === "running" || app.chat.run === "waiting";
  const approvals = app.approvals.filter(
    (a) => !a.sessionId || !app.activeSessionId || a.sessionId === app.activeSessionId,
  );

  useEffect(() => {
    if (composer.reconcile(app, sessionId)) refreshDraft();
  }, [composer, app.chat, app.turnQueue, app.activeSessionId, sessionId, refreshDraft, sending]);

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    atBottom.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 80;
  };

  const send = () => {
    atBottom.current = true;
    return composer.send(app.sendChat, sessionId, refreshDraft);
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
      <FlatList
        ref={list}
        style={{ flex: 1 }}
        data={app.chat.items}
        keyExtractor={(item) => item.id}
        renderItem={({ item }) => <ChatItemView item={item} load={app.loadHistoryDetail} />}
        onScroll={onScroll}
        scrollEventThrottle={64}
        onContentSizeChange={() => {
          if (atBottom.current) list.current?.scrollToEnd({ animated: false });
        }}
        ListHeaderComponent={
          app.historyHasEarlier ? (
            <Pressable
              style={[ui.ghostButton, { margin: 12 }]}
              onPress={() => void app.loadEarlierHistory?.()}
              disabled={app.historyLoadingEarlier}
            >
              <Text style={ui.ghostText}>
                {app.historyLoadingEarlier ? "载入中…" : "载入更早的消息"}
              </Text>
            </Pressable>
          ) : undefined
        }
        ListEmptyComponent={
          app.loading.sessionHistory ? undefined : (
            <Text style={[ui.muted, styles.centerText]}>发一条消息开始</Text>
          )
        }
        keyboardDismissMode="interactive"
      />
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
        <TextInput
          style={[ui.input, styles.composerInput]}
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
        {running && !draft.trim() ? (
          <Pressable
            style={[ui.button, styles.sendButton, { backgroundColor: colors.err }]}
            onPress={app.stopRun}
          >
            <Text style={ui.buttonText}>停止</Text>
          </Pressable>
        ) : (
          <Pressable
            style={[
              ui.button,
              styles.sendButton,
              (!draft.trim() || app.status !== "online") && { opacity: 0.5 },
            ]}
            onPress={send}
            disabled={!draft.trim() || app.status !== "online" || sending}
            accessibilityLabel="发送"
          >
            <Text style={ui.buttonText}>{sending ? "…" : "发送"}</Text>
          </Pressable>
        )}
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
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  headerAction: { color: colors.accent, fontSize: 15 },
  dot: { width: 7, height: 7, borderRadius: 4, marginRight: 6 },
  notice: {
    color: colors.err,
    backgroundColor: "#3a1f24",
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  sessionRow: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  goal: {
    color: colors.text,
    backgroundColor: colors.panel,
    paddingHorizontal: 14,
    paddingVertical: 8,
    fontSize: 13,
  },
  loading: { paddingHorizontal: 14, paddingVertical: 8 },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    paddingHorizontal: 10,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    backgroundColor: colors.bg,
  },
  composerInput: { flex: 1, maxHeight: 140 },
  sendButton: { minWidth: 64 },
});
