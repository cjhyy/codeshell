import { usePhoneLanguage } from "./phone-language";
import { useState } from "react";
import Feather from "@expo/vector-icons/Feather";
import { StyleSheet, TextInput, View } from "react-native";
import { colors, ui } from "./theme";

export function SessionSearch({
  autoFocus,
  label,
  placeholder,
  value,
  onChange,
}: {
  autoFocus?: boolean;
  label?: string;
  placeholder?: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = usePhoneLanguage();
  const [focused, setFocused] = useState(false);
  return (
    <View style={[styles.search, focused && { borderColor: colors.accent }]}>
      <Feather name="search" size={16} color={colors.muted} />
      <TextInput
        autoFocus={autoFocus}
        value={value}
        onChangeText={onChange}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        accessibilityLabel={label ?? t("projectSearch")}
        placeholder={placeholder ?? t("projectSearchHint")}
        placeholderTextColor={colors.muted}
        style={styles.input}
        autoCorrect={false}
        autoCapitalize="none"
        clearButtonMode="while-editing"
      />
    </View>
  );
}
const styles = StyleSheet.create({
  search: {
    ...ui.row,
    gap: 8,
    paddingHorizontal: 11,
    borderWidth: 1,
    borderColor: "transparent",
    minHeight: 46,
    borderRadius: 14,
    backgroundColor: colors.panelAlt,
  },
  input: {
    ...ui.text,
    fontSize: 16,
    flex: 1,
    minHeight: 44,
    paddingVertical: 6,
    outlineWidth: 0,
    outlineStyle: "solid",
  },
});
