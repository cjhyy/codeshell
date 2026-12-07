import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type NativeSyntheticEvent,
  type NativeScrollEvent,
} from "react-native";
import type { PhoneApp } from "./demo-app";
import type { MobileMessageDraft } from "./message-draft";
import { usePhoneLanguage } from "./phone-language";
import { ChatItemView } from "./ChatItemView";
import { ApprovalCard } from "./ApprovalCard";
import { SessionChatControls } from "./SessionChatControls";
import { ImageAttachments } from "./ImageAttachments";
import { colors, ui } from "./theme";

export function PhoneConversation({
  app,
  sessionId,
  roomId,
  composer,
  refreshDraft,
  bottomInset,
  rememberScope,
}: {
  app: PhoneApp;
  sessionId: string;
  roomId?: string;
  composer: MobileMessageDraft;
  refreshDraft: () => void;
  bottomInset: number;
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
          <SessionChatControls
            app={app}
            sessionId={sessionId}
            composer={composer}
            onChange={refreshDraft}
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
