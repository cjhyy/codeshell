import Feather from "@expo/vector-icons/Feather";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileTurnQueueEntry, MobileTurnQueueState } from "@cjhyy/code-shell-core";
import { invokeRoomQueueControl } from "@codeshell/web/hooks/roomQueueControl";
import type { PhoneApp } from "./demo-app";
import { usePhoneLanguage } from "./phone-language";
import type { PhoneMessageKey } from "./phone-messages";
import { RoomQueueFrame, roomQueueStamp, roomQueueView, sessionQueueView } from "./room-queue-view";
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
type QueueAction =
  | { type: "queue.resume" }
  | { type: "queue.cancel" | "queue.retry"; entryId: string };
/** Sends one control for exactly the snapshot that rendered it; false when it is stale. */
type InvokeQueueControl = (
  state: MobileTurnQueueState,
  action: QueueAction,
  invoke: () => void,
) => boolean;

export function RoomTurnQueue({ app, roomId }: { app: PhoneApp; roomId: string }) {
  const view = roomQueueView(app, roomId);
  const room = view?.room;
  const identity = room
    ? [room.id, room.kind, room.cwd, room.sessionId, room.modelKey, room.permissionMode]
    : [];
  return (
    <TurnQueuePanel
      app={app}
      view={view}
      scope={roomId}
      identity={identity}
      invokeControl={invokeRoomQueueControl}
    />
  );
}

/**
 * Every input this device queued on the visible Session: queued, waiting (with
 * the Host's reason), failed, being submitted, or awaiting a delivery check.
 * Without it an admitted input that has not run yet had no visible trace.
 */
export function SessionTurnQueue({
  app,
  sessionId,
  copy,
}: {
  app: PhoneApp;
  sessionId: string;
  copy?: (value: string) => boolean;
}) {
  const view = sessionQueueView(app, sessionId);
  // The shared controls act on the app's current target, which is this
  // Session while its snapshot is the one on screen. The frame still refuses a
  // press from a render the Host has since replaced.
  const invokeControl: InvokeQueueControl = (state, _action, invoke) => {
    if (app.turnQueue !== state) return false;
    invoke();
    return true;
  };
  return (
    <TurnQueuePanel
      app={app}
      view={view}
      scope={sessionId}
      copy={copy}
      identity={[sessionId]}
      invokeControl={invokeControl}
    />
  );
}

