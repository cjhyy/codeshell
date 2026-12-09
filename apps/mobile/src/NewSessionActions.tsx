import Feather from "@expo/vector-icons/Feather";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { CcCliKind } from "@codeshell/web/hooks/useRemoteApp";
import { cliKindNames } from "./cli-room-create";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

export type SessionKind = "codeshell" | CcCliKind;

export function NewSessionActions({
  disabled,
  onCreate,
}: {
  disabled: boolean;
  onCreate: (kind: SessionKind) => void;
}) {
  const { t } = usePhoneLanguage();
  const action = (kind: SessionKind) => {
    const native = kind === "codeshell";
    const name = native ? "CodeShell" : cliKindNames[kind];
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("newProviderSession", { name })}
        disabled={disabled}
        onPress={() => onCreate(kind)}
        style={({ pressed }) => [
          styles.action,
          native && styles.native,
          (disabled || pressed) && styles.dim,
        ]}
      >
        <Feather name="plus" size={14} color={native ? colors.accentText : colors.text} />
        <Text style={[styles.text, native && { color: colors.accentText }]}>{name}</Text>
      </Pressable>
    );
  };
  return (
    <View style={styles.groups}>
      <View style={styles.group}>
        <Text style={ui.muted}>{t("newBuiltInChat")}</Text>
        {action("codeshell")}
      </View>
      <View style={[styles.group, styles.cli]}>
        <Text style={ui.muted}>{t("newTerminalChat")}</Text>
        <View style={styles.actions}>
          {action("claude-code")}
          {action("codex")}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  groups: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  group: { gap: 5 },
  cli: { borderLeftWidth: 1, borderLeftColor: colors.border, paddingLeft: 8, flexGrow: 1 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  action: {
    ...ui.row,
    gap: 4,
    justifyContent: "center",
    minHeight: 44,
    borderRadius: 10,
    paddingHorizontal: 7,
    backgroundColor: colors.panelAlt,
  },
  native: { backgroundColor: colors.accent },
  text: { color: colors.text, fontSize: 14, fontWeight: "600" },
  dim: { opacity: 0.55 },
});
