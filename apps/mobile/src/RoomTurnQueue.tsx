import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileTurnQueueEntry } from "@cjhyy/code-shell-core";
import { invokeRoomQueueControl } from "@codeshell/web/hooks/roomQueueControl";
import type { PhoneApp } from "./demo-app";
import { usePhoneLanguage } from "./phone-language";
import type { PhoneMessageKey } from "./phone-messages";
import { RoomQueueFrame, roomQueueStamp, roomQueueView } from "./room-queue-view";
import { colors, ui } from "./theme";

const status: Record<MobileTurnQueueEntry["status"], PhoneMessageKey> = {
  queued: "roomQueueQueued",
  waiting: "roomQueueWaiting",
  dispatching: "roomQueueDispatching",
  failed: "roomQueueFailed",
  draft: "draftToRetry",
  uncertain: "checkingDelivery",
};
type Pending = { frame: RoomQueueFrame; notice: PhoneApp["notice"] };

export function RoomTurnQueue({ app, roomId }: { app: PhoneApp; roomId: string }) {
  const { t } = usePhoneLanguage();
  const view = roomQueueView(app, roomId);
  const { state, room, entries = [], canControl = false, canResume } = view ?? {};
  const roomIdentity = room
    ? [room.id, room.kind, room.cwd, room.sessionId, room.modelKey, room.permissionMode]
    : [];
  const stamp = state ? JSON.stringify([roomQueueStamp(state), roomIdentity]) : "";
  const frame = useMemo(() => new RoomQueueFrame(canControl), [stamp, canControl]);
  useLayoutEffect(() => frame.mount(), [frame]);
  const pending = useRef<Pending>(undefined);
  const [, showPending] = useState<Pending>();
  const [feedback, setFeedback] = useState<{ frame: RoomQueueFrame; key: PhoneMessageKey }>();
  const [expanded, setExpanded] = useState<{ roomId: string; epoch: string; entryId: string }>();

  const busy = pending.current?.frame === frame && pending.current.notice === app.notice;
  useEffect(() => {
    if (!busy) return;
    const request = pending.current;
    const timer = setTimeout(() => {
      if (pending.current !== request || !frame.canRun()) return;
      pending.current = undefined;
      showPending(undefined);
      setFeedback({ frame, key: "roomQueueUnconfirmed" });
    }, 5000);
    return () => clearTimeout(timer);
  }, [busy, frame]);

  if (!state || !entries.length) return null;
  const disabled = !canControl || busy;
  const perform = (action: "queue.resume" | "queue.cancel" | "queue.retry", entryId?: string) => {
    if (
      !frame.canRun() ||
      (pending.current?.frame === frame && pending.current.notice === app.notice)
    )
      return;
    const request = { frame, notice: app.notice };
    pending.current = request;
    showPending(request);
    setFeedback(undefined);
    try {
      const sent =
        action === "queue.resume"
          ? invokeRoomQueueControl(state, { type: action }, () => app.resumeTurnQueue?.())
          : !!entryId &&
            invokeRoomQueueControl(state, { type: action, entryId }, () => {
              if (action === "queue.cancel") app.cancelQueuedTurn?.(entryId);
              else app.retryQueuedTurn?.(entryId);
            });
      if (sent) return;
    } catch {
      // A synchronous transport refusal has no confirmed effect.
    }
    pending.current = undefined;
    showPending(undefined);
    setFeedback({ frame, key: "roomQueueChanged" });
  };

  const note =
    state.paused === "uncertain" || state.entries.some((entry) => entry.status === "uncertain")
      ? "roomQueueCheckHistory"
      : state.paused === "failed"
        ? "roomQueueFailedPause"
        : state.paused === "stopped"
          ? "roomQueueStopped"
          : undefined;

  return (
    <View style={styles.container}>
      <View style={styles.heading}>
        <Text accessibilityRole="header" style={ui.text}>
          {t("roomQueueOwnCount", { count: entries.length })}
        </Text>
        {canResume && app.resumeTurnQueue && (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            disabled={disabled}
            style={ui.ghostButton}
            onPress={() => perform("queue.resume")}
          >
            <Text style={ui.ghostText}>
              {t(state.paused === "failed" ? "roomQueueRetryAndResume" : "roomQueueResume")}
            </Text>
          </Pressable>
        )}
      </View>
      {note && (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {t(note)}
        </Text>
      )}
      {busy && (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {t("roomQueueConfirming")}
        </Text>
      )}
      {feedback?.frame === frame && (
        <Text accessibilityRole="alert" style={ui.muted}>
          {t(feedback.key)}
        </Text>
      )}
      <ScrollView style={styles.list} nestedScrollEnabled keyboardShouldPersistTaps="handled">
        {entries.map((entry, index) => {
          const full =
            expanded?.roomId === roomId &&
            expanded.epoch === state.epoch &&
            expanded.entryId === entry.id;
          return (
            <View key={entry.id} style={styles.item}>
              <Text accessibilityRole="header" style={ui.muted}>
                {t("roomQueueItemState", { number: index + 1, state: t(status[entry.status]) })}
              </Text>
              {entry.text ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t(full ? "collapseMessage" : "showMessage")}
                  accessibilityState={{ expanded: full }}
                  onPress={() =>
                    setExpanded(
                      full ? undefined : { roomId, epoch: state.epoch, entryId: entry.id },
                    )
                  }
                >
                  <Text selectable={full} numberOfLines={full ? undefined : 2} style={ui.text}>
                    {entry.text}
                  </Text>
                </Pressable>
              ) : null}
              {entry.attachments.length > 0 && (
                <Text style={ui.muted}>
                  {t("roomQueueAttachments", { count: entry.attachments.length })}
                </Text>
              )}
              {entry.message && <Text style={ui.muted}>{entry.message}</Text>}
              <View style={styles.actions}>
                {app.cancelQueuedTurn && entry.status !== "dispatching" && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("roomQueueCancelItem", { number: index + 1 })}
                    accessibilityState={{ disabled }}
                    disabled={disabled}
                    style={ui.ghostButton}
                    onPress={() => perform("queue.cancel", entry.id)}
                  >
                    <Text style={ui.ghostText}>{t("roomQueueCancelOne")}</Text>
                  </Pressable>
                )}
                {entry.status === "draft" && app.retryQueuedTurn && (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled }}
                    disabled={disabled}
                    style={ui.ghostButton}
                    onPress={() => perform("queue.retry", entry.id)}
                  >
                    <Text style={ui.ghostText}>{t("retrySend")}</Text>
                  </Pressable>
                )}
              </View>
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  heading: { ...ui.row, justifyContent: "space-between", flexWrap: "wrap" },
  list: { maxHeight: 144, flexGrow: 0 },
  item: { gap: 3, paddingVertical: 6 },
  actions: { ...ui.row, gap: 8, flexWrap: "wrap" },
});
