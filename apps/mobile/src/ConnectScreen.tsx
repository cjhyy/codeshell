import { useState } from "react";
import { Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { parseHostInput, type HostTarget } from "./platform";
import { colors, ui } from "./theme";

export function ConnectScreen({
  initialError,
  onConnect,
}: {
  initialError?: string;
  onConnect: (target: HostTarget) => void;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState(initialError);
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();

  const submit = (value: string) => {
    const target = parseHostInput(value);
    if (!target) {
      setError("没有识别出电脑地址。请扫描桌面端「手机遥控」里的二维码，或粘贴配对链接。");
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
    setScanning(true);
  };

  if (scanning) {
    return (
      <View style={ui.screen}>
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={({ data }) => {
            setScanning(false);
            submit(data);
          }}
        />
        <View style={styles.scanFooter}>
          <Text style={[ui.text, { marginBottom: 12 }]}>对准桌面端「手机遥控」里的二维码</Text>
          <Pressable style={ui.ghostButton} onPress={() => setScanning(false)}>
            <Text style={ui.ghostText}>取消</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={[ui.screen, styles.container]}>
      <Text style={styles.brand}>CodeShell</Text>
      <Text style={[ui.muted, { marginBottom: 28 }]}>连接你电脑上的 CodeShell</Text>

      <Pressable style={ui.button} onPress={startScan} accessibilityRole="button">
        <Text style={ui.buttonText}>扫码配对</Text>
      </Pressable>

      <Text style={[ui.muted, { marginTop: 28, marginBottom: 8 }]}>
        {Platform.OS === "web" ? "粘贴配对链接" : "或者粘贴配对链接 / 电脑地址"}
      </Text>
      <TextInput
        style={ui.input}
        value={text}
        onChangeText={setText}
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

      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { paddingHorizontal: 24, justifyContent: "center" },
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
