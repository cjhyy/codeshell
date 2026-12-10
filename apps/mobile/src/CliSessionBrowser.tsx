import { usePhoneLanguage } from "./phone-language";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { CcCliKind, RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { cliKindNames } from "./cli-room-create";
import { codexPermissions, permissions } from "./SessionChatControls";
import { colors, ui } from "./theme";

export function CliCreateForm({
  kind,
  mode,
  setMode,
  createProblem,
  opening,
  creating,
  onSubmit,
}: {
  kind: CcCliKind;
  mode: RemoteApp["permissionMode"] | "desktop";
  setMode: (mode: RemoteApp["permissionMode"] | "desktop") => void;
  createProblem?: string;
  opening: boolean;
  creating: boolean;
  onSubmit: () => void;
}) {
  const { t } = usePhoneLanguage();
  const modeOptions =
    kind === "codex"
      ? permissions.map((entry, index) => ({ ...entry, label: codexPermissions[index]! }))
      : permissions;

  return (
    <View style={styles.create}>
      <Text style={ui.muted}>{t("permissionMode")}</Text>
      <View style={[styles.row, styles.wrap]}>
        {[{ value: "desktop", label: "followDesktop" } as const, ...modeOptions].map(
          ({ value, label }) => (
            <Pressable
              key={value}
              accessibilityRole="radio"
              accessibilityState={{ checked: value === mode }}
              style={value === mode ? ui.button : ui.ghostButton}
              onPress={() => setMode(value)}
            >
              <Text style={value === mode ? ui.buttonText : ui.ghostText}>{t(label)}</Text>
            </Pressable>
          ),
        )}
      </View>
      {mode === "bypassPermissions" && <Text style={ui.muted}>{t("cliCreateBypassNote")}</Text>}
      {createProblem ? (
        <Text style={ui.muted} accessibilityLiveRegion="polite">
          {createProblem}
        </Text>
      ) : null}
      <Pressable
        accessibilityRole="button"
        style={[ui.button, (!!createProblem || opening) && { opacity: 0.5 }]}
        disabled={!!createProblem || opening}
        onPress={onSubmit}
      >
        <Text style={ui.buttonText}>
          {creating ? t("startingCli", { name: cliKindNames[kind] }) : t("createCliSession")}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  entry: { gap: 6, paddingHorizontal: 12, paddingBottom: 12 },
  row: { ...ui.row, gap: 8 },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "#0008" },
  sheet: {
    padding: 16,
    paddingBottom: 28,
    height: "85%",
    gap: 12,
    backgroundColor: colors.panel,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  header: { ...ui.row, justifyContent: "space-between" },
  projects: { flexGrow: 0 },
  wrap: { flexWrap: "wrap" },
  create: {
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  session: {
    paddingVertical: 12,
    gap: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
});
