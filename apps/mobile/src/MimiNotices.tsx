import { usePhoneLanguage } from "./phone-language";
import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ApprovalCard } from "./ApprovalCard";
import { mimiWork } from "./mimi-conversation";
import type { MimiChatView } from "./mimi-chat";
import { MarkdownBody } from "./MarkdownBody";
import type { MimiNotice, MimiRowNote } from "./mimi-conversation";
import { formatSessionListTime } from "./session-activity";
import { colors, ui } from "./theme";

const SEEN_KEY = "codeshell.mimi.noticesSeenAt";

export const NOTE_COLORS: Record<MimiRowNote["tone"], string> = {
  muted: colors.muted,
  ok: colors.ok,
  warn: colors.warn,
  err: colors.err,
};

/** Whether a notice arrived after the page was last opened, remembered across launches. */
export function useNoticesSeen(notices: readonly MimiNotice[]) {
  const latest = notices[0]?.at ?? 0;
  const [seenAt, setSeenAt] = useState<number>();
  useEffect(() => {
    void AsyncStorage.getItem(SEEN_KEY).then(
      (value) => setSeenAt(Number(value) || 0),
      () => setSeenAt(0),
    );
  }, []);
  const markSeen = useCallback(() => {
    if (!latest) return;
    setSeenAt(latest);
    void AsyncStorage.setItem(SEEN_KEY, String(latest)).catch(() => {});
  }, [latest]);
  return { unread: seenAt !== undefined && latest > seenAt, markSeen };
}

