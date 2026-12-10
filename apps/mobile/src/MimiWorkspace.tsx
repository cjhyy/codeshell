import { historyPaging, LatestMessageButton } from "./HistoryPaging";
import { RoomApprovalInbox } from "./RoomApprovalInbox";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { ChatItem } from "@codeshell/web/lib/streamReducer";
import { ChatImageScope } from "./ChatImage";
import { ChatItemView, transcriptRows } from "./ChatItemView";
import {
  MIMI_REPLY_FAILED,
  MIMI_REPLY_TIMEOUT,
  mimiConversationRows,
  mimiNotices,
  type MimiChatNote,
  type MimiChannelMark,
  mimiPendingAnswers,
  repliedMimiInputs,
  unsettledMimiInputs,
  type MimiPendingInput,
  type MimiReplyOutcome,
} from "./mimi-conversation";
import { MarkdownBody } from "./MarkdownBody";
import { MimiAvatar, MimiByline } from "./MimiAvatar";
import {
  MIMI_REPLY_WAIT_MS,
  mimiReplyPollDelay,
  mimiReplyTargets,
  pollMimiReplies,
} from "./mimi-reply-fallback";
import { mimiTurnStarts, readMimiAppearance } from "./mimi-avatar";
import { colors, ui } from "./theme";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import { WorkbenchCapabilityMissing, type WorkbenchApi } from "./workbench-api";
import { MimiNoticesPane, useMimiNotes, useNoticesSeen } from "./MimiNotices";
import { transcriptPaint, useInvertedChatScroll } from "./inverted-chat-scroll";
import { RecentTranscripts, transcriptPreview } from "./session-preview";

const EMPTY_ITEMS: RemoteApp["chat"]["items"] = [];

type LocalLine = { clientMessageId: string; role: "mimi" | "status"; text: string };

/** Receipts are written just after her turn ends; read the Session once more after this. */
const RECEIPT_REREAD_MS = 2500;

/**
 * Mimi's page shows her own Session read-only as a plain conversation (the
 * owner's messages and her replies) and sends through her entrance. Desktops
 * without that Session view keep the original exchange.
 */
