import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  useOutputHistoryRecovery,
  type OutputHistoryRecoveryProps,
} from "@codeshell/web/components/OutputHistoryRecovery";
import { translate } from "@codeshell/web/i18n/translate";
import { usePhoneLanguage } from "./phone-language";
import { ui } from "./theme";

export function HistoryRecovery(props: OutputHistoryRecoveryProps) {
  const { language } = usePhoneLanguage();
  const { review, check, confirm, cancel, reload } = useOutputHistoryRecovery(props);
  const message = (key: string, params?: Record<string, string | number>) =>
    translate(language, "mobile.historyRecovery." + key, params);
  if (!props.failed && !props.historicalGap && review.status !== "applied") return null;
  const busy =
    props.disabled ||
    props.reloading ||
    ["checking", "applying", "reloading"].includes(review.status);
  const needsReload = review.status === "blocked" && review.reason === "not_needed";
  const button = (key: string, press: () => void) => (
    <Pressable accessibilityRole="button" disabled={busy} onPress={press} style={ui.button}>
      <Text style={ui.buttonText}>{message(key)}</Text>
    </Pressable>
  );
  const actionText =
    review.status === "checking" || review.status === "applying" ? review.status : "check";
  return (
    <ScrollView style={styles.card} contentContainerStyle={styles.content}>
      <Text accessibilityRole="header" style={ui.title}>
        {message(props.failed ? "title" : "gapTitle")}
      </Text>
      {props.failed && review.status === "ready" ? (
        <>
          <Text style={ui.text}>{message("verified", { ...review.plan.comparison })}</Text>
          <Text style={ui.text}>
            {message("gapNotice")} {message("noReplay")}
          </Text>
          <View style={styles.actions}>
            {button("confirm", confirm)}
            {button("cancel", cancel)}
          </View>
        </>
      ) : (
        <>
          <Text accessibilityLiveRegion="polite" style={ui.text}>
            {message(
              review.status === "blocked"
                ? "reason." + review.reason
                : props.failed
                  ? "failed"
                  : "gapNotice",
            )}
          </Text>
          {props.failed && (needsReload ? button("reload", reload) : button(actionText, check))}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  card: { flexGrow: 0, maxHeight: "50%" },
  content: { padding: 12, gap: 8 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
});
