import Feather from "@expo/vector-icons/Feather";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { WorkbenchApi } from "./workbench-api";
import { chatAttachmentPath } from "./chat-image-source";
import { usePhoneLanguage } from "./phone-language";
import { colors, ui } from "./theme";

type Scope = {
  api: WorkbenchApi;
  cwd?: string;
  id: string;
  roomHost?: string;
  roomThread?: string;
};
const ImageContext = createContext<Scope | undefined>(undefined);
export function ChatImageScope({
  api,
  cwd,
  id,
  roomHost,
  roomThread,
  children,
}: Scope & { children: ReactNode }) {
  const scope = useMemo(
    () => ({ api, cwd, id, roomHost, roomThread }),
    [api, cwd, id, roomHost, roomThread],
  );
  return <ImageContext.Provider value={scope}>{children}</ImageContext.Provider>;
}

export function useChatScope() {
  return useContext(ImageContext);
}

export function useChatWorkbenchApi() {
  return useContext(ImageContext)?.api;
}

export function ChatImage({
  name,
  preview,
  fullImage,
  path,
  remoteUrl,
  compact = false,
  markdown = false,
}: {
  name: string;
  preview?: string;
  fullImage?: (signal: AbortSignal) => Promise<string>;
  path?: string;
  remoteUrl?: string;
  compact?: boolean;
  markdown?: boolean;
}) {
  const { t } = usePhoneLanguage();
  const scope = useContext(ImageContext);
  const relative =
    scope &&
    scope.roomThread === undefined &&
    !markdown &&
    chatAttachmentPath(path, scope.cwd, scope.id);
  const [requested, setRequested] = useState(false);
  const workspace = scope?.cwd?.replace(/\\/g, "/").replace(/\/$/, "");
  const normalized = path?.replace(/\\/g, "/");
  const markdownPath =
    normalized && workspace && normalized.startsWith(workspace + "/")
      ? normalized.slice(workspace.length + 1)
      : normalized?.replace(/^\.\//, "");
  const projectImage =
    markdown &&
    markdownPath &&
    !markdownPath.startsWith("/") &&
    !/[\\:\u0000-\u001f]/.test(markdownPath) &&
    !markdownPath.split("/").some((part) => !part || part.startsWith(".")) &&
    /\.(png|jpe?g|gif|webp)$/i.test(markdownPath)
      ? markdownPath
      : undefined;
  const sourcePath = requested ? relative || projectImage : undefined;
  const [attempt, retry] = useState(0);
  const [loaded, setLoaded] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [reason, setReason] = useState("");
  const [open, setOpen] = useState(false);
  const insets = useSafeAreaInsets();
  useEffect(
    () =>
      scope?.api.onAccessLost(() => {
        setOpen(false);
        setLoaded(undefined);
      }),
    [scope],
  );
  const getOriginal = open && !!fullImage;
  const getHostImage = !!sourcePath && (!preview || open);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoaded(undefined);
    setFailed(false);
    setReason("");
    const request = getOriginal
      ? fullImage?.(controller.signal)
      : getHostImage && sourcePath && scope?.cwd
        ? scope.api.readChatImage(sourcePath, scope.cwd, controller.signal)
        : undefined;
    if (request)
      void request.then(
        (uri) => {
          if (active) setLoaded(uri);
        },
        (error) => {
          if (active) {
            setFailed(true);
            if (getOriginal && error instanceof Error) setReason(error.message);
          }
        },
      );
    return () => {
      active = false;
      controller.abort();
    };
  }, [scope, sourcePath, fullImage, getOriginal, getHostImage, attempt]);
  const uri = loaded ?? preview ?? (requested ? remoteUrl : undefined);
  const unavailable = failed && !preview;
  const viewerUnavailable = unavailable || (getOriginal && failed);
  const thumbnail = compact ? styles.compact : styles.image;
  const close = () => setOpen(false);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("viewImage", { name })}
        style={[thumbnail, styles.tile]}
        onPress={() => {
          if (unavailable) retry((n) => n + 1);
          setRequested(true);
          setOpen(true);
        }}
      >
        {uri && !unavailable ? (
          <Image
            source={{ uri }}
            style={StyleSheet.absoluteFill}
            resizeMode="cover"
            accessible
            accessibilityLabel={name}
            onError={() => setFailed(true)}
          />
        ) : (
          <>
            <Feather name="image" size={19} color={colors.muted} />
            <Text style={ui.muted} numberOfLines={2}>
              {name}
            </Text>
          </>
        )}
      </Pressable>
      {open && (
        <Modal visible animationType="fade" onRequestClose={close} presentationStyle="fullScreen">
          <View
            accessibilityViewIsModal
            style={[
              styles.viewer,
              { paddingTop: Math.max(insets.top, 8), paddingBottom: Math.max(insets.bottom, 8) },
            ]}
          >
            <View style={styles.bar}>
              <Text style={[ui.text, { flex: 1 }]} numberOfLines={2}>
                {name}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("closeImage")}
                onPress={close}
                style={styles.close}
              >
                <Feather name="x" size={22} color={colors.text} />
              </Pressable>
            </View>
            {uri && !viewerUnavailable ? (
              <Image
                accessibilityLabel={name}
                accessible
                source={{ uri }}
                resizeMode="contain"
                style={{ flex: 1, width: "100%" }}
                onError={() => setFailed(true)}
              />
            ) : viewerUnavailable || (!(scope?.cwd && sourcePath) && !remoteUrl && !fullImage) ? (
              <Text style={styles.status}>{reason || t("imageUnavailable")}</Text>
            ) : (
              <ActivityIndicator style={{ flex: 1 }} color={colors.chatAccent} />
            )}
          </View>
        </Modal>
      )}
    </>
  );
}
const styles = StyleSheet.create({
  compact: { width: 60, height: 60, borderRadius: 8 },
  image: { width: 106, height: 128, borderRadius: 10 },
  tile: {
    overflow: "hidden",
    backgroundColor: colors.panelAlt,
    alignItems: "center",
    justifyContent: "center",
    padding: 5,
  },
  viewer: { flex: 1, backgroundColor: colors.bg },
  bar: { ...ui.row, gap: 12, paddingHorizontal: 16 },
  close: { alignItems: "center", justifyContent: "center", height: 44, width: 44 },
  status: { ...ui.muted, textAlign: "center", margin: "auto" },
});