function MimiChat({
  api,
  app,
  visible,
  notesOf,
  appearance,
  setAppearance,
  onSession,
}: {
  api: WorkbenchApi;
  app: RemoteApp;
  visible: boolean;
  appearance?: string;
  setAppearance: (value: string | undefined) => void;
  onSession: (id: string | undefined) => void;
  notesOf: { sessionId?: string; notes: readonly MimiChatNote[] };
}) {
  const online = app.status === "online";
  const [draft, edit] = useState("");
  // undefined: not known yet; null: this desktop predates the Session view.
  const [mimiSession, setMimiSession] = useState<string | null>();
  const [pending, setPending] = useState<MimiPendingInput[]>([]);
  const [lines, setLines] = useState<LocalLine[]>([]);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const list = useRef<FlatList<ChatItem>>(null);
  const scroll = useInvertedChatScroll();
  const legacyScroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const canSend = online && !busy && !!draft.trim();

  const repliesByInput = useMemo(
    () => new Map(lines.map((line) => [line.clientMessageId, line])),
    [lines],
  );
  const legacyDesktop = mimiSession === null;
  useEffect(() => {
    if (!online) {
      setMimiSession((known) => (known === null ? undefined : known));
      return;
    }
    // Each visit re-reads, so the avatar follows a character changed on the desktop.
    if (!visible || legacyDesktop) return;
    let active = true;
    api.read<{ sessionId?: unknown; appearance?: unknown }>("/api/v1/mobile-workbench/mimi").then(
      (value) => {
        if (!active) return;
        setAppearance(readMimiAppearance(value));
        if (typeof value?.sessionId === "string" && value.sessionId)
          setMimiSession((known) => known ?? (value.sessionId as string));
      },
      (error) => {
        // A transient failure retries on the next visit; only an older desktop
        // falls back to the original exchange.
        if (active && error instanceof WorkbenchCapabilityMissing)
          setMimiSession((known) => (known === undefined ? null : known));
      },
    );
    return () => {
      active = false;
    };
  }, [api, online, visible, legacyDesktop, setAppearance]);

  const viewing = typeof mimiSession === "string" ? mimiSession : undefined;
  useEffect(() => onSession(viewing), [viewing, onSession]);
  const { selectSession, activeSessionId, activeRoomId, reloadHistory } = app;
  // While shown, this page owns the shared selection; selecting her Session
  // also leaves an external CLI room opened elsewhere.
  useEffect(() => {
    if (visible && online && viewing && (activeRoomId || activeSessionId !== viewing))
      selectSession(viewing);
  }, [visible, online, viewing, activeRoomId, activeSessionId, selectSession]);

  const showing = !!viewing && activeSessionId === viewing && !activeRoomId;
  const items = showing ? app.chat.items : EMPTY_ITEMS;
  const running = showing && (app.chat.run === "running" || app.chat.run === "waiting");
  const unsettled = useMemo(() => unsettledMimiInputs(pending, items), [pending, items]);
  const replied = useMemo(() => repliedMimiInputs(items), [items]);

  // Her final text can reach the Session late (host receipts after the turn)
  // or not at all on this phone, so every delivered message without a reply
  // asks the desktop for its turn's outcome until it has one. The Session
  // stays the display: an outcome is shown only where it has no reply.
  const [outcomes, setOutcomes] = useState<Record<string, MimiReplyOutcome>>({});
  const lookups = useRef(new Map<string, { attempt: number; since: number }>());
  const lookupUnsupported = useRef(false);
  const targetKey = viewing ? mimiReplyTargets(pending, outcomes, replied).join("\n") : "";
  useEffect(() => {
    if (!visible || !online || !targetKey || lookupUnsupported.current) return;
    const ids = targetKey.split("\n");
    const known = lookups.current;
    for (const id of ids) if (!known.has(id)) known.set(id, { attempt: 0, since: Date.now() });
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const attempt = Math.min(...ids.map((id) => known.get(id)!.attempt));
      timer = setTimeout(round, mimiReplyPollDelay(attempt));
    };
    const round = () =>
      void pollMimiReplies(ids, (path) => api.read(path)).then(
        (settled) => {
          if (!active) return;
          const now = Date.now();
          for (const id of ids) {
            const lookup = known.get(id)!;
            lookup.attempt += 1;
            if (!(id in settled) && now - lookup.since > MIMI_REPLY_WAIT_MS)
              settled[id] = { kind: "timeout" };
          }
          if (!Object.keys(settled).length) return schedule();
          setOutcomes((previous) => ({ ...previous, ...settled }));
          // Her turn ended and its receipts are written: show the Session's own copy.
          if (Object.values(settled).some((outcome) => outcome.kind !== "timeout"))
            reloadHistory?.();
        },
        (error) => {
          if (!active) return;
          // An older desktop has no lookup; anything else retries.
          if (error instanceof WorkbenchCapabilityMissing) lookupUnsupported.current = true;
          else schedule();
        },
      );
    schedule();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [api, visible, online, targetKey, reloadHistory]);

  // A delivery receipt from her transcript stands in for its turn's reply.
  const notes = useMemo(
    () => (notesOf.sessionId === viewing ? notesOf.notes : []),
    [notesOf, viewing],
  );
  const conversation = useMemo(
    () => mimiConversationRows(items, outcomes, notes),
    [items, outcomes, notes],
  );
  const chronological = conversation.rows;
  const fresh = useMemo(() => [...chronological].reverse(), [chronological]);
  // Returning to Mimi shows what this page last showed while her history
  // reloads, instead of an empty page each visit. Display only.
  const recent = useRef(new RecentTranscripts<ChatItem>(1)).current;
  const loading = !showing || app.loading.sessionHistory;
  const settled = !loading && !app.outputHistoryFailed;
  useEffect(() => {
    if (settled && viewing) recent.remember(viewing, fresh);
  }, [recent, settled, viewing, fresh]);
  const preview = transcriptPreview(loading, fresh, viewing ? recent.recall(viewing) : undefined);
  const rows = preview.rows;
  const turnStarts = useMemo(() => mimiTurnStarts(chronological), [chronological]);
  const answers = useMemo(
    () => mimiPendingAnswers(unsettled, outcomes, chronological),
    [unsettled, outcomes, chronological],
  );
  const waitingReply = !!targetKey && !lookupUnsupported.current;

  // Her turns do not stream the owner's input or host receipts; re-read the
  // Session when a turn ends while a message still waits, and once more
  // shortly after for receipts written behind turn_complete.
  const wasRunning = useRef(false);
  const reread = useRef<ReturnType<typeof setTimeout>>(undefined);
  const awaiting = unsettled.some((input) => input.state === "delivered") || !!targetKey;
  useEffect(() => {
    if (wasRunning.current && !running && awaiting && showing) {
      reloadHistory?.();
      clearTimeout(reread.current);
      reread.current = setTimeout(() => reloadHistory?.(), RECEIPT_REREAD_MS);
    }
    wasRunning.current = running;
  }, [running, awaiting, showing, reloadHistory]);
  useEffect(() => () => clearTimeout(reread.current), []);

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
      const reply = await api.chat(message, clientMessageId);
      if (reply.accepted) {
        if (reply.sessionId && mimiSession === undefined) setMimiSession(reply.sessionId);
        settle("delivered");
        if (reply.text)
          setLines((previous) => [
            ...previous,
            { clientMessageId, role: "mimi", text: reply.text },
          ]);
      } else {
        // Older desktop: the whole turn's reply arrives in this response.
        settle("delivered");
        setLines((previous) => [
          ...previous,
          reply.text
            ? { clientMessageId, role: "mimi", text: reply.text }
            : {
                clientMessageId,
                role: "status",
                text: reply.queued ? "消息已排队" : "本轮对话已结束",
              },
        ]);
      }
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
  const composer = (
    <>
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
    </>
  );
  const pendingBubble = (input: MimiPendingInput) => (
    <View key={input.clientMessageId} style={styles.userBubble}>
      <Text selectable style={ui.chatText}>
        {input.text}
      </Text>
      {input.state !== "delivered" || input.note ? (
        <Text style={[ui.muted, { fontSize: 12 }]}>
          {input.state === "sending" ? "发送中…" : input.note}
        </Text>
      ) : null}
    </View>
  );
  const lineView = (line: LocalLine) => (
    <View key={"line-" + line.clientMessageId} style={styles.reply}>
      {line.role === "mimi" && <MimiByline appearance={appearance} />}
      {line.role === "mimi" ? (
        <MarkdownBody text={line.text} done />
      ) : (
        <Text selectable style={ui.muted}>
          {line.text}
        </Text>
      )}
    </View>
  );

  if (viewing) {
    return (
      <KeyboardAvoidingBox style={styles.pane}>
        {loading && (
          <View style={[ui.row, { gap: 8, padding: 12 }]}>
            <ActivityIndicator color={colors.muted} />
            <Text style={ui.muted}>
              {preview.stale ? "正在同步最新消息…" : "正在载入 Mimi 的对话…"}
            </Text>
          </View>
        )}
        {showing && app.outputHistoryFailed && !app.loading.sessionHistory && (
          <Text style={[ui.muted, { padding: 12 }]} accessibilityRole="alert">
            未能同步 Mimi 的最新消息，稍后会重试。
          </Text>
        )}
        {showing && app.outputHistoricalGap && !app.outputHistoryFailed && (
          <Text style={[ui.muted, { fontSize: 12, paddingHorizontal: 16, paddingTop: 4 }]}>
            较早的部分输出可能不完整。
          </Text>
        )}
        <FlatList
          {...transcriptPaint(mimiSession ?? "", loading)}
          ref={list}
          inverted
          maintainVisibleContentPosition={scroll.maintainVisibleContentPosition}
          onScroll={scroll.onScroll}
          scrollEventThrottle={64}
          style={{ flex: 1 }}
          data={rows}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) =>
            turnStarts.has(item.id) ? (
              <View>
                <View style={styles.turnByline}>
                  <MimiByline appearance={appearance} />
                </View>
                <MarkedItem item={item} mark={conversation.marks.get(item.id)} app={app} />
              </View>
            ) : (
              <MarkedItem item={item} mark={conversation.marks.get(item.id)} app={app} />
            )
          }
          contentContainerStyle={{
            flexGrow: 1,
            justifyContent: rows.length || unsettled.length ? "flex-end" : "center",
            paddingTop: 8,
            paddingBottom: 12,
          }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          ListHeaderComponent={
            <View style={{ paddingHorizontal: 16, gap: 12 }}>
              {unsettled.map((input) => {
                const outcome = answers[input.clientMessageId];
                return (
                  <Fragment key={input.clientMessageId}>
                    {pendingBubble(input)}
                    {outcome?.kind === "reply" ? (
                      <View style={styles.reply}>
                        <MimiByline appearance={appearance} />
                        <MarkdownBody text={outcome.text} done />
                      </View>
                    ) : outcome?.kind === "failed" ? (
                      <Text accessibilityRole="alert" style={styles.failed}>
                        {MIMI_REPLY_FAILED}
                      </Text>
                    ) : outcome?.kind === "timeout" ? (
                      <Text style={ui.muted}>{MIMI_REPLY_TIMEOUT}</Text>
                    ) : null}
                  </Fragment>
                );
              })}
              {lines.map(lineView)}
              {(running || waitingReply) && (
                <Text accessibilityLiveRegion="polite" style={ui.muted}>
                  Mimi 正在回复…
                </Text>
              )}
            </View>
          }
          {...historyPaging(app, loading)}
          ListEmptyComponent={
            loading ||
            running ||
            waitingReply ||
            unsettled.length > 0 ||
            lines.length > 0 ||
            app.outputHistoryFailed
              ? undefined
              : welcome
          }
        />
        {scroll.scrolledUp && (
          <LatestMessageButton
            onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
          />
        )}
        {composer}
      </KeyboardAvoidingBox>
    );
  }
  const empty = !pending.length && !lines.length;
  return (
    <KeyboardAvoidingBox style={styles.pane}>
      <ScrollView
        style={{ flex: 1 }}
        ref={legacyScroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        onContentSizeChange={() => legacyScroll.current?.scrollToEnd({ animated: false })}
        contentContainerStyle={[styles.transcript, empty && styles.emptyChat]}
      >
        {empty && welcome}
        {pending.map((item) => {
          const reply = repliesByInput.get(item.clientMessageId);
          return (
            <Fragment key={item.clientMessageId}>
              {pendingBubble(item)}
              {reply && lineView(reply)}
            </Fragment>
          );
        })}
        {busy && (
          <Text accessibilityLiveRegion="polite" style={ui.muted}>
            正在等待 Mimi 回复…
          </Text>
        )}
      </ScrollView>
      {composer}
    </KeyboardAvoidingBox>
  );
}

