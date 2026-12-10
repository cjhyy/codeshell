import { historyPaging } from "./HistoryPaging";
import { RoomApprovalInbox } from "./RoomApprovalInbox";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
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
import { basename, groupByProject, projectForCwd, relativeTime } from "@codeshell/web/lib/format";
import type {
  MimiRecentExternalSession,
  MobileRecentActivitySnapshot,
} from "../../../packages/desktop/src/shared/mimi-recent-sessions";
import { CliSessionBrowser } from "./CliSessionBrowser";
import { EdgeBack } from "./EdgeBack";
import { ChatItemView, transcriptRows, type TranscriptRow } from "./ChatItemView";
import {
  ACTIVITY_LIMIT,
  recentActivity,
  unsettledMimiInputs,
  type ActivityRow,
  type MimiPendingInput,
} from "./mimi-activity";
import { MarkdownBody } from "./MarkdownBody";
import { MimiByline } from "./MimiAvatar";
import { mimiReplyTargets, pollMimiReplies } from "./mimi-reply-fallback";
import { mimiTurnStarts, readMimiAppearance } from "./mimi-avatar";
import { colors, ui } from "./theme";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import { WorkbenchCapabilityMissing, type WorkbenchApi } from "./workbench-api";
import { transcriptPreview, type RecentTranscripts } from "./session-preview";
import { transcriptPaint, useInvertedChatScroll } from "./inverted-chat-scroll";

type WorkspaceProps = {
  api: WorkbenchApi;
  app: RemoteApp;
  onOpen: (id: string) => void;
  onBrowseHistory: (visible: boolean) => void;
  visible: boolean;
  /** What each Session last showed, drawn while a revisit reloads it. */
  recent?: RecentTranscripts<TranscriptRow>;
};

