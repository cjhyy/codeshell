import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

export function GoalConsentCard({
  consent,
  disabled,
  reply,
}: {
  consent: NonNullable<RemoteApp["goalConsent"]>;
  disabled: boolean;
  reply: NonNullable<RemoteApp["replyGoalConsent"]>;
}) {
  const { t } = usePhoneLanguage();
  const locked = disabled || consent.busy;
  return (
    <View style={styles.card}>
      <Text style={ui.title}>{t("goalConsent")}</Text>
      <ScrollView style={styles.question} keyboardShouldPersistTaps="handled">
        <Text style={ui.text} selectable>
          {consent.text}
        </Text>
      </ScrollView>
      <View style={[ui.row, styles.actions]}>
        <Pressable
          accessibilityRole="button"
          disabled={locked}
          style={[ui.button, locked && styles.disabled]}
          onPress={() => reply(consent.requestId, "agree")}
        >
          <Text style={ui.buttonText}>{t("goalAgree")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={locked}
          style={[ui.ghostButton, locked && styles.disabled]}
          onPress={() => reply(consent.requestId, "disagree")}
        >
          <Text style={ui.ghostText}>{t("goalDisagree")}</Text>
        </Pressable>
      </View>
      {consent.busy && <Text style={ui.muted}>{t("waitingHost")}</Text>}
      {consent.failed && (
        <Text accessibilityRole="alert" style={ui.muted}>
          {t("goalConsentFailed")}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginHorizontal: 12,
    marginVertical: 4,
    padding: 12,
    gap: 8,
    borderRadius: 14,
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
  },
  question: { maxHeight: 120, flexGrow: 0 },
  actions: { gap: 8, flexWrap: "wrap" },
  disabled: { opacity: 0.5 },
});
