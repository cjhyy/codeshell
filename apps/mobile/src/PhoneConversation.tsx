import Feather from "@expo/vector-icons/Feather";
import { historyPaging, LatestMessageButton } from "./HistoryPaging";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { PhoneApp } from "./demo-app";
import type { MobileMessageDraft } from "./message-draft";
import { usePhoneLanguage } from "./phone-language";
import {
  ChatItemView,
  TranscriptError,
  transcriptRows,
  transcriptKey,
  type TranscriptRow,
} from "./ChatItemView";
import { WorkSessionTranscript, type ShowLatest } from "./WorkSessionTranscript";
import { workSelectionRunning } from "@codeshell/web/hooks/mobileSessionReads";
import { ApprovalCard } from "./ApprovalCard";
import { SessionChatControls } from "./SessionChatControls";
import { ReadStatus } from "./ReadStatus";
import { PhoneComposer } from "./PhoneComposer";
import { RoomTurnQueue, SessionTurnQueue } from "./RoomTurnQueue";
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
  const latest: ShowLatest = useRef(null);
  const { sending } = composer;
  const read = app.workSessionRead;
  const roomSessionId = roomId ? "room-" + roomId : undefined;
  const selection = read?.selection?.sessionId === roomSessionId ? read?.selection : undefined;
  const running = roomId
    ? workSelectionRunning(selection, roomSessionId)
    : app.chat.run === "running" || app.chat.run === "waiting";
  const rows = useMemo(
    () => transcriptRows(app.chat.items, running).reverse(),
    [app.chat.items, running],
  );
  const room = roomId && app.activeRoom?.id === roomId ? app.activeRoom : undefined;
  const kind = roomId ? "room" : "session";
  const state = selection?.session;
  const writerDiagnostic = (state?.status?.link ?? state?.session?.link) === "occupied";
  const loadingHistory = roomId ? app.loading.roomOpening || !room : app.loading.sessionHistory;
  const readOnly =
    room?.observing &&
    composer.empty &&
    !composer.locked &&
    !composer.sending &&
    !composer.awaiting.length &&
    !composer.unsent.length;
  const writable = !roomId || (!!room && !room.observing && !app.ccModeRequest);
  const online = app.status === "online";
  const blocked = app.roomWriter?.writer === "occupied" || (writerDiagnostic && !app.roomWriter);
  const canSend = online && writable && !loadingHistory && (!blocked || composer.deliveryUncertain);
  const approvals = app.approvals.filter((approval) =>
    roomId
      ? approval.roomId === roomId
      : !approval.roomId &&
        (!approval.sessionId || !app.activeSessionId || approval.sessionId === app.activeSessionId),
  );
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

  useEffect(() => {
    if (online && roomId && !loadingHistory && !running)
      void composer.verify(app.checkDelivery, "room", roomId, refreshDraft);
  }, [
    composer,
    composer.deliveryUncertain,
    online,
    roomId,
    loadingHistory,
    running,
    app.checkDelivery,
    refreshDraft,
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
        observedQuestionHint={observedQuestionHint}
      />
    ),
    [observedQuestionHint, composer],
  );

  const send = () => {
    if (!canSend) return;
    // A room is shown by the work transcript, which has its own list.
    if (roomId) latest.current?.();
    else list.current?.scrollToOffset({ offset: 0, animated: false });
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
      {roomId && !online && (
        <ReadStatus
          text={t(app.status === "offline" ? "homeLastSync" : "connectingComputer")}
          retry={app.status === "offline" ? app.reconnectNow : undefined}
          busy={app.status !== "offline"}
        />
      )}
      {/* Unmount writer controls on disconnect so a takeover confirmation cannot outlive its connection. */}
      {online && room && !readOnly && (room.observing || app.roomWriter || writerDiagnostic) && (
        <RoomWriterStatus
          key={JSON.stringify([room.id, room.sessionId, room.observing])}
          app={app}
        />
      )}
      {loadingHistory && !roomId ? (
        <View style={[ui.row, styles.loading]}>
          <ActivityIndicator color={colors.muted} />
          <Text style={[ui.muted, { marginLeft: 8 }]}>{t("loadingSession")}</Text>
        </View>
      ) : null}
      {roomId ? (
        read && (
          <WorkSessionTranscript
            key={roomId}
            read={read}
            selection={selection}
            latest={latest}
            openSubagent={
              app.subagents
                ? (item) => app.subagents?.open("room-" + roomId, item.itemId)
                : undefined
            }
          />
        )
      ) : (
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
      )}
      {!roomId && scroll.scrolledUp && (
        <LatestMessageButton
          onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
        />
      )}
      {approvals.length > 0 && (
        <ScrollView style={{ maxHeight: "42%", flexGrow: 0 }} keyboardShouldPersistTaps="handled">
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
                      ? {
                          behavior: "allow",
                          ...(options?.answer ? { answer: options.answer } : {}),
                        }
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
        </ScrollView>
      )}
      {roomId && <RoomTurnQueue app={app} roomId={roomId} />}
      {!roomId && (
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
      )}
      {room && readOnly ? (
        <ScrollView
          style={{ flexGrow: 0, maxHeight: "45%" }}
          contentContainerStyle={{ paddingBottom: bottomInset }}
        >
          {online && <RoomWriterStatus key={JSON.stringify([room.id, room.sessionId])} app={app} />}
        </ScrollView>
      ) : (
        <PhoneComposer
          maxUploadBytes={app.largeUploads?.maxBytes}
          commands={
            app.composerCatalog?.commands && composer.model?.kind !== "external"
              ? { target: app.composerCatalog.target, commands: app.composerCatalog.commands }
              : undefined
          }
          target={room ? { id: room.id, kind: room.kind } : undefined}
          controls={
            rememberScope &&
            room && (
              <SessionChatControls
                approval={app.composerApproval}
                app={app}
                sessionId={sessionId}
                composer={composer}
                onChange={refreshDraft}
              />
            )
          }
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
      )}
    </KeyboardAvoidingBox>
  );
}

