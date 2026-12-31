import { Pressable, StyleSheet, Text, View } from "react-native";
import { usePhoneLanguage } from "./phone-language";
import type { PhoneMessageKey } from "./phone-messages";
import { colors, ui } from "./theme";

export function ChoiceBar<K extends PhoneMessageKey>({
  choices,
  value,
  choose,
}: {
  choices: readonly K[];
  value: K;
  choose: (value: K) => void;
}) {
  const { t } = usePhoneLanguage();
  return (
    <View style={s.bar} accessibilityRole="radiogroup">
      {choices.map((key) => (
        <Pressable
          key={key}
          accessibilityRole="radio"
          accessibilityState={{ checked: value === key }}
          aria-checked={value === key}
          style={[s.choice, key === value && s.active]}
          onPress={() => choose(key)}
        >
          <Text style={[ui.muted, { textAlign: "center" }, key === value && s.selected]}>
            {t(key)}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}
const s = StyleSheet.create({
  bar: { ...ui.row, alignItems: "stretch", gap: 4 },
  choice: {
    flex: 1,
    minHeight: 42,
    justifyContent: "center",
    borderBottomWidth: 2,
    borderBottomColor: "transparent",
  },
  active: { borderBottomColor: colors.accent },
  selected: { color: colors.accent, fontWeight: "600" },
});
