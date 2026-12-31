import Feather from "@expo/vector-icons/Feather";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { colors, ui } from "./theme";

type Action = {
  title: string;
  label?: string;
  hint?: string;
  icon: keyof typeof Feather.glyphMap;
  onPress: () => void;
};

export function ActionStrip({ actions, secondary }: { actions: Action[]; secondary?: boolean }) {
  return (
    <View style={styles.strip}>
      {actions.map(({ title, label, hint, icon, onPress }) => (
        <Pressable
          key={label ?? title}
          accessibilityRole="button"
          accessibilityLabel={label ?? title}
          accessibilityHint={hint}
          style={({ pressed }) => [styles.action, pressed && { backgroundColor: colors.panelAlt }]}
          onPress={onPress}
        >
          <Feather name={icon} size={19} color={secondary ? colors.muted : colors.accent} />
          <Text style={styles.label}>{title}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: {
    ...ui.row,
    alignItems: "stretch",
    paddingHorizontal: 4,
    backgroundColor: colors.panel,
    borderRadius: 14,
    overflow: "hidden",
  },
  action: {
    flex: 1,
    minWidth: 0,
    minHeight: 66,
    gap: 6,
    paddingHorizontal: 1,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 12,
  },
  label: {
    color: colors.text,
    fontSize: 13,
    fontWeight: "500",
    lineHeight: 17,
    textAlign: "center",
  },
});