/** Show work Mimi explicitly linked. Never infer completion or Focus from tool calls. */
export function MimiNoticesPane({
  notices,
  view,
  petSessionId,
  app,
  onOpen,
  onAsk,
  onBack,
}: {
  notices: readonly MimiNotice[];
  view: MimiChatView;
  petSessionId?: string;
  app: Pick<
    RemoteApp,
    | "sessions"
    | "status"
    | "workSessionRead"
    | "activeSessionId"
    | "activeRoomId"
    | "approvals"
    | "respondApproval"
    | "keepWaitingApproval"
  >;
  onOpen: (id: string) => void;
  onAsk?: () => void;
  onBack: () => void;
}) {
  const { t } = usePhoneLanguage();
  // Only live, explicitly scoped requests. CLI approvals stay in the session drawer.
  const approvals =
    petSessionId &&
    app.activeSessionId === petSessionId &&
    !app.activeRoomId &&
    app.status === "online"
      ? app.approvals.filter((a) => !a.roomId && a.sessionId === petSessionId)
      : [];
  const [review, setReview] = useState<string>();
  const reviewKey = JSON.stringify([petSessionId, ...approvals.map((a) => a.requestId)]);
  const reviewing = reviewKey === review;
  useEffect(() => setReview(undefined), [reviewKey]);
  const work = mimiWork(view);
  const focus = notices.find((item) => item.title.toLowerCase() === "focus");
  const [expanded, expand] = useState(false);
  const sessions = new Map(app.sessions.map((item) => [item.id, item]));
  return (
    <View style={styles.pane}>
      <View style={[ui.row, styles.head]}>
        <Pressable
          style={styles.icon}
          accessibilityRole="button"
          accessibilityLabel={t("backToMimiChat")}
          onPress={onBack}
        >
          <Feather name="chevron-left" size={22} color={colors.text} />
        </Pressable>
        <Text accessibilityRole="header" style={ui.title}>
          {t("recentMimiActivity")}
        </Text>
      </View>
      <FlatList
        data={notices.filter((item) => item !== focus)}
        keyExtractor={(notice) => notice.id}
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View>
            {approvals.length > 0 && (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={reviewing ? t("hideMimiApprovals") : t("showMimiApprovals")}
                  accessibilityState={{ expanded: reviewing }}
                  style={styles.more}
                  onPress={() => setReview(reviewing ? undefined : reviewKey)}
                >
                  <Feather name="shield" size={18} color={colors.warn} />
                  <Text style={styles.link}>
                    {t("pending")} {approvals.length}
                  </Text>
                  <Feather
                    name={reviewing ? "chevron-up" : "chevron-down"}
                    size={16}
                    color={colors.link}
                  />
                </Pressable>
                {reviewing &&
                  approvals.map((approval) => (
                    <ApprovalCard
                      key={approval.requestId}
                      approval={approval}
                      respond={app.respondApproval}
                      keepWaiting={app.keepWaitingApproval}
                    />
                  ))}
              </>
            )}
            <SectionHeading icon="layers" title={t("workProgress")} />
            {!work.length && <Text style={styles.note}>{t("noLinkedWork")}</Text>}
            {work.slice(0, expanded ? undefined : 3).map((item) => {
              const session = sessions.get(item.sessionId);
              const canOpen = !!session && app.status === "online" && !app.workSessionRead?.status;
              const preview = item.reply
                ? item.text
                : session?.preview?.trim() || (item.text !== item.title ? item.text : "");
              return (
                <Pressable
                  key={item.sessionId}
                  style={styles.work}
                  accessibilityRole={canOpen ? "button" : undefined}
                  disabled={!canOpen}
                  onPress={() => onOpen(item.sessionId)}
                >
                  <View style={{ flex: 1, gap: 5 }}>
                    <Text style={[ui.text, styles.title]} numberOfLines={2}>
                      {session?.title || item.title}
                    </Text>
                    {preview && (
                      <Text style={styles.note} numberOfLines={2}>
                        {preview}
                      </Text>
                    )}
                    <Text
                      style={[styles.note, session?.awaitingApproval && { color: colors.warn }]}
                    >
                      {session?.awaitingApproval
                        ? t("pendingBadge")
                        : item.reply
                          ? t("replyReceived")
                          : item.resumed
                            ? t("resumed")
                            : t("delegated")}{" "}
                      · {formatSessionListTime(item.at, undefined, t)}
                    </Text>
                  </View>
                  {canOpen && <Feather name="chevron-right" size={17} color={colors.muted} />}
                </Pressable>
              );
            })}
            {work.length > 3 && (
              <Pressable
                accessibilityRole="button"
                style={styles.more}
                onPress={() => expand(!expanded)}
              >
                <Text style={styles.link}>
                  {expanded ? t("collapseMessage") : t("viewAllWork")}
                </Text>
              </Pressable>
            )}
            <SectionHeading icon="crosshair" title="Focus" />
            {focus && <Notice notice={focus} />}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={onAsk ? t("askWhatMimiIsTracking") : t("finishYourDraftFirst")}
              style={styles.more}
              disabled={!onAsk}
              onPress={onAsk}
            >
              <Text style={[styles.link, !onAsk && { color: colors.muted }]}>
                {onAsk ? t("askWhatMimiIsTracking") : t("finishYourDraftFirst")}
              </Text>
              {onAsk && <Feather name="arrow-up-right" size={16} color={colors.link} />}
            </Pressable>
            <SectionHeading icon="sunrise" title={t("briefingsAndReminders")} />
          </View>
        }
        ListEmptyComponent={<Text style={styles.note}>{t("noBriefingsOrRemindersYet")}</Text>}
        renderItem={({ item }) => <Notice notice={item} />}
      />
    </View>
  );
}
function SectionHeading({ icon, title }: { icon: keyof typeof Feather.glyphMap; title: string }) {
  return (
    <View style={styles.heading}>
      <Feather name={icon} size={18} color={colors.accent} />
      <Text accessibilityRole="header" style={ui.title}>
        {title}
      </Text>
    </View>
  );
}
function Notice({ notice }: { notice: MimiNotice }) {
  const { t } = usePhoneLanguage();
  return (
    <View style={styles.notice}>
      <View style={ui.row}>
        <Text style={[ui.text, styles.title]}>{notice.title}</Text>
        <Text style={ui.muted}>{formatSessionListTime(notice.at, undefined, t)}</Text>
      </View>
      {!!notice.body && <MarkdownBody text={notice.body} done />}
      {notice.note && (
        <Text style={[styles.note, { color: NOTE_COLORS[notice.note.tone] }]}>
          {notice.note.text}
        </Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  pane: { flex: 1, minHeight: 0 },
  head: { paddingHorizontal: 6, minHeight: 54, gap: 4 },
  icon: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  list: { paddingHorizontal: 20, paddingBottom: 24, flexGrow: 1 },
  heading: { ...ui.row, gap: 9, paddingTop: 20, paddingBottom: 12 },
  title: { flex: 1, fontWeight: "600" },
  work: {
    ...ui.row,
    gap: 12,
    paddingVertical: 12,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  more: { ...ui.row, gap: 6, minHeight: 44 },
  link: { color: colors.link, fontSize: 15 },
  note: { ...ui.muted, fontSize: 14, lineHeight: 20 },
  notice: {
    paddingVertical: 12,
    gap: 8,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