function RoomWriterStatus({ app }: { app: PhoneApp }) {
  const { t } = usePhoneLanguage();
  const [confirm, setConfirm] = useState(false);
  const pending = !!app.ccModeRequest?.takeOver;
  const [checking, setChecking] = useState(false);
  const status = app.roomWriter;
  const occupied = status?.writer === "occupied";
  const busy = status?.writer === "busy";
  const observing = app.activeRoom?.observing;
  const disabled = app.status !== "online" || pending || checking || occupied || busy;
  return (
    <View style={styles.observer}>
      {observing && (
        <View style={[ui.row, { gap: 10 }]}>
          <Feather name="eye" size={18} color={colors.muted} />
          <Text style={[ui.muted, { flex: 1 }]} accessibilityLabel={t("observingExternal")}>
            {t("observeMode")}
          </Text>
          {app.takeOverCcRoom && !confirm && (
            <Pressable
              accessibilityRole="button"
              style={[ui.ghostButton, { maxWidth: "70%" }]}
              disabled={disabled}
              onPress={() => setConfirm(true)}
            >
              <Text style={[ui.ghostText, { color: disabled ? colors.muted : colors.accent }]}>
                {pending ? t("takingOver") : t("takeover")}
              </Text>
            </Pressable>
          )}
        </View>
      )}
      {occupied ? (
        <TranscriptError
          text={t(observing ? "writerOccupied" : "writerRefusal")}
          detail={status?.diagnostic}
        />
      ) : (
        status && (
          <Text accessibilityLiveRegion="polite" style={ui.muted}>
            {t(busy ? "writerBusy" : status.writer === "clear" ? "writerClear" : "writerUnknown")}
          </Text>
        )
      )}
      {app.checkRoomWriter && (
        <Pressable
          accessibilityRole="button"
          style={ui.ghostButton}
          disabled={app.status !== "online" || pending || checking}
          onPress={async () => {
            setConfirm(false);
            setChecking(true);
            try {
              await app.checkRoomWriter?.();
            } finally {
              setChecking(false);
            }
          }}
        >
          <Text style={ui.ghostText}>{t(checking ? "checkingWriter" : "checkWriter")}</Text>
        </Pressable>
      )}
      {observing && app.takeOverCcRoom && confirm && (
        <>
          <Text style={ui.muted}>
            {t(app.activeRoom?.kind === "codex" ? "takeoverCodex" : "takeoverDetails")}
          </Text>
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
      )}
      {app.ccTakeOverError ? (
        <Text accessibilityRole="alert" style={ui.muted}>
          {app.ccTakeOverError}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  observer: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 10,
    backgroundColor: colors.panel,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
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
