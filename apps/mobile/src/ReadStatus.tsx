import Feather from "@expo/vector-icons/Feather";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

export function ReadStatus({
  text,
  retry,
  label,
  busy = false,
}: {
  text: string;
  retry?: () => void;
  label?: string;
  busy?: boolean;
}) {
  const { t } = usePhoneLanguage();
  const retryLabel = t("retryRead");
  return (
    <View style={styles.row} accessibilityState={{ busy }}>
      {retry ? (
        <Feather name="alert-circle" size={16} color={colors.warn} />
      ) : busy ? (
        <ActivityIndicator color={colors.muted} />
      ) : null}
      <Text
        accessibilityLiveRegion="polite"
        style={[ui.muted, styles.text, retry && styles.warning]}
      >
        {text}
      </Text>
      {retry && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label ?? retryLabel}
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          style={styles.action}
          onPress={retry}
        >
          <Text style={ui.ghostText}>{retryLabel}</Text>
        </Pressable>
      )}
    </View>
  );
}

export function DirectoryStatus({ app }: { app: RemoteApp }) {
  const { t } = usePhoneLanguage();
  if (app.workSessionRead?.status !== "error" || app.status !== "online") return null;
  return (
    <ReadStatus
      text={app.sessions.length ? t("directoryReadOnly") : t("incompleteSessionSync")}
      label={t("retrySessionSync")}
      busy={app.loading.sessions}
      retry={() => app.refreshSessions([])}
    />
  );
}

const styles = StyleSheet.create({
  row: { ...ui.row, flexShrink: 1, gap: 8, paddingHorizontal: 12, minHeight: 44 },
  text: { flex: 1, lineHeight: 19, paddingVertical: 6 },
  warning: { color: colors.warn },
  action: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
});
