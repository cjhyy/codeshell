import { ActivityIndicator, Pressable, Text } from "react-native";
import type { PhoneApp } from "./demo-app";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

type History = Pick<
  PhoneApp,
  | "status"
  | "historyHasEarlier"
  | "historyLoadingEarlier"
  | "historyEarlierError"
  | "loadEarlierHistory"
>;

export function historyPaging(app: History, initialLoading: boolean) {
  const ready = !initialLoading && app.status === "online" && !app.historyLoadingEarlier;
  const load = () => {
    void app.loadEarlierHistory?.().catch(() => {});
  };
  return {
    onEndReachedThreshold: 0.25,
    onEndReached: () => {
      if (ready && app.historyHasEarlier && !app.historyEarlierError) load();
    },
    ListFooterComponent: app.historyLoadingEarlier ? (
      <ActivityIndicator style={{ margin: 12 }} color={colors.muted} />
    ) : app.historyEarlierError ? (
      <HistoryRetry disabled={!ready} retry={load} />
    ) : undefined,
  };
}

function HistoryRetry({ disabled, retry }: { disabled: boolean; retry: () => void }) {
  const { t } = usePhoneLanguage();
  return (
    <Pressable
      accessibilityRole="button"
      style={[ui.ghostButton, { margin: 12 }]}
      disabled={disabled}
      onPress={retry}
    >
      <Text style={ui.ghostText}>{t("retryEarlier")}</Text>
    </Pressable>
  );
}
