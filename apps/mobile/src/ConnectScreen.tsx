import { useRef, useState } from "react";
import { Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { parseHostInput, type HostTarget } from "./host-target";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, ui } from "./theme";

export function ConnectScreen({
  initialError,
  onConnect,
  onDemo,
}: {
  initialError?: string;
  onDemo: () => void;
  onConnect: (target: HostTarget) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState(initialError);
  const scanningActive = useRef(false);
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();

  const submit = (value: string) => {
    const target = parseHostInput(value);
    if (!target) {
      setError("请使用桌面配对链接或账号页生成的 App 连接链接。公网地址需要 HTTPS。");
      return;
    }
    setError(undefined);
    setText("");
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
          手机与电脑连接同一 Wi-Fi，在桌面端打开「手机遥控」，选择局域网并生成配对码。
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

        <Pressable
          onPress={onDemo}
          style={[ui.ghostButton, { marginTop: 12 }]}
          accessibilityRole="button"
          accessibilityHint="无需配对电脑，可查看示例会话并体验审批"
        >
          <Text style={ui.ghostText}>体验本地演示</Text>
        </Pressable>

        <Text style={[ui.muted, { marginTop: 28, marginBottom: 8 }]}>
          或粘贴配对链接、App 连接链接或电脑地址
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
        <View style={styles.remote}>
          <Text style={ui.title}>电脑在其他网络？</Text>
          <Text style={ui.muted}>
            在浏览器登录同一账号，选择已开启中继的电脑，用 Passkey 生成 App
            连接链接。复制链接后回到此页粘贴。
          </Text>
          <Pressable
            style={ui.ghostButton}
            accessibilityRole="link"
            onPress={() =>
              void Linking.openURL("https://codeshell.site/app?target=choose").catch(() =>
                setError("无法打开浏览器，请访问 codeshell.site/app。"),
              )
            }
          >
            <Text style={ui.ghostText}>在浏览器打开电脑列表</Text>
          </Pressable>
        </View>
        {helpLink}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 24, justifyContent: "center" },
  remote: {
    marginTop: 26,
    paddingTop: 18,
    gap: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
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
