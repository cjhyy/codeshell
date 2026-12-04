import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
  BackHandler,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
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
import { HostHome, ProjectList, TerminalList, useTerminalList } from "./HostHome";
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
  | { kind: "home" | "sessions" | "projects" | "terminals" }
  | { kind: "project"; key: string };

export function RemoteScreen({
  origin,
  onDisconnect,
}: {
  origin: string;
  onDisconnect: (reason?: string) => void;
}) {
  const app = useRemoteApp();
  const insets = useSafeAreaInsets();
  const [selection, setSelection] = useState<{ id?: string; creationFailures: number }>();
  const drafts = useRef(new Map<string, MobileMessageDraft>());
  const [, refreshDraft] = useReducer((revision: number) => revision + 1, 0);
  const [page, setPage] = useState<Page>({ kind: "home" });
  const [lastSession, setLastSession] = useState(() =>
    remotePlatform().storage()?.getItem("cs.lastSession"),
  );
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

  useEffect(() => {
    if (selection?.id && selection.id === app.activeSessionId) {
      remotePlatform().storage()?.setItem("cs.lastSession", selection.id);
      setLastSession(selection.id);
    }
  }, [selection?.id, app.activeSessionId]);

  const back = useCallback(() => {
    if (selection) { app.subagents?.close(); setSelection(undefined); }
    else if (page.kind === "home") return false;
    else if (page.kind === "project") {
      setPage({ kind: "projects" });
      app.refreshSessions([]);
    } else setPage({ kind: "home" });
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
    if (app.status === "online") app.refreshSessions();
    // Mirrors the web client: pull the catalog whenever the socket comes online.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.status]);

  const logout = () => {
    app.logout();
    onDisconnect();
  };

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
        origin={origin}
        view={view}
        projectName={project?.name}
        onBack={back}
        onLogout={logout}
        onSwitchHost={() => onDisconnect()}
      />
      {app.notice ? <Text style={styles.notice}>{app.notice}</Text> : null}
      {view === "home" ? (
        <HostHome
          app={app}
          lastSession={lastSession}
          terminals={terminals}
          onOpenSession={openSession}
          onPage={(kind) => setPage({ kind })}
        />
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
    </View>
  );
}

function Header({
  app,
  origin,
  view,
  projectName,
  onBack,
  onLogout,
  onSwitchHost,
}: {
  app: RemoteApp;
  origin: string;
  view: Page["kind"] | "chat";
  projectName?: string;
  onBack: () => void;
  onLogout: () => void;
  onSwitchHost: () => void;
}) {
  const online = app.status === "online";
  const active = app.sessions.find((s) => s.id === app.activeSessionId);
  const title = {
    home: "这台电脑",
    sessions: "全部会话",
    projects: "项目",
    project: projectName ?? "项目会话",
    terminals: "运行中的终端",
    chat: app.chat.title || active?.title || "新对话",
  }[view];
  return (
    <View style={styles.header}>
      {view !== "home" ? (
        <Pressable
          onPress={onBack}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="返回上一级"
        >
          <Text style={styles.headerAction}>‹ 返回</Text>
        </Pressable>
      ) : null}
      <View style={{ flex: 1, marginHorizontal: 8 }}>
        <Text style={ui.title} numberOfLines={1}>
          {title}
        </Text>
        <View style={ui.row}>
          <View style={[styles.dot, { backgroundColor: online ? colors.ok : colors.warn }]} />
          <Text style={ui.muted} numberOfLines={1}>
            {STATUS_LABEL[app.status]} · {origin.replace(/^https?:\/\//, "")}
          </Text>
        </View>
      </View>
      {online &&
      view === "chat" &&
      app.activeSessionId &&
      !app.activeRoomId &&
      app.subagents &&
      !app.subagents.view ? (
        <Pressable
          onPress={() => app.subagents?.open(app.activeSessionId!)}
          hitSlop={8}
          accessibilityRole="button"
        >
          <Text style={styles.headerAction}>子代理</Text>
        </Pressable>
      ) : null}
      {!online ? (
        <View style={ui.row}>
          <Pressable onPress={onSwitchHost} hitSlop={6} accessibilityRole="button">
            <Text style={[styles.headerAction, { marginRight: 12 }]}>换电脑</Text>
          </Pressable>
          <Pressable onPress={app.reconnectNow} hitSlop={12}>
            <Text style={styles.headerAction}>重连</Text>
          </Pressable>
        </View>
      ) : view === "home" ? (
        <Pressable onPress={onLogout} hitSlop={12} accessibilityLabel="断开并忘记这台电脑">
          <Text style={[styles.headerAction, { color: colors.muted }]}>断开</Text>
        </Pressable>
      ) : null}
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
        renderItem={({ item }) => <ChatItemView item={item} />}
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
