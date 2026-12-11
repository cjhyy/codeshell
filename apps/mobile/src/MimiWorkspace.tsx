import { historyPaging, LatestMessageButton } from "./HistoryPaging";
import { RoomApprovalInbox } from "./RoomApprovalInbox";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ChatImageScope } from "./ChatImage";
import { ChatAttachments, ChatItemView, transcriptRows } from "./ChatItemView";
import {
  mimiNotices,
  mimiPhoneRows,
  mimiTurnKinds,
  type MimiPendingInput,
  type MimiPhoneRow,
} from "./mimi-conversation";
import { MimiAvatar, MimiByline } from "./MimiAvatar";
import { mimiTurnStarts, readMimiAppearance } from "./mimi-avatar";
import { colors, ui } from "./theme";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import type { WorkbenchApi } from "./workbench-api";
import { MimiNoticesPane, NOTE_COLORS, useNoticesSeen } from "./MimiNotices";
import { transcriptPaint, useInvertedChatScroll } from "./inverted-chat-scroll";
import { useMimiChat, type MimiChatFeed, type MimiChatPushes } from "./useMimiChat";

/**
 * Mimi's page shows her chat log: the same rows, in the same order, as every
 * Mimi window on the desktop, plus this phone's messages until her chat has
 * them. Her Session is selected alongside for its live state (she is
 * replying) and for her steps on the activity page.
 */
