import { MobilePushSettings, useNotificationOpen } from "./MobilePushSettings";
import type { PhoneMessageKey, PhoneTranslate } from "./phone-messages";
import { PhoneLanguageControl, usePhoneLanguage } from "./phone-language";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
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
import type { MobileSessionMeta } from "@cjhyy/code-shell-core";
import { useDemoApp, type PhoneApp } from "./demo-app";
import { ChatItemView } from "./ChatItemView";
import { SubagentScreen } from "./SubagentScreen";
import { ApprovalCard } from "./ApprovalCard";
import { RoomApprovalInbox } from "./RoomApprovalInbox";
import { MobileMessageDraft } from "./message-draft";
import { ChatSettings } from "./ChatSettings";
import { PhonePanelBrowser } from "./PhonePanelBrowser";
import { CliSessionBrowser } from "./CliSessionBrowser";
import { ImageAttachments } from "./ImageAttachments";
import { colors, ui } from "./theme";

const STATUS_LABEL: Record<RemoteApp["status"], PhoneMessageKey> = {
  connecting: "connecting",
  authenticating: "authenticating",
  unpaired: "unpaired",
  online: "connected",
  offline: "reconnecting",
};

function relativeTime(ms: number, t: PhoneTranslate): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return t("justNow");
  if (diff < 3_600_000) return t("minutesAgo", { count: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return t("hoursAgo", { count: Math.floor(diff / 3_600_000) });
  return t("daysAgo", { count: Math.floor(diff / 86_400_000) });
}

function projectName(cwd: string | null | undefined, t: PhoneTranslate): string {
  if (!cwd) return t("noProject");
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
}

export function RemoteScreen({
  origin,
  onDisconnect,
}: {
  origin: string;
  onDisconnect: (reason?: string) => void;
}) {
  const app = useRemoteApp({ sessionCatalog: "all" });
  useNotificationOpen(app.reauthenticate ?? app.reconnectNow);
  return <PhoneWorkspace app={app} origin={origin} onDisconnect={onDisconnect} />;
}

export function DemoScreen({ onExit }: { onExit: () => void }) {
  const app = useDemoApp();
  return <PhoneWorkspace app={app} onDisconnect={onExit} />;
}

function PhoneWorkspace({
  app,
  origin,
  onDisconnect,
}: {
  app: PhoneApp;
  origin?: string;
  onDisconnect: (reason?: string) => void;
}) {
  const { t } = usePhoneLanguage();
  const insets = useSafeAreaInsets();
  const [selection, setSelection] = useState<{
    id?: string;
    creationFailures: number;
    copiedText?: string;
  }>();
  const drafts = useRef(new Map<string, MobileMessageDraft>());
  useEffect(() => {
    const activeDrafts = drafts.current;
    return () => {
      for (const draft of activeDrafts.values()) draft.dispose();
    };
  }, []);
  const [, refreshDraft] = useReducer((revision: number) => revision + 1, 0);
  const roomId = app.activeRoomId;
  const view = selection || roomId ? "chat" : "sessions";
  const sessionId = selection?.id ?? app.activeSessionId;
  const conversationId = roomId ?? sessionId;
  const draftKey = roomId ? `room:${roomId}` : sessionId ? `session:${sessionId}` : undefined;
  const draft = draftKey ? drafts.current.get(draftKey) : undefined;

  useEffect(() => {
    if (roomId) {
      if (draftKey && !drafts.current.has(draftKey)) {
        drafts.current.set(draftKey, new MobileMessageDraft());
        refreshDraft();
      }
      return;
    }
    if (!selection) return;
    if (
      (selection.id && app.activeSessionId !== selection.id) ||
      (!selection.id && (app.sessionCreationFailures ?? 0) !== selection.creationFailures)
    ) {
      setSelection(undefined);
    } else if (!selection.id && app.activeSessionId) {
      setSelection({ ...selection, id: app.activeSessionId });
    }
    if (draftKey && !drafts.current.has(draftKey)) {
      const next = new MobileMessageDraft();
      if (selection.copiedText) next.edit(selection.copiedText);
      drafts.current.set(draftKey, next);
      refreshDraft();
    }
  }, [selection, draftKey, roomId, app.activeSessionId, app.sessionCreationFailures]);

  useEffect(() => {
    if (app.status === "online") app.refreshSessions();
    // Mirrors the web client: pull the catalog whenever the socket comes online.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.status]);

  const [disconnectError, setDisconnectError] = useState(false);
  const logout = async () => {
    if (app.mobilePush && !(await app.mobilePush.update(null))) {
      setDisconnectError(true);
      return;
    }
    app.logout();
    onDisconnect();
  };

  if (app.accountAccessRequired) {
    return (
      <View style={[ui.screen, styles.center, { paddingTop: insets.top }]}>
        <Text style={ui.title}>{t("relayExpired")}</Text>
        <Text style={[ui.muted, styles.centerText]}>{t("relayReconnect")}</Text>
        <Pressable style={ui.button} onPress={() => onDisconnect()}>
          <Text style={ui.buttonText}>{t("returnToConnection")}</Text>
        </Pressable>
      </View>
    );
  }

  if (app.status === "unpaired") {
    return (
      <View style={[ui.screen, styles.center, { paddingTop: insets.top }]}>
        <Text style={ui.title}>{t("pairNeeded")}</Text>
        <Text style={[ui.muted, styles.centerText]}>{t("pairInstructions")}</Text>
        <Pressable style={ui.button} onPress={() => onDisconnect()}>
          <Text style={ui.buttonText}>{t("scanAgain")}</Text>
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
        onBack={() => {
          app.subagents?.close();
          if (roomId) app.leaveRoom?.();
          setSelection(undefined);
        }}
        onLogout={logout}
        onSwitchHost={() => onDisconnect()}
      />
      {origin && (
        <MobilePushSettings
          push={app.mobilePush}
          online={app.status === "online"}
          visible={view === "sessions"}
          origin={origin}
        />
      )}
      {disconnectError ? <Text style={styles.notice}>{t("pushDisconnectFailed")}</Text> : null}
      {origin && app.status === "online" && view === "sessions" ? (
        <View style={{ paddingHorizontal: 12, paddingBottom: 6 }}>
          <PhonePanelBrowser key={origin} origin={origin} workspace={app.activeCwd ?? undefined} />
        </View>
      ) : null}
      {app.notice ? <Text style={styles.notice}>{app.notice}</Text> : null}
      {view === "sessions" ? (
        <SessionList
          app={app}
          onOpen={(id) => {
            if (app.status !== "online") return;
            if (id ? app.selectSession(id) : app.newSession()) {
              setSelection({ id, creationFailures: app.sessionCreationFailures ?? 0 });
            }
          }}
        />
      ) : !roomId && app.subagents?.view?.kind === "session" ? (
        <SubagentScreen
          agents={app.subagents}
          view={app.subagents.view}
          parentItems={app.chat.items}
          activeSessionId={app.activeSessionId}
          online={app.status === "online"}
        />
      ) : conversationId && (roomId || sessionId === app.activeSessionId) && draft ? (
        <ChatView
          key={draftKey}
          app={app}
          sessionId={conversationId}
          roomId={roomId}
          composer={draft}
          refreshDraft={refreshDraft}
          bottomInset={insets.bottom}
          onNewNativeSession={
            origin && !roomId
              ? () => {
                  const cwd = app.activeCwd;
                  if (app.newSession(cwd === null ? { projectId: null } : cwd)) {
                    setSelection({
                      creationFailures: app.sessionCreationFailures ?? 0,
                      copiedText: draft.text,
                    });
                  }
                }
              : undefined
          }
          rememberScope={!!origin}
        />
      ) : (
        <ActivityIndicator accessibilityLabel={t("openingSession")} color={colors.muted} />
      )}
    </View>
  );
}

function Header({
  app,
  origin,
  view,
  onBack,
  onLogout,
  onSwitchHost,
}: {
  app: PhoneApp;
  origin?: string;
  view: "sessions" | "chat";
  onBack: () => void;
  onLogout: () => void;
  onSwitchHost: () => void;
}) {
  const { t } = usePhoneLanguage();
  const online = app.status === "online";
  const active = app.sessions.find((s) => s.id === app.activeSessionId);
  const title =
    view === "chat"
      ? app.activeRoomId
        ? app.activeRoom?.name || t("externalSession")
        : app.chat.title || active?.title || t("newChat")
      : app.deviceName || "CodeShell";
  return (
    <View style={styles.header}>
      {view === "chat" ? (
        <Pressable onPress={onBack} hitSlop={12} accessibilityLabel={t("backToSessions")}>
          <Text style={styles.headerAction}>{t("sessionsBack")}</Text>
        </Pressable>
      ) : null}
      <View style={{ flex: 1, marginHorizontal: 8 }}>
        <Text style={ui.title} numberOfLines={1}>
          {title}
        </Text>
        <View style={ui.row}>
          <View style={[styles.dot, { backgroundColor: online ? colors.ok : colors.warn }]} />
          <Text style={ui.muted} numberOfLines={1}>
            {origin
              ? t(STATUS_LABEL[app.status]) + " · " + origin.replace(/^https?:\/\//, "")
              : t("localDemo")}
          </Text>
        </View>
      </View>
      {origin &&
      online &&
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
          <Text style={styles.headerAction}>{t("subagent")}</Text>
        </Pressable>
      ) : null}
      {!origin ? (
        <Pressable onPress={onSwitchHost} hitSlop={8} accessibilityRole="button">
          <Text style={styles.headerAction}>{t("exitDemo")}</Text>
        </Pressable>
      ) : !online ? (
        <View style={ui.row}>
          <Pressable onPress={onSwitchHost} hitSlop={6} accessibilityRole="button">
            <Text style={[styles.headerAction, { marginRight: 12 }]}>{t("changeComputer")}</Text>
          </Pressable>
          <Pressable onPress={app.reconnectNow} hitSlop={12}>
            <Text style={styles.headerAction}>{t("reconnect")}</Text>
          </Pressable>
        </View>
      ) : view === "sessions" ? (
        <Pressable onPress={onLogout} hitSlop={12} accessibilityLabel={t("forgetComputer")}>
          <Text style={[styles.headerAction, { color: colors.muted }]}>{t("disconnect")}</Text>
        </Pressable>
      ) : null}
      <View style={{ marginLeft: 12 }}>
        <PhoneLanguageControl />
      </View>
    </View>
  );
}

function SessionList({ app, onOpen }: { app: PhoneApp; onOpen: (id?: string) => void }) {
  const { t } = usePhoneLanguage();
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
              {item.title || t("untitledSession")}
            </Text>
            <Text style={ui.muted}>{relativeTime(item.updatedAt, t)}</Text>
          </View>
          <Text style={[ui.muted, { marginTop: 2 }]} numberOfLines={1}>
            {projectName(item.cwd, t)}
            {item.model ? ` · ${item.model}` : ""}
          </Text>
        </Pressable>
      );
    },
    [app.unreadSessionIds, app.activeSessionId, app.status, onOpen],
  );

  return (
    <View style={{ flex: 1 }}>
      <Pressable
        style={[ui.button, { margin: 12 }]}
        onPress={() => onOpen()}
        disabled={app.status !== "online"}
      >
        <Text style={ui.buttonText}>{t("newChat")}</Text>
      </Pressable>
      <FlatList
        data={app.sessions}
        ListHeaderComponent={
          <>
            <CliSessionBrowser app={app} />
            <RoomApprovalInbox app={app} />
          </>
        }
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
                ? t("loadingSessions")
                : t("noSessions")
              : t("sessionsAfterConnect")}
          </Text>
        }
      />
    </View>
  );
}

