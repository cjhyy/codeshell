import Feather from "@expo/vector-icons/Feather";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { CcCliKind } from "@codeshell/web/hooks/useRemoteApp";
import { cliKindNames } from "./cli-room-create";
import type { ConnectWait } from "./create-when-online";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

export type SessionKind = "codeshell" | CcCliKind;

export function NewSessionActions({
  disabled,
  nativeUnavailable,
  onCreate,
}: {
  disabled: boolean;
  nativeUnavailable?: boolean;
  onCreate: (kind: SessionKind) => void;
}) {
  const { t } = usePhoneLanguage();
  const action = (kind: SessionKind) => {
    const native = kind === "codeshell";
    const unavailable = disabled || (native && !!nativeUnavailable);
    const name = native ? "CodeShell" : cliKindNames[kind];
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("newProviderSession", { name })}
        disabled={unavailable}
        accessibilityState={{ disabled: unavailable }}
        onPress={() => onCreate(kind)}
        style={({ pressed }) => [styles.action, (unavailable || pressed) && styles.dim]}
      >
        <View style={styles.icon}>
          <Feather name={native ? "message-square" : "terminal"} size={19} color={colors.accent} />
        </View>
        <Text style={styles.text}>{name}</Text>
        <Feather name="chevron-right" size={17} color={colors.muted} />
      </Pressable>
    );
  };
  return (
    <View style={styles.groups}>
      <View style={styles.group}>
        <Text style={ui.muted}>{t("newBuiltInChat")}</Text>
        {action("codeshell")}
      </View>
      <View style={styles.group}>
        <Text style={ui.muted}>{t("newTerminalChat")}</Text>
        <View style={styles.actions}>
          {action("claude-code")}
          {action("codex")}
        </View>
      </View>
    </View>
  );
}

/** Says that a tap is waiting for the computer to connect, or that it gave up. */
export function ConnectWaitNotice({ state }: { state: ConnectWait }) {
  const { t } = usePhoneLanguage();
  if (!state) return null;
  return (
    <Text
      accessibilityRole={state === "failed" ? "alert" : undefined}
      accessibilityLiveRegion="polite"
      style={[styles.wait, state === "failed" && { color: colors.err }]}
    >
      {t(state === "waiting" ? "connectingComputer" : "connectTimedOut")}
    </Text>
  );
}

const styles = StyleSheet.create({
  groups: { gap: 24 },
  group: { gap: 6 },
  actions: { gap: 1 },
  action: {
    ...ui.row,
    gap: 14,
    minHeight: 60,
    paddingHorizontal: 0,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  icon: {
    width: 34,
    height: 34,
    borderRadius: 9,
    backgroundColor: colors.panelAlt,
    alignItems: "center",
    justifyContent: "center",
  },
  text: { flex: 1, color: colors.text, fontSize: 16, fontWeight: "600" },
  dim: { opacity: 0.55 },
  wait: { color: colors.muted, fontSize: 13, paddingHorizontal: 16, paddingVertical: 8 },
});