/** A conversation row, with where it came from or went to when that is a chat channel. */
function MarkedItem({
  item,
  mark,
  app,
}: {
  item: ChatItem;
  mark: MimiChannelMark | undefined;
  app: RemoteApp;
}) {
  const view = <ChatItemView item={item} load={app.loadHistoryDetail} />;
  if (!mark) return view;
  const from = mark.direction === "from";
  const label = from ? `来自${mark.channel}` : `已发到${mark.channel}`;
  return (
    <View>
      {from && <Text style={[styles.channelMark, styles.channelMarkFrom]}>{label}</Text>}
      {view}
      {!from && <Text style={styles.channelMark}>{label}</Text>}
    </View>
  );
}

export function MimiWorkspace({
  api,
  app,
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
  visible: boolean;
  onSettings: () => void;
  onPicker: () => void;
  appearance?: string;
  setAppearance: (value: string | undefined) => void;
  showNotices: boolean;
  setShowNotices: (value: boolean) => void;
}) {
  const wide = useWindowDimensions().width >= 760;
  const notesOf = useMimiNotes(api, app, visible);
  const notices = useMemo(() => mimiNotices(notesOf.notes), [notesOf.notes]);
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
            notes={notesOf.notes}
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
              visible={visible && !showNotices}
              notesOf={notesOf}
            />
          </ChatImageScope>
        </View>
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  channelMark: { fontSize: 11, color: colors.muted, paddingHorizontal: 16, marginTop: -6 },
  channelMarkFrom: { alignSelf: "flex-end", paddingHorizontal: 18, marginTop: 4, marginBottom: -6 },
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
  failed: { color: colors.err, fontSize: 13 },
  transcript: { padding: 16, gap: 16, flexGrow: 1 },
  welcome: { padding: 20, alignItems: "center", gap: 14 },
  suggestions: { ...ui.row, gap: 8, flexWrap: "wrap", justifyContent: "center" },
  suggestion: { ...ui.ghostButton, minHeight: 44, backgroundColor: colors.panel },
  emptyChat: { justifyContent: "center", alignItems: "center", gap: 8 },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "85%",
    backgroundColor: colors.userBubble,
    borderRadius: 18,
    paddingVertical: 9,
    paddingHorizontal: 14,
  },
  reply: { alignSelf: "flex-start", maxWidth: "94%", gap: 4 },
  turnByline: { paddingHorizontal: 16, paddingTop: 8 },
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
