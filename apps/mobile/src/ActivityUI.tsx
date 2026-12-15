import Feather from "@expo/vector-icons/Feather";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { usePhoneLanguage } from "./phone-language";
import { formatSessionActivity } from "./session-activity";
import { colors, ui } from "./theme";

const chinese = (zh: string, _en: string) => zh;
const english = (_zh: string, en: string) => en;
export function useCopy() {
  return usePhoneLanguage().language === "en" ? english : chinese;
}
export const stamp = (time: number) =>
  time > 0 && Number.isFinite(new Date(time).getTime()) ? formatSessionActivity(time) : "—";

export function ActivityBar({
  label,
  busy,
  refresh,
}: {
  label: string;
  busy?: boolean;
  refresh?: () => void;
}) {
  const tr = useCopy();
  return (
    <View style={styles.bar}>
      <Text style={[styles.meta, { flex: 1 }]}>{label}</Text>
      {refresh && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tr("刷新", "Refresh")}
          accessibilityState={{ disabled: !!busy, busy }}
          disabled={busy}
          style={styles.action}
          onPress={refresh}
        >
          <Feather name="refresh-cw" color={busy ? colors.muted : colors.accent} size={15} />
          <Text style={{ color: busy ? colors.muted : colors.accent }}>
            {busy ? tr("刷新中", "Updating") : tr("刷新", "Refresh")}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

export function ActivityTabs<T extends string>({
  choices,
  selected,
  onSelect,
}: {
  choices: [T, string][];
  selected: T;
  onSelect: (value: T) => void;
}) {
  return (
    <View style={styles.tabs}>
      {choices.map(([value, label]) => (
        <Pressable
          key={value}
          accessibilityRole="tab"
          accessibilityState={{ selected: selected === value }}
          onPress={() => onSelect(value)}
          style={[styles.tab, selected === value && styles.current]}
        >
          <Text
            style={[
              styles.meta,
              { fontWeight: "600" },
              selected === value && { color: colors.accent },
            ]}
          >
            {label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

export const styles = StyleSheet.create({
  bar: { ...ui.row, gap: 8, paddingHorizontal: 16, minHeight: 44 },
  action: { ...ui.row, minHeight: 44, gap: 7, justifyContent: "center" },
  tabs: {
    ...ui.row,
    paddingHorizontal: 14,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  tab: {
    flexGrow: 1,
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
  },
  current: { borderBottomColor: colors.accent },
  item: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 6,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { ...ui.text, fontWeight: "600", fontSize: 16, lineHeight: 23, flexShrink: 1 },
  meta: { ...ui.muted, lineHeight: 19 },
  between: { ...ui.row, justifyContent: "space-between", gap: 8 },
  note: { ...ui.muted, lineHeight: 19, paddingHorizontal: 16, paddingVertical: 6 },
  group: {
    ...ui.text,
    fontWeight: "600",
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: colors.panelAlt,
  },
  hidden: { ...StyleSheet.absoluteFill, opacity: 0 },
});
