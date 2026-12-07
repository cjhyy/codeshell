import { PhoneLanguageControl, usePhoneLanguage } from "./phone-language";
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
  const { t } = usePhoneLanguage();
  const [text, setText] = useState("");
  const [error, setError] = useState(initialError);
  const scanningActive = useRef(false);
  const [scanning, setScanning] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();

  const submit = (value: string) => {
    const target = parseHostInput(value);
    if (!target) {
      setError(t("invalidPairing"));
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
        setError(t("noCamera"));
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
          setError(t("helpFailed"));
        })
      }
    >
      <Text style={ui.ghostText}>{t("help")}</Text>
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
          <Text style={[ui.text, { marginBottom: 12 }]}>{t("scanPrompt")}</Text>
          <Pressable style={ui.ghostButton} onPress={() => setScanning(false)}>
            <Text style={ui.ghostText}>{t("cancel")}</Text>
          </Pressable>
          {helpLink}
        </View>
      </View>
    );
  }

  return (
    <SafeAreaView style={ui.screen}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.container}>
        <View style={[ui.row, { justifyContent: "space-between" }]}>
          <Text style={styles.brand}>CodeShell</Text>
          <PhoneLanguageControl />
        </View>
        <Text style={[ui.title, { marginBottom: 8 }]}>{t("connectComputer")}</Text>
        <Text style={[ui.muted, { marginBottom: 24 }]}>{t("connectInstructions")}</Text>

        <Pressable
          style={ui.button}
          onPress={() => void startScan().catch(() => setError(t("cameraUnavailable")))}
          accessibilityRole="button"
        >
          <Text style={ui.buttonText}>{t("scan")}</Text>
        </Pressable>

        <Pressable
          onPress={onDemo}
          style={[ui.ghostButton, { marginTop: 12 }]}
          accessibilityRole="button"
          accessibilityHint={t("demoHint")}
        >
          <Text style={ui.ghostText}>{t("demoStart")}</Text>
        </Pressable>

        <Text style={[ui.muted, { marginTop: 28, marginBottom: 8 }]}>{t("pasteAddress")}</Text>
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
          accessibilityLabel={t("pairingLink")}
        />
        <Pressable
          style={[ui.ghostButton, { marginTop: 12 }]}
          onPress={() => submit(text)}
          accessibilityRole="button"
        >
          <Text style={ui.ghostText}>{t("connect")}</Text>
        </Pressable>

        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
        <View style={styles.remote}>
          <Text style={ui.title}>{t("otherNetwork")}</Text>
          <Text style={ui.muted}>{t("relayInstructions")}</Text>
          <Pressable
            style={ui.ghostButton}
            accessibilityRole="link"
            onPress={() =>
              void Linking.openURL("https://codeshell.site/app?target=choose").catch(() =>
                setError(t("openBrowserFailed")),
              )
            }
          >
            <Text style={ui.ghostText}>{t("browserComputers")}</Text>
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