function ChatView({
  app,
  sessionId,
  roomId,
  composer,
  refreshDraft,
  bottomInset,
  onNewNativeSession,
  rememberScope,
}: {
  app: PhoneApp;
  sessionId: string;
  roomId?: string;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  bottomInset: number;
  onNewNativeSession?: () => void;
  rememberScope: boolean;
}) {
  const { t } = usePhoneLanguage();
  const list = useRef<FlatList>(null);
  const atBottom = useRef(true);
  const { text: draft, sending } = composer;
  const hasInput = Boolean(draft.trim() || composer.attachments.length);
  const running = app.chat.run === "running" || app.chat.run === "waiting";
  const room = roomId && app.activeRoom?.id === roomId ? app.activeRoom : undefined;
  const kind = roomId ? "room" : "session";
  const loadingHistory = roomId ? app.loading.roomHistory || !room : app.loading.sessionHistory;
  const writable = !roomId || (!!room && !room.observing && !app.ccModeRequest);
  const online = app.status === "online";
  const canSend = online && writable && !loadingHistory;
  const approvals = app.approvals.filter((approval) =>
    roomId
      ? approval.roomId === roomId
      : !approval.roomId &&
        (!approval.sessionId || !app.activeSessionId || approval.sessionId === app.activeSessionId),
  );
  const queue = app.turnQueue;
  const queueId = queue?.target.kind === "room" ? queue.target.roomId : queue?.target.sessionId;

  useEffect(() => {
    if (composer.reconcile(app, sessionId, kind)) refreshDraft();
  }, [
    composer,
    app.chat,
    app.turnQueue,
    app.activeSessionId,
    app.activeRoomId,
    sessionId,
    kind,
    refreshDraft,
    sending,
  ]);

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    atBottom.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 80;
  };

  const send = () => {
    if (!canSend) return;
    atBottom.current = true;
    return composer.send(
      app.sendChat,
      sessionId,
      refreshDraft,
      room?.permissionMode ?? app.permissionMode,
      kind,
    );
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
      {room?.observing && <ObserveOnlyRoom app={app} />}
      {loadingHistory ? (
        <View style={[ui.row, styles.loading]}>
          <ActivityIndicator color={colors.muted} />
          <Text style={[ui.muted, { marginLeft: 8 }]}>{t("loadingSession")}</Text>
        </View>
      ) : null}
      <FlatList
        ref={list}
        style={{ flex: 1 }}
        data={app.chat.items}
        keyExtractor={(item) =>
          item.kind === "tool" && (item.sourceRunId || item.agentId)
            ? JSON.stringify([item.sourceRunId, item.agentId, item.id])
            : item.id
        }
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
                {app.historyLoadingEarlier ? t("loading") : t("loadEarlier")}
              </Text>
            </Pressable>
          ) : undefined
        }
        ListEmptyComponent={
          loadingHistory || room?.observing ? undefined : (
            <Text style={[ui.muted, styles.centerText]}>{t("startWithMessage")}</Text>
          )
        }
        keyboardDismissMode="interactive"
      />
      {approvals.map((approval) => (
        <ApprovalCard
          key={approval.requestId}
          approval={approval}
          online={app.status === "online"}
          keepWaiting={app.keepWaitingApproval}
          rememberScope={rememberScope}
          respond={(id, decision, options) => {
            if (approval.roomId) {
              app.respondCcApproval?.(
                approval.roomId,
                id,
                decision === "approve"
                  ? { behavior: "allow", ...(options?.answer ? { answer: options.answer } : {}) }
                  : { behavior: "deny", message: t("userDenied") },
              );
            } else app.respondApproval(id, decision, options);
          }}
          respondQuestions={
            approval.roomId
              ? (answers) => {
                  app.respondCcApproval?.(approval.roomId!, approval.requestId, {
                    behavior: "allow",
                    answers,
                  });
                }
              : undefined
          }
        />
      ))}
      {queue?.target.kind === kind &&
        queueId === sessionId &&
        queue.entries
          .filter(
            (entry) =>
              entry.ownDevice && (entry.status === "draft" || entry.status === "uncertain"),
          )
          .map((entry) => (
            <View key={entry.id} style={{ paddingHorizontal: 12, paddingVertical: 6 }}>
              <Text style={ui.muted} numberOfLines={2}>
                {entry.status === "draft" ? t("draftToRetry") : t("checkingDelivery")} ·{" "}
                {entry.text || t("image")}
              </Text>
              {entry.status === "draft" && (
                <Pressable
                  accessibilityRole="button"
                  style={ui.ghostButton}
                  disabled={!canSend}
                  onPress={() => app.retryQueuedTurn?.(entry.id)}
                >
                  <Text style={ui.ghostText}>{t("retrySend")}</Text>
                </Pressable>
              )}
            </View>
          ))}
      {rememberScope &&
        (room
          ? app.setCcRoomPermissionMode || app.ccRoomModelSelection
          : app.setPermissionMode) && (
          <ChatSettings
            app={app}
            sessionId={sessionId}
            composer={composer}
            onChange={refreshDraft}
            onNewNativeSession={onNewNativeSession}
          />
        )}
      {rememberScope && writable && (
        <ImageAttachments draft={composer} online={canSend} onChange={refreshDraft} />
      )}
      <View style={[styles.composer, { paddingBottom: Math.max(bottomInset, 8) }]}>
        <TextInput
          style={[ui.input, styles.composerInput]}
          value={draft}
          editable={writable}
          onChangeText={(text) => {
            composer.edit(text);
            refreshDraft();
          }}
          placeholder={
            room?.observing
              ? t("observeMode")
              : !online
                ? t("sendAfterReconnect")
                : room?.kind === "codex"
                  ? t("messageCodex")
                  : room
                    ? t("messageClaude")
                    : t("messageCodeshell")
          }
          placeholderTextColor={colors.muted}
          multiline
          accessibilityLabel={t("messageInput")}
        />
        {running && !hasInput ? (
          <Pressable
            style={[ui.button, styles.sendButton, { backgroundColor: colors.err }]}
            disabled={!online || !writable}
            onPress={app.stopRun}
          >
            <Text style={ui.buttonText}>{t("stop")}</Text>
          </Pressable>
        ) : (
          <Pressable
            style={[ui.button, styles.sendButton, (!hasInput || !canSend) && { opacity: 0.5 }]}
            onPress={send}
            disabled={!hasInput || !canSend || sending}
            accessibilityLabel={t("send")}
          >
            <Text style={ui.buttonText}>{sending ? "…" : t("send")}</Text>
          </Pressable>
        )}
      </View>
    </KeyboardAvoidingView>
  );
}

