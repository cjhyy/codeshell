import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { colors, ui } from "./theme";

export interface ComputerDestination {
  name: string;
  origin: string;
  uri: string;
}
export function ComputerRelay({
  computer,
  onClose,
}: {
  computer: ComputerDestination;
  onClose: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const view = useRef<WebView<{}>>(null);
  const closing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function close() {
    if (closing.current) return;
    closing.current = true;
    if (failed || loading) {
      onClose();
      return;
    }
    // The isolated workspace owns both Host and relay cookies. Revoke both on exit.
    view.current?.injectJavaScript(
      `(async()=>{for(const p of ['/api/v1/relay/session/logout','/__relay/logout'])try{await fetch(p,{method:'POST',credentials:'same-origin',redirect:'error'})}catch{} window.ReactNativeWebView.postMessage('workspace-closed')})();true;`,
    );
    timer.current = setTimeout(onClose, 1700);
  }
  return (
    <SafeAreaView style={ui.screen}>
      <View style={[ui.row, { paddingHorizontal: 16, minHeight: 50, gap: 14 }]}>
        <Pressable accessibilityRole="button" onPress={close} hitSlop={10}>
          <Text style={ui.ghostText}>‹ 我的电脑</Text>
        </Pressable>
        <Text numberOfLines={1} style={[ui.title, { flex: 1 }]}>
          {computer.name}
        </Text>
        {loading && !failed && <ActivityIndicator color={colors.accent} />}
      </View>
      {failed ? (
        <View style={{ padding: 20 }}>
          <Text style={ui.text}>电脑连接已结束，请返回「我的电脑」重新连接。</Text>
        </View>
      ) : (
        <WebView<{}>
          ref={view}
          source={{ uri: computer.uri }}
          incognito
          sharedCookiesEnabled={false}
          thirdPartyCookiesEnabled={false}
          // Handle all navigations ourselves, including custom schemes that the default whitelist opens externally.
          originWhitelist={["*"]}
          setSupportMultipleWindows={false}
          javaScriptCanOpenWindowsAutomatically={false}
          onOpenWindow={() => {}}
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          onShouldStartLoadWithRequest={({ url }) => {
            try {
              const parsed = new URL(url);
              if (parsed.origin === computer.origin && !parsed.username && !parsed.password)
                return true;
            } catch {}
            setFailed(true);
            return false;
          }}
          onLoadEnd={() => setLoading(false)}
          onError={() => setFailed(true)}
          onMessage={({ nativeEvent }) => {
            if (closing.current && nativeEvent.data === "workspace-closed") {
              clearTimeout(timer.current);
              onClose();
            }
          }}
          style={{ flex: 1, backgroundColor: colors.bg }}
        />
      )}
    </SafeAreaView>
  );
}
