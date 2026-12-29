import Feather from "@expo/vector-icons/Feather";
import { useMemo, useState } from "react";
import { FlatList, Keyboard, Pressable, StyleSheet, Text, View } from "react-native";
import { ChoiceBar } from "./ChoiceBar";
import { searchEntries, searchKinds, searchResults, type SearchKind } from "./conversation-search";
import { KeyboardAvoidingBox } from "./KeyboardAvoidingBox";
import { usePhoneLanguage } from "./phone-language";
import { SessionSearch } from "./SessionSearch";
import { colors, ui } from "./theme";
import { WorkbenchSheet } from "./WorkbenchSheet";
import type { TranscriptRead } from "./WorkSessionTranscript";

/** Keep the title centered while the cached transcript has no live search binding. */
export function PendingConversationSearch() {
  return (
    <View style={s.icon} aria-hidden>
      <Feather name="search" size={19} color={colors.muted} />
    </View>
  );
}

export function ConversationSearch({
  read,
  sessionId,
  title,
}: {
  read?: TranscriptRead;
  sessionId: string;
  title: string;
}) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  if (
    read?.selection?.sessionId !== sessionId ||
    read.selection.phase !== "ready" ||
    !read.selection.session
  )
    return null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("searchConversation")}
        style={s.icon}
        onPress={() => setOpen(true)}
      >
        <Feather name="search" size={19} color={colors.text} />
      </Pressable>
      {open && (
        <WorkbenchSheet
          title={t("searchConversation")}
          subtitle={title}
          side="full"
          onClose={() => setOpen(false)}
        >
          <SearchBody read={read} />
        </WorkbenchSheet>
      )}
    </>
  );
}

function SearchBody({ read }: { read: TranscriptRead }) {
  const { t } = usePhoneLanguage();
  const [query, setQuery] = useState("");
  const [kind, choose] = useState<SearchKind>("all");
  const [selected, expand] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const session = read.selection?.session;
  const entries = useMemo(
    () => searchEntries(session?.visibleItems ?? [], t),
    [session?.visibleItems, t],
  );
  const results = useMemo(() => searchResults(entries, kind, query), [entries, query, kind]);
  async function load() {
    if (loading) return;
    setLoading(true);
    setFailed(false);
    try {
      await read.loadEarlier();
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <KeyboardAvoidingBox style={{ flex: 1 }}>
      <View style={s.head}>
        <SessionSearch
          label={t("searchVisible")}
          placeholder={t("searchVisible")}
          value={query}
          autoFocus
          onChange={(v) => {
            expand(undefined);
            setQuery(v);
          }}
        />
        <ChoiceBar
          choices={searchKinds}
          value={kind}
          choose={(v) => {
            expand(undefined);
            choose(v);
          }}
        />
      </View>
      <FlatList
        key={kind + ":" + query}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        data={results}
        extraData={selected}
        keyExtractor={(item) => item.id}
        contentContainerStyle={s.list}
        ListHeaderComponent={
          results.length ? (
            <Text style={ui.muted}>{t("searchMatches", { count: results.length })}</Text>
          ) : undefined
        }
        ListEmptyComponent={<Text style={s.empty}>{t("searchNoResults")}</Text>}
        ListFooterComponent={
          session?.hasOlder ? (
            <View style={{ gap: 6 }}>
              {failed && (
                <Text accessibilityRole="alert" style={ui.muted}>
                  {t("couldNotLoadEarlierRecords")}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                style={ui.ghostButton}
                disabled={loading}
                onPress={() => void load()}
              >
                <Text style={ui.ghostText}>
                  {t(loading ? "loadingEarlierRecords" : "loadEarlierRecords")}
                </Text>
              </Pressable>
            </View>
          ) : undefined
        }
        renderItem={({ item }) => {
          const full = selected === item.id;
          const at = Math.max(0, item.index),
            end = at + (item.index < 0 ? 0 : item.length);
          const start = full || item.text.length <= 120 ? 0 : Math.max(0, at - 22);
          const stop =
            full || item.text.length <= 120
              ? item.text.length
              : Math.min(item.text.length, end + 100);
          const cut = (a: number, b: number) =>
            full ? item.text.slice(a, b) : item.text.slice(a, b).replace(/\s+/g, " ");
          return (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: full }}
              accessibilityHint={t(full ? "hideResult" : "showResult")}
              style={s.result}
              onPress={() => {
                Keyboard.dismiss();
                expand(full ? undefined : item.id);
              }}
            >
              <View style={ui.row}>
                <Text numberOfLines={1} style={s.title}>
                  {item.title}
                </Text>
                <Feather
                  name={full ? "chevron-up" : "chevron-down"}
                  size={17}
                  color={colors.muted}
                />
              </View>
              <Text selectable={full} numberOfLines={full ? undefined : 3} style={ui.text}>
                {start > 0 ? "…" : ""}
                {cut(start, at)}
                <Text style={s.hit}>{cut(at, end)}</Text>
                {cut(end, stop)}
                {stop < item.text.length ? "…" : ""}
              </Text>
            </Pressable>
          );
        }}
      />
    </KeyboardAvoidingBox>
  );
}
const s = StyleSheet.create({
  icon: { height: 44, width: 44, alignItems: "center", justifyContent: "center" },
  head: { paddingTop: 10, paddingHorizontal: 12, gap: 4 },
  list: { padding: 12, gap: 8 },
  empty: { ...ui.muted, textAlign: "center", marginVertical: 28 },
  result: { padding: 12, gap: 6, borderRadius: 12, backgroundColor: colors.panel },
  title: { ...ui.muted, flex: 1, fontWeight: "600" },
  hit: { color: colors.accent, backgroundColor: colors.userBubble, fontWeight: "600" },
});
