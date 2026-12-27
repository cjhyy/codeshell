import Feather from "@expo/vector-icons/Feather";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { MobileMessageDraft } from "./message-draft";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

/** Messages the computer did not take while the composer already held another one. */
export function UnsentMessages({
  draft,
  onChange,
}: {
  draft: MobileMessageDraft;
  onChange: () => void;
}) {
  const { t } = usePhoneLanguage();
  const run = (action: () => void) => () => {
    action();
    onChange();
  };
  return draft.unsent.map(({ id, text, attachments, lostFiles, unsent }) => (
    <View key={id} style={[ui.row, styles.row]}>
      <Text style={[ui.muted, styles.text]} numberOfLines={2}>
        {[
          t(unsent === "unproven" ? "unprovenMessage" : "unsentMessage", {
            text: text.trim() || attachments.map((item) => item.file.name).join(", "),
          }),
          text.trim() && attachments.length > 0 && t("unsentFiles", { count: attachments.length }),
          lostFiles > 0 && t("lostFiles", { count: lostFiles }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("restoreUnsent")}
        disabled={draft.locked}
        style={styles.button}
        onPress={run(() => draft.restore(id))}
      >
        <Text style={{ color: draft.locked ? colors.muted : colors.chatAccent }}>
          {t("restoreUnsent")}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("discardUnsent")}
        style={styles.button}
        onPress={run(() => draft.discard(id))}
      >
        <Feather name="x" size={18} color={colors.text} />
      </Pressable>
    </View>
  ));
}

/** No check settles the composer's message. The person can stop waiting for an answer. */
export function UndecidedMessage({
  draft,
  onChange,
}: {
  draft: MobileMessageDraft;
  onChange: () => void;
}) {
  const { t } = usePhoneLanguage();
  if (!draft.undecided) return null;
  return (
    <View accessibilityLiveRegion="polite" style={[ui.row, styles.row]}>
      <Text style={[ui.muted, styles.text]}>{t("undecidedMessage")}</Text>
      <Pressable
        accessibilityRole="button"
        style={styles.button}
        onPress={() => {
          draft.keepAsDraft();
          onChange();
        }}
      >
        <Text style={{ color: colors.chatAccent }}>{t("keepAsDraft")}</Text>
      </Pressable>
    </View>
  );
}

/** What a restart of the app could not keep. The message waits until this is settled. */
export function LostFiles({
  draft,
  onChange,
}: {
  draft: MobileMessageDraft;
  onChange: () => void;
}) {
  const { t } = usePhoneLanguage();
  if (!draft.lostFiles) return null;
  return (
    <View accessibilityLiveRegion="polite" style={[ui.row, styles.row]}>
      <Text style={[ui.muted, styles.text]}>{t("lostFiles", { count: draft.lostFiles })}</Text>
      <Pressable
        accessibilityRole="button"
        disabled={draft.locked}
        style={styles.button}
        onPress={() => {
          draft.dropLostFiles();
          onChange();
        }}
      >
        <Text style={{ color: draft.locked ? colors.muted : colors.chatAccent }}>
          {t("dropLostFiles")}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 8 },
  text: { flex: 1, color: colors.warn },
  button: { minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" },
});
