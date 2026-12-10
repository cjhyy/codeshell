import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { ChatItemView, type TranscriptRow } from "./ChatItemView";
import { MarkdownBody } from "./MarkdownBody";
import {
  mimiNotices,
  readMimiChatNotes,
  type MimiChatNote,
  type MimiNotice,
} from "./mimi-conversation";
import { formatSessionListTime } from "./session-activity";
import { colors, ui } from "./theme";
import { WorkbenchCapabilityMissing, type WorkbenchApi } from "./workbench-api";

const NOTES_PATH = "/api/v1/mobile-workbench/mimi/notes";
const SEEN_KEY = "codeshell.mimi.noticesSeenAt";

/**
 * What only Mimi's transcript holds, read whenever her Session moves and every
 * minute while her page is shown (a brief sent while it is open). Older
 * desktops have no such read; their phone shows no notes.
 */
export function useMimiNotes(api: WorkbenchApi, app: RemoteApp, visible: boolean) {
  const online = app.status === "online";
  const [state, setState] = useState<{ sessionId?: string; notes: MimiChatNote[] }>({
    notes: [],
  });
  const unsupported = useRef(false);
  const itemCount = app.chat.items.length;
  useEffect(() => {
    if (!visible || !online || unsupported.current) return;
    let active = true;
    const read = () =>
      void api.read(NOTES_PATH).then(
        (value) => {
          const sessionId = (value as { sessionId?: unknown } | undefined)?.sessionId;
          if (active && typeof sessionId === "string")
            setState({ sessionId, notes: readMimiChatNotes(value) });
        },
        (error) => {
          if (error instanceof WorkbenchCapabilityMissing) unsupported.current = true;
        },
      );
    read();
    const timer = setInterval(read, 60_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [api, visible, online, itemCount, app.chat.run]);
  return state;
}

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

/** The bell in Mimi's header, with a dot while a notice is unread. */
/** Briefs, notices and reports, newest first, apart from the conversation. */
export function MimiNoticesPane({
  notes,
  steps,
  load,
  onBack,
}: {
  notes: readonly MimiChatNote[];
  steps: TranscriptRow[];
  load: RemoteApp["loadHistoryDetail"];
  onBack: () => void;
}) {
  const notices = useMemo(() => mimiNotices(notes), [notes]);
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
  empty: { ...ui.muted, textAlign: "center", marginTop: 48 },
});