function MimiChat({
  api,
  app,
  chat,
  visible,
  appearance,
  setAppearance,
  onSession,
}: {
  api: WorkbenchApi;
  app: RemoteApp;
  chat: MimiChatFeed;
  visible: boolean;
  appearance?: string;
  setAppearance: (value: string | undefined) => void;
  onSession: (id: string | undefined) => void;
}) {
  const online = app.status === "online";
  const [draft, edit] = useState("");
  const [mimiSession, setMimiSession] = useState<string>();
  const [pending, setPending] = useState<MimiPendingInput[]>([]);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const list = useRef<FlatList<MimiPhoneRow>>(null);
  const scroll = useInvertedChatScroll();
  const canSend = online && !busy && !!draft.trim();

  useEffect(() => {
    // Each visit re-reads, so the avatar follows a character changed on the desktop.
    if (!online || !visible) return;
    let active = true;
    api.read<{ sessionId?: unknown; appearance?: unknown }>("/api/v1/mobile-workbench/mimi").then(
      (value) => {
        if (!active) return;
        setAppearance(readMimiAppearance(value));
        if (typeof value?.sessionId === "string" && value.sessionId)
          setMimiSession(value.sessionId);
      },
      // The conversation does not depend on it; the next visit asks again.
      () => {},
    );
    return () => {
      active = false;
    };
  }, [api, online, visible, setAppearance]);

  useEffect(() => onSession(mimiSession), [mimiSession, onSession]);
  const { selectSession, activeSessionId, activeRoomId } = app;
  // While shown, this page owns the shared selection; selecting her Session
  // also leaves an external CLI room opened elsewhere.
  useEffect(() => {
    if (visible && online && mimiSession && (activeRoomId || activeSessionId !== mimiSession))
      selectSession(mimiSession);
  }, [visible, online, mimiSession, activeRoomId, activeSessionId, selectSession]);
  const showing = !!mimiSession && activeSessionId === mimiSession && !activeRoomId;
  const running = showing && (app.chat.run === "running" || app.chat.run === "waiting");

  // A message her chat shows needs no echo of its own.
  const { entries } = chat.view;
  useEffect(() => {
    setPending((previous) => {
      const next = previous.filter((input) => !entries.has(input.clientMessageId));
      return next.length === previous.length ? previous : next;
    });
  }, [entries]);

  const chronological = useMemo(() => mimiPhoneRows(chat.view, pending), [chat.view, pending]);
  const rows = useMemo(() => [...chronological].reverse(), [chronological]);
  const turnStarts = useMemo(() => mimiTurnStarts(mimiTurnKinds(chronological)), [chronological]);
  const loading = !chat.loaded && !chat.unsupported;

  async function send() {
    const message = draft.trim();
    if (!canSend || sending.current) return;
    sending.current = true;
    setBusy(true);
    edit("");
    const clientMessageId = "mobile-" + randomUUID();
    const settle = (state: MimiPendingInput["state"], note?: string) =>
      setPending((previous) =>
        previous.map((input) =>
          input.clientMessageId === clientMessageId
            ? { ...input, state, ...(note ? { note } : {}) }
            : input,
        ),
      );
    setPending((previous) => [...previous, { clientMessageId, text: message, state: "sending" }]);
    list.current?.scrollToOffset({ offset: 0, animated: false });
    try {
      await api.chat(message, clientMessageId);
      settle("delivered");
    } catch (cause) {
      settle("failed", cause instanceof Error ? cause.message : "未能确认发送状态");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const welcome = (
    <View style={styles.welcome}>
      <Text style={ui.title}>和 Mimi 聊聊</Text>
      <View style={styles.suggestions}>
        {["最近的项目进展如何？", "哪些任务等我处理？"].map((prompt) => (
          <Pressable
            key={prompt}
            style={styles.suggestion}
            accessibilityRole="button"
            disabled={!!draft.trim()}
            onPress={() => {
              edit(prompt);
              input.current?.focus();
            }}
          >
            <Text style={ui.ghostText}>{prompt}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
  return (
    <KeyboardAvoidingBox style={styles.pane}>
      {loading && (
        <View style={[ui.row, { gap: 8, padding: 12 }]}>
          <ActivityIndicator color={colors.muted} />
          <Text style={ui.muted}>
            {rows.length ? "正在同步最新消息…" : "正在载入 Mimi 的对话…"}
          </Text>
        </View>
      )}
      {chat.failed && online && (
        <Text style={[ui.muted, { padding: 12 }]} accessibilityRole="alert">
          未能同步 Mimi 的最新消息，稍后会重试。
        </Text>
      )}
      {chat.unsupported && (
        <Text style={[ui.muted, { padding: 12 }]} accessibilityRole="alert">
          这台电脑上的 CodeShell 需要更新，才能在手机上看到 Mimi 的对话。
        </Text>
      )}
      <FlatList
        {...transcriptPaint("mimi", loading)}
        ref={list}
        inverted
        maintainVisibleContentPosition={scroll.maintainVisibleContentPosition}
        onScroll={scroll.onScroll}
        scrollEventThrottle={64}
        style={{ flex: 1 }}
        data={rows}
        keyExtractor={(row) => row.id}
        renderItem={({ item: row }) => (
          <MimiRowView
            row={row}
            turnStart={turnStarts.has(row.id)}
            appearance={appearance}
            app={app}
          />
        )}
        contentContainerStyle={{
          flexGrow: 1,
          justifyContent: rows.length ? "flex-end" : "center",
          paddingTop: 8,
          paddingBottom: 12,
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        ListHeaderComponent={
          running ? (
            <Text accessibilityLiveRegion="polite" style={[ui.muted, styles.replying]}>
              Mimi 正在回复…
            </Text>
          ) : undefined
        }
        {...historyPaging({ status: app.status, ...chat.paging }, loading)}
        ListEmptyComponent={loading || chat.unsupported ? undefined : welcome}
      />
      {scroll.scrolledUp && (
        <LatestMessageButton
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
        />
      )}
      {!online && (pending.length > 0 || rows.length > 0) && (
        <Text style={styles.foot}>电脑已断开，重连后可发送</Text>
      )}
      <View style={styles.composer}>
        <TextInput
          ref={input}
          accessibilityLabel="给 Mimi 发消息"
          placeholder="给 Mimi 发消息…"
          placeholderTextColor={colors.muted}
          multiline
          maxLength={8000}
          style={[ui.text, styles.input, !draft && { height: 40 }]}
          value={draft}
          onChangeText={edit}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="发送给 Mimi"
          accessibilityState={{ disabled: !canSend }}
          disabled={!canSend}
          onPress={send}
          style={[styles.send, !canSend && styles.disabled]}
        >
          <Feather name="arrow-up" size={20} color={canSend ? colors.accentText : colors.muted} />
        </Pressable>
      </View>
    </KeyboardAvoidingBox>
  );
}

/**
 * One row of Mimi's chat: a message with where it came from and what became
 * of it, the work she started, or the start of a new topic.
 */
function MimiRowView({
  row,
  turnStart,
  appearance,
  app,
}: {
  row: MimiPhoneRow;
  turnStart: boolean;
  appearance?: string;
  app: RemoteApp;
}) {
  if (row.kind === "divider")
    return (
      <View style={styles.divider}>
        <View style={styles.dividerLine} />
        <Text style={[ui.muted, styles.dividerText]} numberOfLines={3}>
          {row.text || "新话题"}
        </Text>
        <View style={styles.dividerLine} />
      </View>
    );
  const byline = turnStart ? (
    <View style={styles.turnByline}>
      <MimiByline appearance={appearance} />
    </View>
  ) : null;
  if (row.kind === "work")
    return (
      <View>
        {byline}
        <View style={styles.work}>
          <Text style={ui.muted}>{row.resumed ? "已接续 Session" : "已派出 Session"}</Text>
          <Text style={[ui.text, styles.workTitle]} numberOfLines={2}>
            {row.title}
          </Text>
          {!!row.text && row.text !== row.title && (
            <Text style={ui.muted} numberOfLines={3}>
              {row.text}
            </Text>
          )}
        </View>
      </View>
    );
  const owner = row.who === "you";
  return (
    <View style={row.progress && styles.progress}>
      {byline}
      {row.from && <Text style={[styles.note, styles.noteOwner]}>{`来自${row.from}`}</Text>}
      <ChatItemView item={row.item} load={app.loadHistoryDetail} />
      {row.attachments && (
        <View style={styles.files}>
          <ChatAttachments attachments={row.attachments} />
        </View>
      )}
      {row.notes.map((note) => (
        <Text
          key={note.text}
          accessibilityRole={note.tone === "err" ? "alert" : undefined}
          style={[styles.note, owner && styles.noteOwner, { color: NOTE_COLORS[note.tone] }]}
        >
          {note.text}
        </Text>
      ))}
    </View>
  );
}

export function MimiWorkspace({
  api,
  app,
  pushes,
  visible,
  onSettings,
  onPicker,
  appearance,
  setAppearance,
  showNotices,
  setShowNotices,
}: {
  api: WorkbenchApi;
  app: RemoteApp;
  /** The `mimi/chat.changed` lines this connection receives. */
  pushes: MimiChatPushes;
  visible: boolean;
  onSettings: () => void;
  onPicker: () => void;
  appearance?: string;
  setAppearance: (value: string | undefined) => void;
  showNotices: boolean;
  setShowNotices: (value: boolean) => void;
}) {
  const wide = useWindowDimensions().width >= 760;
  const chat = useMimiChat(api, pushes, { online: app.status === "online", visible });
  const notices = useMemo(() => mimiNotices(chat.view), [chat.view]);
  const { unread, markSeen } = useNoticesSeen(notices);
  const [session, setSession] = useState<string>();
  const steps = useMemo(() => {
    if (!visible || !showNotices || !session || app.activeSessionId !== session || app.activeRoomId)
      return [];
    return transcriptRows(app.chat.items, app.chat.run === "running" || app.chat.run === "waiting")
      .filter((row) => row.kind === "process" || row.kind === "subagent")
      .slice(-12)
      .reverse();
  }, [
    visible,
    showNotices,
    session,
    app.activeSessionId,
    app.activeRoomId,
    app.chat.items,
    app.chat.run,
  ]);
  // Opening the page reads every notice up to now, including one arriving while it is open.
  useEffect(() => {
    if (showNotices && visible) markSeen();
  }, [showNotices, visible, markSeen]);
  return (
    <View style={styles.pane}>
      <View style={[styles.pane, !showNotices && styles.hidden]}>
        <View style={wide ? styles.wide : styles.pane}>
          <MimiNoticesPane
            steps={steps}
            load={app.loadHistoryDetail}
            notices={notices}
            onBack={() => setShowNotices(false)}
          />
        </View>
      </View>
      <View style={[styles.pane, showNotices && styles.hidden]}>
        <View style={[ui.row, styles.chatHead]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="会话与项目"
            style={styles.gear}
            onPress={onPicker}
          >
            <Feather name="sidebar" size={21} color={colors.text} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={unread ? "Mimi 最近活动，有新内容" : "Mimi 最近活动"}
            onPress={() => setShowNotices(true)}
            style={styles.petButton}
          >
            <View>
              <MimiAvatar appearance={appearance} size={44} />
              {unread && <View style={styles.unreadDot} />}
            </View>
            <View style={[ui.row, { gap: 4 }]}>
              <Text style={styles.petName}>Mimi</Text>
              <Feather name="chevron-down" size={14} color={colors.muted} />
            </View>
          </Pressable>
          <Pressable
            style={styles.gear}
            accessibilityRole="button"
            accessibilityLabel="Mimi 设置"
            onPress={onSettings}
          >
            <Feather name="settings" size={20} color={colors.text} />
          </Pressable>
        </View>
        <View style={wide ? styles.wide : styles.pane}>
          <RoomApprovalInbox app={app} />
          <ChatImageScope
            api={api}
            id={session ?? ""}
            cwd={
              visible && !showNotices && app.activeSessionId === session
                ? (app.activeCwd ?? undefined)
                : undefined
            }
          >
            <MimiChat
              appearance={appearance}
              setAppearance={setAppearance}
              onSession={setSession}
              api={api}
              app={app}
              chat={chat}
              visible={visible && !showNotices}
            />
          </ChatImageScope>
        </View>
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  pane: { flex: 1, minHeight: 0, minWidth: 0 },
  hidden: { display: "none" },
  wide: { flex: 1, minHeight: 0, width: "100%", maxWidth: 760, alignSelf: "center" },
  gear: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  chatHead: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    justifyContent: "space-between",
    alignItems: "flex-start",
  },
  petButton: { alignItems: "center", gap: 3, minWidth: 80 },
  petName: { color: colors.text, fontSize: 14, fontWeight: "600" },
  unreadDot: {
    position: "absolute",
    width: 10,
    height: 10,
    borderRadius: 5,
    top: 0,
    right: 0,
    backgroundColor: colors.accent,
    borderWidth: 2,
    borderColor: colors.bg,
  },
  foot: { ...ui.muted, marginVertical: 12, paddingHorizontal: 16 },
  replying: { paddingHorizontal: 16, paddingVertical: 6 },
  welcome: { padding: 20, alignItems: "center", gap: 14 },
  suggestions: { ...ui.row, gap: 8, flexWrap: "wrap", justifyContent: "center" },
  suggestion: { ...ui.ghostButton, minHeight: 44, backgroundColor: colors.panel },
  turnByline: { paddingHorizontal: 16, paddingTop: 8 },
  progress: { opacity: 0.72 },
  files: { paddingHorizontal: 16, paddingBottom: 4 },
  note: {
    fontSize: 11,
    color: colors.muted,
    paddingHorizontal: 16,
    marginTop: -4,
    marginBottom: 4,
  },
  noteOwner: { alignSelf: "flex-end", paddingHorizontal: 18 },
  work: {
    marginHorizontal: 16,
    marginVertical: 6,
    padding: 12,
    gap: 4,
    borderRadius: 14,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  workTitle: { fontWeight: "600" },
  divider: { ...ui.row, gap: 10, paddingHorizontal: 16, paddingVertical: 10 },
  dividerLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
  dividerText: { flexShrink: 1, maxWidth: "70%", textAlign: "center", fontSize: 12 },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    padding: 6,
    marginHorizontal: 12,
    marginVertical: 8,
    borderRadius: 22,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: 120,
    paddingHorizontal: 10,
    paddingVertical: 9,
    textAlignVertical: "center",
  },
  send: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  disabled: { backgroundColor: colors.panelAlt },
});