function Toggle<T extends string>({
  options,
  value,
  onChange,
}: {
  options: ReadonlyArray<readonly [T, string]>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <View style={styles.toggle}>
      {options.map(([key, label]) => (
        <Pressable
          key={key}
          accessibilityRole="tab"
          accessibilityState={{ selected: key === value }}
          style={[styles.option, key === value && styles.selected]}
          onPress={() => onChange(key)}
        >
          <Text style={[ui.ghostText, key !== value && { color: colors.muted }]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const EXTERNAL_STATUS: Record<string, string> = { running: "运行中", waiting: "等你回应" };

/** Taking over resumes the CLI session under CodeShell, so its approvals reach this phone. */
function openExternal(app: RemoteApp, session: MimiRecentExternalSession) {
  app.openCcSession?.(
    session.sessionId,
    session.cwd,
    "default",
    session.source === "codex" ? "codex" : "claude-code",
  );
}

function ActivityList({
  api,
  app,
  visible,
  onOpen,
  onBrowseHistory,
  inbox,
}: WorkspaceProps & { inbox: boolean }) {
  const [mode, setMode] = useState<"time" | "project">("time");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [snapshot, setSnapshot] = useState<MobileRecentActivitySnapshot>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const [attempt, retry] = useState(0);
  const [now, setNow] = useState(Date.now);
  const online = app.status === "online";
  const opening = !!app.ccModeRequest && !app.ccModeRequest.switching;
  useEffect(() => {
    if (!visible || !online) return;
    let disposed = false;
    let request: AbortController | undefined;
    let deadline: ReturnType<typeof setTimeout>;
    const refresh = () => {
      if (request || AppState.currentState === "background" || AppState.currentState === "inactive")
        return;
      const controller = new AbortController();
      request = controller;
      setReading(true);
      setError("");
      setNow(Date.now());
      deadline = setTimeout(() => {
        controller.abort();
        setReading(false);
        setError("读取最近活动超时，请重试。");
        request = undefined;
      }, 12000);
      void api
        .read<MobileRecentActivitySnapshot>(
          "/api/v1/mobile-workbench/recent-sessions",
          undefined,
          controller.signal,
        )
        .then((data) => {
          if (!disposed && !controller.signal.aborted) {
            setSnapshot(data);
            setNow(data.refreshedAt);
          }
        })
        .catch((cause) => {
          if (!disposed && !controller.signal.aborted)
            setError(cause instanceof Error ? cause.message : "无法读取最近活动。");
        })
        .finally(() => {
          if (!disposed && request === controller) {
            clearTimeout(deadline);
            request = undefined;
            setReading(false);
          }
        });
    };
    refresh();
    // Refresh after returning to the app, as well as while reading the activity page.
    const timer = setInterval(refresh, 60000);
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => {
      disposed = true;
      clearTimeout(deadline);
      request?.abort();
      clearInterval(timer);
      sub.remove();
    };
  }, [api, visible, online, attempt]);

  const rows = recentActivity(
    snapshot?.nativeSessions ?? app.sessions,
    snapshot?.external?.sessions ?? [],
    now,
  );
  const groups = mode === "project" ? groupByProject(rows, app.projects, "zh") : [];
  const waiting = online && reading;
  const issue = [
    error,
    ...(snapshot?.errors ?? []),
    ...(["codex", "claude"] as const).flatMap((source) => {
      const status = snapshot?.external?.sources[source];
      const name = source === "codex" ? "Codex" : "Claude Code";
      return status?.error ? [name + " 读取失败。"] : [];
    }),
  ]
    .filter(Boolean)
    .join(" ");
  const disabledSources = (["codex", "claude"] as const)
    .filter((source) => snapshot?.external?.sources[source]?.enabled === false)
    .map((source) => (source === "codex" ? "Codex" : "Claude Code"));
  const renderRow = (row: ActivityRow) => {
    const project = projectForCwd(row.cwd, app.projects);
    const external = row.external;
    const status = external?.status && EXTERNAL_STATUS[external.status];
    const disabled = !online || (!!external && (opening || !app.openCcSession));
    return (
      <View key={row.key} style={styles.activityRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => (external ? openExternal(app, external) : onOpen(row.id))}
          style={({ pressed }) => [styles.rowButton, pressed && { opacity: 0.6 }]}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <View style={[ui.row, { gap: 6 }]}>
              <Text numberOfLines={2} style={[ui.text, { flex: 1 }]}>
                {row.title || "未命名会话"}
              </Text>
              {status ? (
                <Text style={[styles.badge, external?.status === "waiting" && styles.badgeHot]}>
                  {status}
                </Text>
              ) : null}
            </View>
            {external?.latest?.text ? (
              <Text numberOfLines={1} style={ui.muted}>
                {external.latest.text}
              </Text>
            ) : null}
            <Text numberOfLines={1} style={ui.muted}>
              {[
                row.source,
                mode === "time" && (project?.name || basename(row.cwd) || "无项目"),
                relativeTime(row.updatedAt, now, "zh"),
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
          <Feather name="chevron-right" size={16} color={colors.muted} />
        </Pressable>
      </View>
    );
  };
  const toggleGroup = (key: string) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  return (
    <View style={styles.pane}>
      <View style={styles.heading}>
        <Text accessibilityRole="header" style={ui.title}>
          最近 24 小时
        </Text>
        <Toggle
          options={
            [
              ["time", "按时间"],
              ["project", "按项目"],
            ] as const
          }
          value={mode}
          onChange={setMode}
        />
      </View>
      <ScrollView
        contentContainerStyle={styles.activityContent}
        keyboardShouldPersistTaps="handled"
      >
        {inbox && <RoomApprovalInbox app={app} />}
        {opening ? (
          <View style={[ui.row, styles.opening]}>
            <ActivityIndicator size="small" color={colors.muted} />
            <Text accessibilityLiveRegion="polite" style={[ui.muted, { flex: 1 }]}>
              正在接管外部会话…
            </Text>
            <Pressable accessibilityRole="button" hitSlop={8} onPress={app.leaveRoom}>
              <Text style={ui.ghostText}>取消</Text>
            </Pressable>
          </View>
        ) : null}
        {!online ? (
          <View style={styles.state}>
            <Text style={ui.text}>
              {rows.length ? "电脑已断开，显示上次读取的活动" : "连接电脑后查看最近活动"}
            </Text>
            <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={app.reconnectNow}>
              <Text style={ui.ghostText}>重新连接</Text>
            </Pressable>
          </View>
        ) : issue ? (
          <View style={styles.state}>
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              {issue}
            </Text>
            <Pressable
              accessibilityRole="button"
              style={ui.ghostButton}
              onPress={() => retry((n) => n + 1)}
            >
              <Text style={ui.ghostText}>重试</Text>
            </Pressable>
          </View>
        ) : null}
        {mode === "time"
          ? rows.map(renderRow)
          : groups.map((group) => {
              const key = group.projectId || group.cwd;
              const shut = collapsed.has(key);
              return (
                <View key={key}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: !shut }}
                    onPress={() => toggleGroup(key)}
                    style={[ui.row, styles.groupHead]}
                  >
                    <Feather
                      name={shut ? "chevron-right" : "chevron-down"}
                      size={16}
                      color={colors.muted}
                    />
                    <Text style={[styles.groupName, { flex: 1 }]} numberOfLines={1}>
                      {group.name}
                    </Text>
                    <Text style={ui.muted}>{group.items.length}</Text>
                  </Pressable>
                  {!shut && group.items.map(renderRow)}
                </View>
              );
            })}
        {online && !rows.length && !issue && (
          <View style={styles.state}>
            {waiting && <ActivityIndicator color={colors.muted} />}
            <Text style={ui.muted}>
              {waiting ? "正在读取最近活动…" : "最近 24 小时没有会话活动"}
            </Text>
          </View>
        )}
        {rows.length === ACTIVITY_LIMIT && (
          <Text style={styles.foot}>显示最近 {ACTIVITY_LIMIT} 条会话</Text>
        )}
        {online && disabledSources.length > 0 && (
          <Text style={styles.foot}>
            可在电脑的 Mimi 设置中开启 {disabledSources.join("、")} 外部会话。
          </Text>
        )}
        <CliSessionBrowser app={app} onBrowse={onBrowseHistory} />
      </ScrollView>
    </View>
  );
}

type LocalLine = { role: "mimi" | "status"; text: string };

/**
 * Mimi's page shows her own Session read-only (history plus live output, so
 * her intermediate text and tool progress appear) and sends through her
 * entrance. Desktops without that Session view keep the original exchange.
 */
function MimiChat({
  api,
  app,
  visible,
  recent,
}: Pick<WorkspaceProps, "api" | "app" | "visible" | "recent">) {
  const online = app.status === "online";
  const [draft, edit] = useState("");
  // undefined: not known yet; null: this desktop predates the Session view.
  const [mimiSession, setMimiSession] = useState<string | null>();
  const [pending, setPending] = useState<MimiPendingInput[]>([]);
  const [lines, setLines] = useState<LocalLine[]>([]);
  const [busy, setBusy] = useState(false);
  // The desktop's selected character; unknown until read (default avatar).
  const [appearance, setAppearance] = useState<string>();
  const sending = useRef(false);
  const list = useRef<FlatList<TranscriptRow>>(null);
  const scroll = useInvertedChatScroll();
  const legacyScroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const canSend = online && !busy && !!draft.trim();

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
  }, [api, online, visible, legacyDesktop]);

  const viewing = typeof mimiSession === "string" ? mimiSession : undefined;
  const { selectSession, activeSessionId, activeRoomId, reloadHistory } = app;
  // An external CLI room opened from the activity list keeps the selection.
  useEffect(() => {
    if (visible && online && viewing && !activeRoomId && activeSessionId !== viewing)
      selectSession(viewing);
  }, [visible, online, viewing, activeRoomId, activeSessionId, selectSession]);

  const showing = !!viewing && activeSessionId === viewing;
  const items = showing ? app.chat.items : [];
  const chronological = useMemo(() => transcriptRows(items), [items]);
  const fresh = useMemo(() => [...chronological].reverse(), [chronological]);
  const loading = !showing || app.loading.sessionHistory;
  // Returning to Mimi shows what this page last showed while her history
  // reloads, instead of an empty page each visit.
  const settled = !loading && !app.outputHistoryFailed;
  useEffect(() => {
    if (settled && viewing) recent?.remember(viewing, fresh);
  }, [recent, settled, viewing, fresh]);
  const preview = transcriptPreview(loading, fresh, viewing ? recent?.recall(viewing) : undefined);
  const rows = preview.rows;
  const turnStarts = useMemo(() => mimiTurnStarts(chronological), [chronological]);
  const unsettled = useMemo(() => unsettledMimiInputs(pending, items), [pending, items]);
  const running = showing && (app.chat.run === "running" || app.chat.run === "waiting");
  // Safety net: while this phone's view of her Session has failed, the answer
  // to each delivered message is read from the desktop once its turn ends.
  // The Session stays the display; a fallback answer is shown only until the
  // Session shows that message, so a recovered view never duplicates it.
  const historyFailed = showing && !!app.outputHistoryFailed;
  const [fallback, setFallback] = useState<Record<string, string | null>>({});
  const fallbackUnsupported = useRef(false);
  const fallbackKey = historyFailed ? mimiReplyTargets(unsettled, fallback).join("\n") : "";
  useEffect(() => {
    if (!visible || !online || !fallbackKey || fallbackUnsupported.current) return;
    const ids = fallbackKey.split("\n");
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const round = () =>
      void pollMimiReplies(ids, (path) => api.read(path)).then(
        (settled) => {
          if (!active) return;
          if (Object.keys(settled).length) setFallback((known) => ({ ...known, ...settled }));
          else timer = setTimeout(round, 3000);
        },
        (error) => {
          if (!active) return;
          // An older desktop has no lookup; anything else retries.
          if (error instanceof WorkbenchCapabilityMissing) fallbackUnsupported.current = true;
          else timer = setTimeout(round, 3000);
        },
      );
    round();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [api, visible, online, fallbackKey]);
  // Her turns do not stream the owner's input or host receipts; re-read the
  // Session once a turn ends while this phone still shows its own echo.
  const wasRunning = useRef(false);
  const awaitingEcho = unsettled.some((input) => input.state === "delivered");
  useEffect(() => {
    if (wasRunning.current && !running && awaitingEcho && showing) reloadHistory?.();
    wasRunning.current = running;
  }, [running, awaitingEcho, showing, reloadHistory]);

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
        if (reply.text) setLines((previous) => [...previous, { role: "mimi", text: reply.text }]);
      } else {
        // Older desktop: the whole turn's reply arrives in this response.
        settle("delivered");
        setLines((previous) => [
          ...previous,
          reply.text
            ? { role: "mimi", text: reply.text }
            : { role: "status", text: reply.queued ? "消息已排队" : "本轮对话已结束" },
        ]);
      }
    } catch (cause) {
      settle("failed", cause instanceof Error ? cause.message : "未能确认发送状态");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const composer = (
    <>
      {!online && (pending.length > 0 || rows.length > 0) && (
        <Text style={styles.foot}>电脑已断开，重连后可发送</Text>
      )}
      <View style={styles.composer}>
        <TextInput
          accessibilityLabel="给 Mimi 发消息"
          placeholder="给 Mimi 发消息…"
          placeholderTextColor={colors.muted}
          multiline
          maxLength={8000}
          style={[ui.text, styles.input]}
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
      <Text selectable style={ui.text}>
        {input.text}
      </Text>
      {input.state !== "delivered" || input.note ? (
        <Text style={[ui.muted, { fontSize: 12 }]}>
          {input.state === "sending" ? "发送中…" : input.note}
        </Text>
      ) : null}
    </View>
  );
  const lineView = (line: LocalLine, index: number) => (
    <View key={"line-" + index} style={styles.reply}>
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
                <ChatItemView item={item} load={app.loadHistoryDetail} />
              </View>
            ) : (
              <ChatItemView item={item} load={app.loadHistoryDetail} />
            )
          }
          contentContainerStyle={{ paddingTop: 8, paddingBottom: 12 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          ListHeaderComponent={
            <View style={{ paddingHorizontal: 16, gap: 12 }}>
              {unsettled.map((input) => {
                const answer = historyFailed ? fallback[input.clientMessageId] : null;
                return (
                  <Fragment key={input.clientMessageId}>
                    {pendingBubble(input)}
                    {answer ? (
                      <View style={styles.reply}>
                        <MimiByline appearance={appearance} />
                        <MarkdownBody text={answer} done />
                      </View>
                    ) : null}
                  </Fragment>
                );
              })}
              {lines.map(lineView)}
              {running && (
                <Text accessibilityLiveRegion="polite" style={ui.muted}>
                  Mimi 正在回复…
                </Text>
              )}
            </View>
          }
          {...historyPaging(app, loading)}
          ListEmptyComponent={
            loading || unsettled.length > 0 ? undefined : (
              <Text style={[ui.muted, { textAlign: "center", padding: 24 }]}>
                想了解哪个项目的进展？
              </Text>
            )
          }
        />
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
        {empty && (
          <>
            <Feather name="message-circle" size={28} color={colors.muted} />
            <Text style={ui.title}>和 Mimi 聊聊</Text>
            <Text style={ui.muted}>
              {online ? "想了解哪个项目的进展？" : "可以先写草稿，连接电脑后发送。"}
            </Text>
          </>
        )}
        {pending.map(pendingBubble)}
        {lines.map(lineView)}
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

/** Rooms waiting on this phone, plus native sessions holding an approval. */
function attentionCount(app: RemoteApp) {
  const rooms = (app.roomAttention ?? []).reduce((n, room) => n + room.approvalIds.length, 0);
  return rooms + app.sessions.filter((session) => session.awaitingApproval).length;
}

export function MimiWorkspace(
  props: WorkspaceProps & {
    onSettings?: () => void;
    tab: "activity" | "chat";
    onTab: (tab: "activity" | "chat") => void;
  },
) {
  const { tab, onTab, app } = props;
  const wide = useWindowDimensions().width >= 760;
  const pending = attentionCount(app);
  const gear = props.onSettings && (
    <Pressable
      style={styles.gear}
      accessibilityRole="button"
      accessibilityLabel="Mimi 设置"
      onPress={props.onSettings}
    >
      <Feather name="settings" size={20} color={colors.text} />
    </Pressable>
  );
  if (wide) {
    return (
      <View style={[styles.pane, { flexDirection: "row" }]}>
        <View style={styles.sidebar}>
          <ActivityList {...props} inbox visible={props.visible} />
        </View>
        <View style={styles.pane}>
          <View style={[ui.row, styles.chatHead]}>
            <Text accessibilityRole="header" style={[ui.title, { flex: 1 }]}>
              Mimi
            </Text>
            {gear}
          </View>
          <MimiChat api={props.api} app={app} visible={props.visible} recent={props.recent} />
        </View>
      </View>
    );
  }
  // Phone: Mimi Chat is the page; activity is a pushed page, left by an edge swipe.
  return (
    <View style={styles.pane}>
      <View style={[styles.pane, tab !== "chat" && styles.hidden]}>
        <View style={[ui.row, styles.chatHead]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={pending ? `最近活动，${pending} 项待处理` : "最近活动"}
            onPress={() => onTab("activity")}
            style={({ pressed }) => [ui.row, styles.activityEntry, pressed && { opacity: 0.6 }]}
          >
            <Feather name="activity" size={16} color={colors.muted} />
            <Text style={[ui.text, { flex: 1 }]}>最近活动</Text>
            {pending ? (
              <Text style={[styles.badge, styles.badgeHot]}>{pending} 项待处理</Text>
            ) : null}
            <Feather name="chevron-right" size={16} color={colors.muted} />
          </Pressable>
          {gear}
        </View>
        <RoomApprovalInbox app={app} />
        <MimiChat
          api={props.api}
          app={app}
          visible={props.visible && tab === "chat"}
          recent={props.recent}
        />
      </View>
      <View style={[styles.pane, tab !== "activity" && styles.hidden]}>
        <ActivityList {...props} inbox={false} visible={props.visible && tab === "activity"} />
        {tab === "activity" && <EdgeBack onBack={() => onTab("chat")} />}
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  pane: { flex: 1, minHeight: 0, minWidth: 0 },
  hidden: { display: "none" },
  gear: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  toggle: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 14,
    padding: 3,
    backgroundColor: colors.panel,
  },
  option: {
    flexGrow: 1,
    paddingHorizontal: 10,
    minHeight: 38,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 11,
  },
  selected: { backgroundColor: colors.panelAlt },
  heading: {
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 8,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    alignItems: "center",
    justifyContent: "space-between",
  },
  chatHead: { paddingHorizontal: 12, paddingTop: 8, gap: 4 },
  activityEntry: {
    flex: 1,
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 14,
    backgroundColor: colors.panel,
  },
  badge: {
    ...ui.muted,
    fontSize: 12,
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 6,
    overflow: "hidden",
    backgroundColor: colors.panelAlt,
  },
  badgeHot: { color: colors.accentText, backgroundColor: colors.accent },
  opening: { gap: 8, paddingVertical: 10 },
  groupHead: { gap: 6, paddingTop: 14, paddingBottom: 4 },
  activityContent: { paddingHorizontal: 16, paddingBottom: 24 },
  activityRow: { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  rowButton: { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12 },
  groupName: {
    color: colors.text,
    fontWeight: "600",
    fontSize: 14,
  },
  state: { paddingVertical: 24, gap: 12, alignItems: "center" },
  foot: { ...ui.muted, marginVertical: 12 },
  sidebar: { width: "43%", borderRightWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  transcript: { padding: 16, gap: 16, flexGrow: 1 },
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
