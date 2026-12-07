import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Modal, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { usePhoneLanguage } from "./phone-language";
import {
  allowPhonePanelNavigation,
  openPhonePanelEntry,
  type PhonePanelPage,
} from "./phone-panel-entry";
import { colors, ui } from "./theme";

interface Props {
  origin: string;
  workspace?: string;
}

export function PhonePanelBrowser({ origin, workspace }: Props) {
  const { language, t } = usePhoneLanguage();
  const [visible, setVisible] = useState(false);
  const [entry, setEntry] = useState<PhonePanelPage>();
  const [failed, setFailed] = useState(false);
  const opening = useRef<AbortController>(undefined);

  useEffect(() => () => opening.current?.abort(), [origin, workspace]);

  const close = () => {
    opening.current?.abort();
    opening.current = undefined;
    setVisible(false);
    setEntry(undefined);
  };

  const open = () => {
    opening.current?.abort();
    const controller = new AbortController();
    opening.current = controller;
    setEntry(undefined);
    setFailed(false);
    setVisible(true);
    void openPhonePanelEntry(origin, language, workspace, controller.signal)
      .then((url) => {
        if (!controller.signal.aborted) setEntry(url);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
  };

  return (
    <>
      <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={open}>
        <Text style={ui.ghostText}>{t("desktopPanels")}</Text>
      </Pressable>
      <Modal visible={visible} presentationStyle="fullScreen" onRequestClose={close}>
        <SafeAreaView style={ui.screen}>
          <View style={[ui.row, { justifyContent: "space-between", padding: 12 }]}>
            <Text style={ui.title}>{t("desktopPanels")}</Text>
            <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
              <Text style={ui.ghostText}>{t("close")}</Text>
            </Pressable>
          </View>
          {entry && !failed ? (
            <WebView
              source={entry}
              originWhitelist={["*"]}
              onShouldStartLoadWithRequest={(request) =>
                allowPhonePanelNavigation(request.url, entry.uri, request.isTopFrame)
              }
              onError={() => setFailed(true)}
              onHttpError={(event) => {
                if (event.nativeEvent.url.split("#")[0] === entry.uri.split("#")[0])
                  setFailed(true);
              }}
              incognito
              sharedCookiesEnabled={false}
              thirdPartyCookiesEnabled={false}
              mediaCapturePermissionGrantType="deny"
              geolocationEnabled={false}
              allowFileAccess={false}
              allowFileAccessFromFileURLs={false}
              allowUniversalAccessFromFileURLs={false}
              mixedContentMode="never"
              javaScriptCanOpenWindowsAutomatically={false}
              setSupportMultipleWindows={false}
            />
          ) : (
            <View style={{ padding: 16, gap: 12 }}>
              {failed ? (
                <>
                  <Text accessibilityRole="alert" style={ui.text}>
                    {t("panelOpenFailed")}
                  </Text>
                  <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={open}>
                    <Text style={ui.ghostText}>{t("retry")}</Text>
                  </Pressable>
                </>
              ) : (
                <ActivityIndicator color={colors.muted} accessibilityLabel={t("loading")} />
              )}
            </View>
          )}
        </SafeAreaView>
      </Modal>
    </>
  );
}
