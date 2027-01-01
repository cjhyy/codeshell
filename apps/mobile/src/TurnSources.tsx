import { useMemo, useState } from "react";
import { Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { SessionTurn } from "@cjhyy/code-shell-core/session-v2";
import { sourceRows } from "@cjhyy/code-shell-session-client";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

const SiteIcon = ({ letter }: { letter: string }) => (
  <View style={styles.icon} accessible={false}>
    <Text style={styles.letter}>{letter}</Text>
  </View>
);

/**
 * The web pages a turn and its sub-agents used, behind the first one's icon.
 * The sheet lies over the transcript, which keeps its place, and it leaves
 * with the turn when this phone may no longer read the Session.
 */
export function TurnSources({ sources }: { sources: NonNullable<SessionTurn["sources"]> }) {
  const { t } = usePhoneLanguage();
  const [open, setOpen] = useState(false);
  const rows = useMemo(() => sourceRows(sources), [sources]);
  if (!rows.length) return null;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("sourcesCount", { count: rows.length })}
        accessibilityState={{ expanded: open }}
        hitSlop={{ top: 6, bottom: 6 }}
        onPress={() => setOpen(true)}
        style={styles.button}
      >
        <SiteIcon letter={rows[0]!.letter} />
        {rows.length > 1 && <Text style={ui.muted}>+{rows.length - 1}</Text>}
      </Pressable>
      {open && <SourceSheet rows={rows} close={() => setOpen(false)} />}
    </>
  );
}

function SourceSheet({ rows, close }: { rows: ReturnType<typeof sourceRows>; close: () => void }) {
  const { t } = usePhoneLanguage();
  const inset = useSafeAreaInsets();
  return (
    <Modal transparent visible animationType="slide" onRequestClose={close}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} />
        <View
          style={[styles.sheet, { paddingBottom: Math.max(16, inset.bottom) }]}
          accessibilityViewIsModal
        >
          <View style={styles.header}>
            <Text accessibilityRole="header" style={[ui.title, { flex: 1 }]}>
              {t("sources")} {rows.length}
            </Text>
            <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
              <Text style={ui.ghostText}>{t("close")}</Text>
            </Pressable>
          </View>
          <ScrollView>
            {rows.map((row) => (
              <Pressable
                key={row.url}
                accessibilityRole="link"
                accessibilityLabel={row.title === row.site ? row.site : `${row.title}, ${row.site}`}
                onPress={() => void Linking.openURL(row.url).catch(() => {})}
                style={styles.source}
              >
                <SiteIcon letter={row.letter} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={ui.text} numberOfLines={2}>
                    {row.title}
                  </Text>
                  <Text style={ui.muted} numberOfLines={1}>
                    {row.site}
                  </Text>
                </View>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  button: {
    ...ui.row,
    alignSelf: "flex-start",
    gap: 6,
    minHeight: 32,
    marginHorizontal: 16,
    marginVertical: 6,
    paddingLeft: 5,
    paddingRight: 10,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  icon: {
    width: 22,
    height: 22,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.border,
  },
  letter: { fontSize: 12, fontWeight: "600", color: colors.text },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "#0008" },
  sheet: {
    padding: 16,
    maxHeight: "80%",
    backgroundColor: colors.panel,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  header: { ...ui.row, justifyContent: "space-between", gap: 8 },
  source: { ...ui.row, gap: 10, minHeight: 52, paddingVertical: 8 },
});
