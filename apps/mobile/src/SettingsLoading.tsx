import { ActivityIndicator, StyleSheet, View } from "react-native";
import { colors } from "./theme";

/** First read only. Refreshes and saves leave existing rows in place. */
export function SettingsLoading({ label }: { label: string }) {
  return (
    <View style={styles.content} accessibilityState={{ busy: true }}>
      <ActivityIndicator color={colors.accent} accessibilityLabel={label} />
      {[72, 54, 64].map((percent) => (
        <View key={percent} style={styles.row} accessible={false}>
          <View style={styles.icon} />
          <View style={[styles.line, { width: `${percent}%` }]} />
        </View>
      ))}
    </View>
  );
}
const styles = StyleSheet.create({
  content: { gap: 14, paddingVertical: 16 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    paddingHorizontal: 12,
    minHeight: 42,
  },
  icon: { width: 28, height: 28, borderRadius: 9, backgroundColor: colors.panelAlt },
  line: { height: 14, borderRadius: 6, backgroundColor: colors.panelAlt },
});