function TurnQueuePanel({
  app,
  view,
  scope,
  identity,
  invokeControl,
  copy,
}: {
  copy?: (value: string) => boolean;
  app: PhoneApp;
  view:
    | {
        state: MobileTurnQueueState;
        entries: MobileTurnQueueEntry[];
        canControl: boolean;
        canResume: boolean;
        unproven: boolean;
      }
    | undefined;
  /** Room or Session ID: an expanded item belongs to one conversation. */
  scope: string;
  identity: readonly unknown[];
  invokeControl: InvokeQueueControl;
}) {
  const { t } = usePhoneLanguage();
  const { state, entries = [], canControl = false, canResume, unproven } = view ?? {};
  const stamp = state ? JSON.stringify([roomQueueStamp(state), identity]) : "";
  const frame = useMemo(() => new RoomQueueFrame(canControl), [stamp, canControl]);
  useLayoutEffect(() => frame.mount(), [frame]);
  const pending = useRef<Pending>(undefined);
  const [, showPending] = useState<Pending>();
  const [feedback, setFeedback] = useState<{ frame: RoomQueueFrame; key: PhoneMessageKey }>();
  const [expanded, setExpanded] = useState<{ scope: string; epoch: string; entryId: string }>();

  const [opened, setOpened] = useState<{ scope: string; epoch: string }>();
  useEffect(() => {
    if (!entries.length) {
      setOpened(undefined);
      setExpanded(undefined);
    }
  }, [entries.length]);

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
          ? invokeControl(state, { type: action }, () => app.resumeTurnQueue?.())
          : !!entryId &&
            invokeControl(state, { type: action, entryId }, () => {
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
    state.paused === "uncertain" || unproven
      ? "roomQueueCheckHistory"
      : state.paused === "failed"
        ? "roomQueueFailedPause"
        : state.paused === "stopped"
          ? "roomQueueStopped"
          : undefined;

  const count = t(app.moveQueuedTurn ? "sessionQueueCount" : "roomQueueOwnCount", {
    count: entries.length,
  });
  const head = entries[0]!;
  const compact =
    !note &&
    !busy &&
    feedback?.frame !== frame &&
    entries.every(
      (entry) =>
        entry.status === "queued" &&
        entry.ownDevice &&
        !entry.held &&
        !entry.removable &&
        !entry.message,
    );
  const open = opened?.scope === scope && opened.epoch === state.epoch;
  const guide = state.target.kind === "session" && app.guideQueued && (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={t(entries.length > 1 ? "guideAllHint" : "guideHint")}
      disabled={disabled}
      style={ui.ghostButton}
      onPress={() => {
        if (frame.canRun() && app.turnQueue === state) app.guideQueued?.();
      }}
    >
      <Text style={ui.ghostText}>{t(entries.length > 1 ? "guideAll" : "guideTurn")}</Text>
    </Pressable>
  );
  if (compact && !open) {
    const preview =
      head.text.trim() || t("roomQueueAttachments", { count: head.attachments.length });
    return (
      <View style={[styles.container, styles.heading]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("expandQueue", { count: entries.length })}
        accessibilityState={{ expanded: false }}
        style={[styles.toggle, { flex: 1 }]}
        onPress={() => setOpened({ scope, epoch: state.epoch })}
      >
        <Feather name="clock" size={15} color={colors.muted} />
        <Text style={ui.text}>{count}</Text>
        <Text numberOfLines={1} style={[ui.muted, styles.body]}>
          {preview}
        </Text>
        <Feather name="chevron-up" size={18} color={colors.muted} />
      </Pressable>
      {guide}
      </View>
    );
  }
  return (
    <View style={styles.container}>
      <View style={styles.heading}>
        {compact ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("collapseQueue")}
            accessibilityState={{ expanded: true }}
            style={[styles.toggle, { flex: 1, justifyContent: "space-between" }]}
            onPress={() => setOpened(undefined)}
          >
            <Text style={ui.text}>{count}</Text>
            <Feather name="chevron-down" size={18} color={colors.muted} />
          </Pressable>
        ) : (
          <Text accessibilityRole="header" style={ui.text}>
            {count}
          </Text>
        )}
        {guide}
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
      {compact && state.target.kind === "session" && app.moveQueuedTurn && (
        <Text style={ui.muted}>{t(state.hostDispatch ? "sessionQueueHost" : "sessionQueueKeepOpen")}</Text>
      )}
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
            expanded?.scope === scope &&
            expanded.epoch === state.epoch &&
            expanded.entryId === entry.id;
          return (
            <View key={entry.id} style={styles.item}>
              <View style={styles.body}>
                {/* Waiting its turn is what the heading says; name only another state. */}
                {entry.status !== "queued" && (
                  <Text accessibilityRole="header" style={ui.muted}>
                    {t("roomQueueItemState", { number: index + 1, state: t(status[entry.status]) })}
                  </Text>
                )}
                {entry.text ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t(full ? "collapseMessage" : "showMessage")}
                    accessibilityState={{ expanded: full }}
                    onPress={() =>
                      setExpanded(
                        full ? undefined : { scope, epoch: state.epoch, entryId: entry.id },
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
                {entry.held && <Text style={ui.muted}>{t("queueDeviceRemoved")}</Text>}
                {entry.wait && (
                  <Text style={ui.muted}>
                    {t(entry.wait === "insert" ? "queueInserting" : "queueNeedsWindow")}
                  </Text>
                )}
                {entry.removable && !entry.held && (
                  <Text style={ui.muted}>{t("sessionQueueOrphaned")}</Text>
                )}
                {app.moveQueuedTurn && !entry.ownDevice && (
                  <Text style={ui.muted}>
                    {t(
                      entry === state.entries[0] &&
                        !state.hostDispatch &&
                        entry.status === "queued" &&
                        !entry.held &&
                        !entry.removable &&
                        !state.paused
                        ? "sessionQueueOtherHead"
                        : "sessionQueueOther",
                    )}
                  </Text>
                )}
              </View>
              <View style={styles.actions}>
                {entry.copyable && copy && app.copyQueuedText && (
                  <Pressable
                    accessibilityRole="button"
                    style={ui.ghostButton}
                    disabled={disabled}
                    onPress={async () => {
                      if (!frame.canRun() || app.turnQueue !== state) return;
                      try {
                        const value = await app.copyQueuedText!(entry.id);
                        if (frame.canRun() && !copy(value))
                          setFeedback({ frame, key: "queueDraftBusy" });
                      } catch {
                        if (frame.canRun()) setFeedback({ frame, key: "roomQueueUnconfirmed" });
                      }
                    }}
                  >
                    <Text style={ui.ghostText}>{t("queueCopyDraft")}</Text>
                  </Pressable>
                )}
                {app.moveQueuedTurn &&
                  !entry.held &&
                  !entries[index - 1]?.held &&
                  index > 0 &&
                  entry.status === "queued" &&
                  entries[index - 1]?.status === "queued" && (
                    <Pressable
                      accessibilityRole="button"
                      disabled={disabled}
                      style={ui.ghostButton}
                      accessibilityLabel={t("sessionQueueMoveUp", { number: index + 1 })}
                      onPress={() => {
                        if (frame.canRun() && app.turnQueue === state)
                          app.moveQueuedTurn?.(entry.id, state.entries.indexOf(entry) - 1);
                      }}
                    >
                      <Text style={ui.ghostText}>↑</Text>
                    </Pressable>
                  )}
                {app.cancelQueuedTurn &&
                  entry.status !== "dispatching" &&
                  (app.moveQueuedTurn
                    ? entry.status !== "uncertain" || entry.removable
                    : entry.ownDevice) && (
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
                {(entry.status === "draft" || entry.retryable) && app.retryQueuedTurn && (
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
  toggle: { ...ui.row, minHeight: 44, gap: 8 },
  heading: { ...ui.row, justifyContent: "space-between", flexWrap: "wrap" },
  list: { maxHeight: 144, flexGrow: 0 },
  item: { flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 6 },
  body: { flex: 1, minWidth: 0, gap: 3 },
  actions: { ...ui.row, gap: 8 },
});
