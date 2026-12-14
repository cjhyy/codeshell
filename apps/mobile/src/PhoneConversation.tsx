import { historyPaging, LatestMessageButton } from "./HistoryPaging";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import type { PhoneApp } from "./demo-app";
import type { MobileMessageDraft } from "./message-draft";
import { usePhoneLanguage } from "./phone-language";
import { ChatItemView, transcriptRows, transcriptKey, type TranscriptRow } from "./ChatItemView";
import { RoomDetailContext } from "./RoomToolDetail";
import { ApprovalCard } from "./ApprovalCard";
import { SessionChatControls } from "./SessionChatControls";
import { PhoneComposer } from "./PhoneComposer";
import { RoomTurnQueue } from "./RoomTurnQueue";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import { colors, ui } from "./theme";
import { transcriptPaint, useInvertedChatScroll } from "./inverted-chat-scroll";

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
  const list = useRef<FlatList<TranscriptRow>>(null);
  const { sending } = composer;
  const running = app.chat.run === "running" || app.chat.run === "waiting";
  const rows = useMemo(
    () => transcriptRows(app.chat.items, running).reverse(),
    [app.chat.items, running],
  );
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

  // Newest first: offset zero of the inverted list is the live tail, so the
  // first rendered batch is the latest messages instead of the oldest ones.
  const scroll = useInvertedChatScroll();
  const observedQuestionHint = room?.observing
    ? app.takeOverCcRoom
      ? "terminalThenTakeOver"
      : "terminal"
    : undefined;
  const renderItem = useCallback(
    ({ item }: { item: TranscriptRow }) => (
      <ChatItemView
        item={item}
        previews={
          item.kind === "user" && item.clientMessageId
            ? composer.sentPreviews.get(item.clientMessageId)
            : undefined
        }
        load={app.loadHistoryDetail}
        observedQuestionHint={observedQuestionHint}
      />
    ),
    [observedQuestionHint, app.loadHistoryDetail, composer],
  );

  // Room tool cards read their stored bodies through this room's scope only.
  const roomDetails = useMemo(
    () => (roomId ? { roomId, reads: app.roomItemDetails } : undefined),
    [roomId, app.roomItemDetails],
  );

  const send = () => {
    if (!canSend) return;
    list.current?.scrollToOffset({ offset: 0, animated: false });
    return composer.send(
      app.sendChat,
      sessionId,
      refreshDraft,
      room?.permissionMode ?? app.permissionMode,
      kind,
    );
  };

  return (
    <KeyboardAvoidingBox style={{ flex: 1 }}>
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
      <RoomDetailContext.Provider value={roomDetails}>
        <FlatList
          {...transcriptPaint(roomId ?? sessionId, loadingHistory)}
          ref={list}
          inverted
          maintainVisibleContentPosition={scroll.maintainVisibleContentPosition}
          style={{ flex: 1 }}
          data={rows}
          contentContainerStyle={{ flexGrow: 1, justifyContent: "flex-end", paddingVertical: 8 }}
          keyExtractor={transcriptKey}
          renderItem={renderItem}
          keyboardShouldPersistTaps="handled"
          onScroll={scroll.onScroll}
          scrollEventThrottle={64}
          {...historyPaging(app, loadingHistory)}
          ListEmptyComponent={
            loadingHistory || room?.observing ? undefined : (
              <Text style={[ui.muted, styles.centerText]}>{t("startWithMessage")}</Text>
            )
          }
          keyboardDismissMode="interactive"
        />
      </RoomDetailContext.Provider>
      {scroll.scrolledUp && (
        <LatestMessageButton
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
        />
      )}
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
      {roomId && <RoomTurnQueue app={app} roomId={roomId} />}
      {!roomId &&
        queue?.target.kind === "session" &&
        queue.target.sessionId === sessionId &&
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
      <PhoneComposer
        draft={composer}
        online={canSend}
        editable={writable}
        attachments={rememberScope && writable}
        onChange={refreshDraft}
        bottomInset={bottomInset}
        onSend={send}
        onStop={app.stopRun}
        canStop={running && online && writable}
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
      />
    </KeyboardAvoidingBox>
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
});
