import Feather from "@expo/vector-icons/Feather";
import { Camera, CameraView } from "expo-camera";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { EdgeBack } from "./EdgeBack";
import { pairingImageCodes } from "./pairing-image";
import { usePhoneLanguage } from "./phone-language";
import type { PhoneTranslate } from "./phone-messages";
import { colors, ui } from "./theme";

type ImageSource = "photos" | "files";

function chooseSource(t: PhoneTranslate): Promise<ImageSource | null> {
  return new Promise((resolve) => {
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        { options: [t("pairingPhoto"), t("pairingFile"), t("cancel")], cancelButtonIndex: 2 },
        (index) => resolve(index === 0 ? "photos" : index === 1 ? "files" : null),
      );
    } else {
      Alert.alert(
        t("importPairingImage"),
        undefined,
        [
          { text: t("cancel"), style: "cancel", onPress: () => resolve(null) },
          { text: t("pairingFile"), onPress: () => resolve("files") },
          { text: t("pairingPhoto"), onPress: () => resolve("photos") },
        ],
        { cancelable: true, onDismiss: () => resolve(null) },
      );
    }
  });
}

export function PairingScanner({
  onClose,
  onCameraCode,
  onImageCodes,
  help,
}: {
  onClose: () => void;
  onCameraCode: (data: string) => void;
  onImageCodes: (codes: string[]) => boolean;
  help: ReactNode;
}) {
  const { t } = usePhoneLanguage();
  const [camera, setCamera] = useState<"starting" | "ready" | "noCamera" | "cameraUnavailable">(
    "starting",
  );
  const [problem, setProblem] = useState<"noPairingCode" | "unreadableQr">();
  const [reading, setReading] = useState(false);
  const active = useRef(true);
  const picking = useRef(false);
  useEffect(() => {
    let mounted = true;
    active.current = true;
    void Camera.requestCameraPermissionsAsync()
      .then(({ granted }) => {
        if (mounted) setCamera(granted ? "ready" : "noCamera");
      })
      .catch(() => {
        if (mounted) setCamera("cameraUnavailable");
      });
    return () => {
      mounted = false;
      active.current = false;
    };
  }, []);

  const close = () => {
    active.current = false;
    onClose();
  };

  const importImage = async () => {
    if (!active.current || picking.current) return;
    picking.current = true;
    setProblem(undefined);
    let uri: string | undefined;
    try {
      // Mobile browsers expose the device's available image sources in a single file chooser.
      const source = Platform.OS === "web" ? "files" : await chooseSource(t);
      if (!source || !active.current) return;
      const result =
        source === "files"
          ? await DocumentPicker.getDocumentAsync({
              type: "image/*",
              copyToCacheDirectory: true,
              base64: false,
            })
          : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"] });
      if (result.canceled) return;
      uri = result.assets[0]?.uri;
      if (!uri || !active.current) return;
      setReading(true);
      const codes = await pairingImageCodes(uri);
      if (!active.current) return;
      if (onImageCodes(codes)) active.current = false;
      else setProblem("noPairingCode");
    } catch {
      if (active.current) setProblem("unreadableQr");
    } finally {
      if (Platform.OS === "web" && uri?.startsWith("blob:")) URL.revokeObjectURL(uri);
      picking.current = false;
      if (active.current) setReading(false);
    }
  };

  const cameraProblem =
    camera === "noCamera" || camera === "cameraUnavailable" ? camera : undefined;
  return (
    <Modal visible onRequestClose={close}>
      <View style={ui.screen}>
        {camera === "ready" && (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onMountError={() => setCamera("cameraUnavailable")}
            onBarcodeScanned={({ data }) => {
              if (!active.current || picking.current) return;
              active.current = false;
              onCameraCode(data);
            }}
          />
        )}
        <SafeAreaView
          style={[styles.overlay, cameraProblem && { justifyContent: "center" }]}
          pointerEvents="box-none"
        >
          <View style={styles.footer}>
            {cameraProblem && <Feather name="camera-off" size={28} color={colors.muted} />}
            <Text style={[ui.text, { textAlign: "center" }]} accessibilityLiveRegion="polite">
              {reading ? t("readingPairing") : t(problem ?? cameraProblem ?? "scanPrompt")}
            </Text>
            <View style={styles.actions}>
              <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
                <Text style={ui.ghostText}>{t("cancel")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("importPairingImage")}
                style={styles.image}
                disabled={reading}
                onPress={() => void importImage()}
              >
                {reading ? (
                  <ActivityIndicator color={colors.accentText} />
                ) : (
                  <Feather name="image" size={19} color={colors.accentText} />
                )}
                <Text style={ui.buttonText}>{t("importPairingImage")}</Text>
              </Pressable>
            </View>
            {help}
          </View>
        </SafeAreaView>
        <EdgeBack onBack={close} />
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: "flex-end" },
  footer: {
    padding: 16,
    gap: 14,
    alignItems: "center",
    backgroundColor: colors.panel,
    margin: 12,
    borderRadius: 18,
  },
  actions: { ...ui.row, flexWrap: "wrap", justifyContent: "center", gap: 10 },
  image: { ...ui.button, ...ui.row, gap: 8 },
});
