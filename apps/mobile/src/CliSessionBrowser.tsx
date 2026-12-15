import { usePhoneLanguage } from "./phone-language";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { CcCliKind } from "@codeshell/web/hooks/useRemoteApp";
import { cliKindNames } from "./cli-room-create";
import { colors, ui } from "./theme";

export function CliCreateForm({
  kind,
  createProblem,
  opening,
  creating,
  onSubmit,
}: {
  kind: CcCliKind;
  createProblem?: string;
  opening: boolean;
  creating: boolean;
  onSubmit: () => void;
}) {
  const { t } = usePhoneLanguage();
  return (
    <View style={styles.create}>
      <Text style={ui.muted}>
        {t("permissionMode")} · {t(kind === "codex" ? "readOnly" : "confirmEach")}
      </Text>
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
  create: {
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
});
