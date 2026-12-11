import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ChatItemView, type TranscriptRow } from "./ChatItemView";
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

/** Her recent steps, then her briefs and notices, newest first, apart from the conversation. */
export function MimiNoticesPane({
  notices,
  steps,
  load,
  onBack,
}: {
  notices: readonly MimiNotice[];
  steps: TranscriptRow[];
  load: RemoteApp["loadHistoryDetail"];
  onBack: () => void;
}) {
  return (
    <View style={styles.pane}>
      <View style={[ui.row, styles.head]}>
        <Pressable
          style={styles.icon}
          accessibilityRole="button"
          accessibilityLabel="返回 Mimi 对话"
          onPress={onBack}
        >
          <Feather name="chevron-left" size={22} color={colors.text} />
        </Pressable>
        <Text accessibilityRole="header" style={[ui.title, { flex: 1 }]}>
          Mimi 最近活动
        </Text>
      </View>
      <FlatList
        data={notices}
        keyExtractor={(notice) => notice.id}
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={{ gap: 10 }}>
            {steps.length > 0 && (
              <>
                <Text style={ui.muted}>最近执行</Text>
                {steps.map((item) => (
                  <ChatItemView key={item.id} item={item} load={load} />
                ))}
              </>
            )}
            <Text accessibilityRole="header" style={ui.muted}>
              晨报与提醒
            </Text>
          </View>
        }
        ListEmptyComponent={<Text style={styles.empty}>还没有晨报或提醒</Text>}
        renderItem={({ item }) => (
          <View style={styles.card}>
            <View style={ui.row}>
              <Text style={[ui.text, styles.title]}>{item.title}</Text>
              <Text style={ui.muted}>{formatSessionListTime(item.at)}</Text>
            </View>
            {!!item.body && <MarkdownBody text={item.body} done />}
            {item.note && (
              <Text style={[styles.note, { color: NOTE_COLORS[item.note.tone] }]}>
                {item.note.text}
              </Text>
            )}
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  pane: { flex: 1, minHeight: 0 },
  head: { paddingHorizontal: 8, minHeight: 44 },
  icon: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  list: { padding: 16, gap: 12, flexGrow: 1 },
  card: {
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 14,
    gap: 8,
  },
  title: { flex: 1, fontWeight: "600" },
  note: { fontSize: 12 },
  empty: { ...ui.muted, textAlign: "center", marginTop: 48 },
});