function ObserveOnlyRoom({ app }: { app: PhoneApp }) {
  const { t } = usePhoneLanguage();
  const [confirm, setConfirm] = useState(false);
  const pending = !!app.ccModeRequest?.takeOver;
  const disabled = app.status !== "online" || pending;
  return (
    <View style={styles.observer}>
      <Text style={ui.text}>{t("observingExternal")}</Text>
      {app.takeOverCcRoom &&
        (confirm ? (
          <>
            <Text style={ui.muted}>{t("takeoverDetails")}</Text>
            <View style={styles.observerActions}>
              <Pressable
                accessibilityRole="button"
                style={ui.ghostButton}
                onPress={() => setConfirm(false)}
              >
                <Text style={ui.ghostText}>{t("cancel")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                style={ui.button}
                disabled={disabled}
                onPress={() => {
                  setConfirm(false);
                  app.takeOverCcRoom?.();
                }}
              >
                <Text style={ui.buttonText}>{t("confirmTakeover")}</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <Pressable
            accessibilityRole="button"
            style={ui.ghostButton}
            disabled={disabled}
            onPress={() => setConfirm(true)}
          >
            <Text style={ui.ghostText}>{pending ? t("takingOver") : t("takeover")}</Text>
          </Pressable>
        ))}
      {app.ccTakeOverError ? (
        <Text accessibilityRole="alert" style={ui.muted}>
          {app.ccTakeOverError}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  observer: { paddingHorizontal: 12, paddingVertical: 8, gap: 8 },
  observerActions: { ...ui.row, gap: 8 },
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
