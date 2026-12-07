import { Linking, Pressable, Text } from "react-native";
import { usePhoneLanguage } from "./phone-language";
import { ui } from "./theme";

interface Props {
  origin: string;
  workspace?: string;
}

/** The Expo Web preview uses the Host's browser workbench. */
export function PhonePanelBrowser({ origin }: Props) {
  const { t } = usePhoneLanguage();
  return (
    <Pressable
      accessibilityRole="button"
      style={ui.ghostButton}
      onPress={() => void Linking.openURL(new URL("/mobile/", origin).href).catch(() => {})}
    >
      <Text style={ui.ghostText}>{t("desktopPanels")}</Text>
    </Pressable>
  );
}
