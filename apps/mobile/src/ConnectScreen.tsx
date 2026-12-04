import { useRef, useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { AccountScreen } from "./AccountScreen";
import { parseHostInput, type HostTarget } from "./host-target";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, ui } from "./theme";

export function ConnectScreen({
  initialDirect,
  initialError,
  lastOrigin,
  onConnect,
}: {
  initialDirect?: boolean;
  initialError?: string;
  lastOrigin?: string;
  onConnect: (target: HostTarget) => void;
}) {
  const [mode, setMode] = useState<"direct" | "account">(
    initialDirect || initialError ? "direct" : "account",
  );
  const [text, setText] = useState("");
  const [error, setError] = useState(initialError);
  const scanningActive = useRef(false);
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();

  const submit = (value: string) => {
    const target = parseHostInput(value);
    if (!target) {
      setError("请使用桌面端「手机遥控」生成的配对链接。公网地址需要 HTTPS。");
      return;
    }
    setError(undefined);
    onConnect(target);
  };

  const startScan = async () => {
    if (!permission?.granted) {
      const next = await requestPermission();
      if (!next.granted) {
        setError("没有相机权限，可以改为粘贴配对链接。");
        return;
      }
    }
    scanningActive.current = true;
    setScanning(true);
  };

  const helpLink = (
    <Pressable
      style={[ui.ghostButton, { marginTop: 16 }]}
      accessibilityRole="link"
      onPress={() =>
        void Linking.openURL("https://codeshell.site/help/mobile/").catch(() => {
          scanningActive.current = false;
          setScanning(false);
          setError("使用说明暂时无法打开，请访问 codeshell.site/help/mobile/。");
        })
      }
    >
      <Text style={ui.ghostText}>使用说明、隐私与支持</Text>
    </Pressable>
  );

  if (mode === "account")
    return (
      <AccountScreen
        lastOrigin={lastOrigin}
        onReconnect={() => {
          if (lastOrigin) onConnect({ origin: lastOrigin });
        }}
        onBack={() => setMode("direct")}
      />
    );

  if (scanning) {
    return (
      <View style={ui.screen}>
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={({ data }) => {
            if (!scanningActive.current) return;
            scanningActive.current = false;
            setScanning(false);
            submit(data);
          }}
        />
        <View style={styles.scanFooter}>
          <Text style={[ui.text, { marginBottom: 12 }]}>对准桌面端「手机遥控」里的二维码</Text>
          <Pressable style={ui.ghostButton} onPress={() => setScanning(false)}>
            <Text style={ui.ghostText}>取消</Text>
          </Pressable>
          {helpLink}
        </View>
      </View>
    );
  }

  return (
    <SafeAreaView style={ui.screen}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.container}>
        <Text style={styles.brand}>CodeShell</Text>
        <Text style={[ui.title, { marginBottom: 8 }]}>连接自己的电脑</Text>
        <Text style={[ui.muted, { marginBottom: 24 }]}>
          在电脑端打开「手机遥控」并生成配对码。同一网络可选局域网，跨网可选 Cloudflare 隧道。
        </Text>

        <Pressable
          style={ui.button}
          onPress={() =>
            void startScan().catch(() => setError("相机暂时不可用，可以粘贴配对链接。"))
          }
          accessibilityRole="button"
        >
          <Text style={ui.buttonText}>扫码配对</Text>
        </Pressable>

        {lastOrigin && (
          <Pressable
            accessibilityRole="button"
            style={[ui.ghostButton, { marginTop: 12 }]}
            onPress={() => submit(lastOrigin)}
          >
            <Text style={ui.ghostText}>上次的电脑 · {lastOrigin}</Text>
          </Pressable>
        )}

        <Text style={[ui.muted, { marginTop: 28, marginBottom: 8 }]}>
          或粘贴配对链接 / 电脑地址
        </Text>
        <TextInput
          style={ui.input}
          value={text}
          onChangeText={setText}
          maxLength={2048}
          placeholder="http://192.168.1.5:7788/mobile?pairing=…"
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          onSubmitEditing={() => submit(text)}
          accessibilityLabel="配对链接"
        />
        <Pressable
          style={[ui.ghostButton, { marginTop: 12 }]}
          onPress={() => submit(text)}
          accessibilityRole="button"
        >
          <Text style={ui.ghostText}>连接</Text>
        </Pressable>

        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
        <Pressable
          accessibilityRole="button"
          style={[ui.ghostButton, { marginTop: 16 }]}
          onPress={() => setMode("account")}
        >
          <Text style={ui.ghostText}>账号登录 / 云端聊天</Text>
        </Pressable>
        {helpLink}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 24, justifyContent: "center" },
  brand: { color: colors.text, fontSize: 30, fontWeight: "700", marginBottom: 6 },
  error: { color: colors.err, marginTop: 16, fontSize: 14, lineHeight: 20 },
  scanFooter: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 48,
    alignItems: "center",
  },
});
