import Feather from "@expo/vector-icons/Feather";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { WorkbenchApi } from "./workbench-api";
import { chatAttachmentPath } from "./chat-image-source";
import { usePhoneLanguage } from "./phone-language";
import { ImageMemory, type ImageProgress } from "./image-transfer";
import { ZoomImage } from "./ZoomImage";
import { colors, ui } from "./theme";

type Scope = {
  api: WorkbenchApi;
  cwd?: string;
  id: string;
};
const ImageContext = createContext<
  (Scope & { images: ImageMemory; thumbnails: ImageMemory }) | undefined
>(undefined);
export function ChatImageScope({
  api,
  cwd,
  id,
  children,
}: Omit<Scope, "id"> & { id: string | undefined; children: ReactNode }) {
  const scope = useMemo(
    // Preserve the editor while creating a chat, without making a
    // workspace image readable before the Host binds the Session.
    () =>
      !id
        ? undefined
        : {
            api,
            cwd,
            id,
            images: new ImageMemory(),
            // Virtualized rows and the attachment sheet share previews. Scrolling
            // through previews must not evict the original the user just opened.
            thumbnails: new ImageMemory(3 * 1024 * 1024),
          },
    [api, cwd, id],
  );
  useEffect(() => {
    if (!scope) return;
    const clear = () => {
      scope.images.clear();
      scope.thumbnails.clear();
    };
    const off = api.onAccessLost(clear);
    return () => {
      off();
      clear();
    };
  }, [scope, api]);
  return <ImageContext.Provider value={scope}>{children}</ImageContext.Provider>;
}

export function useChatThumbnails() {
  return useContext(ImageContext)?.thumbnails;
}

export function useChatWorkbenchApi() {
  return useContext(ImageContext)?.api;
}

export function ChatImage({
  name,
  preview,
  fullImage,
  imageKey,
  path,
  remoteUrl,
  compact = false,
  markdown = false,
}: {
  name: string;
  preview?: string;
  fullImage?: (signal: AbortSignal, progress?: ImageProgress) => Promise<string>;
  imageKey?: string;
  path?: string;
  remoteUrl?: string;
  compact?: boolean;
  markdown?: boolean;
}) {
  const { t } = usePhoneLanguage();
  const scope = useContext(ImageContext);
  const relative = scope && !markdown && chatAttachmentPath(path, scope.cwd, scope.id);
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
  const sourcePath = relative || projectImage;
  const key = imageKey ?? relative;
  const [attempt, retry] = useState(0);
  const [loaded, setLoaded] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [progress, setProgress] = useState<number>();
  const [decoding, setDecoding] = useState(false);
  // Never render the previous original, even for one frame, when a row is
  // reused for a new image or the owner of an active transcript changes.
  const identity = useMemo(
    () => ({ scope, key, sourcePath, fullImage, remoteUrl }),
    [scope, key, sourcePath, fullImage, remoteUrl],
  );
  const [opened, setOpened] = useState<typeof identity>();
  const open = opened === identity;
  const [badPreview, setBadPreview] = useState<string>();
  const insets = useSafeAreaInsets();
  const close = () => {
    setOpened(undefined);
    setLoaded(undefined);
    setFailure(undefined);
    setProgress(undefined);
    setDecoding(false);
  };
  const original = !!fullImage || !!(scope?.cwd && sourcePath);
  useEffect(() => {
    if (!open) {
      if (opened) close();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const off = scope?.api.onAccessLost(() => {
      controller.abort();
      close();
    });
    const hit = key && scope?.images.get(key);
    const update = (value: number) => {
      if (!signal.aborted) setProgress(value);
    };
    if (hit) setLoaded(hit);
    else if (original) {
      const request = fullImage
        ? fullImage(signal, update)
        : scope!.api.readChatImage(sourcePath!, scope!.cwd!, signal, update);
      void request.then(
        (uri) => {
          if (signal.aborted) return;
          if (key) scope?.images.keep(key, uri);
          setLoaded(uri);
        },
        (error) => {
          if (!signal.aborted) setFailure(error instanceof Error ? error.message : "");
        },
      );
    }
    return () => {
      controller.abort();
      off?.();
    };
  }, [scope, sourcePath, key, fullImage, original, open, opened, attempt]);
  // A list thumbnail is never promoted to the full-screen original.
  const uri = original ? loaded : (remoteUrl ?? preview);
  const unavailable = failure !== undefined || (!uri && !original);
  const waiting = !unavailable && (!uri || decoding);
  const tile = preview ?? (key ? scope?.images.peek(key) : undefined);
  const thumbnail = compact ? styles.compact : styles.image;
  const show = () => {
    setDecoding(true);
    setFailure(undefined);
    setProgress(undefined);
    setLoaded(undefined);
    retry((n) => n + 1);
    setOpened(identity);
  };
  if (!original && !remoteUrl && !preview)
    return (
      <View
        style={[thumbnail, styles.tile]}
        accessible
        accessibilityLabel={name + " · " + t("imageUnavailable")}
      >
        <Feather name="image" size={19} color={colors.muted} />
        <Text style={ui.muted} numberOfLines={1}>
          {name}
        </Text>
        {!compact && <Text style={styles.status}>{t("imageUnavailable")}</Text>}
      </View>
    );
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("viewImage", { name })}
        style={[thumbnail, styles.tile]}
        onPress={show}
      >
        {tile && tile !== badPreview ? (
          <Image
            source={{ uri: tile }}
            style={StyleSheet.absoluteFill}
            resizeMode="cover"
            resizeMethod="resize"
            accessible
            accessibilityLabel={name}
            onError={() => setBadPreview(tile)}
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
            {unavailable ? (
              <View style={styles.center}>
                <Text style={styles.status}>{failure || t("imageUnavailable")}</Text>
                <Pressable accessibilityRole="button" onPress={show} style={ui.ghostButton}>
                  <Text style={ui.ghostText}>{t("retryRead")}</Text>
                </Pressable>
              </View>
            ) : (
              <View style={{ flex: 1 }}>
                {uri && (
                  <ZoomImage
                    key={attempt}
                    uri={uri}
                    name={name}
                    onLoad={() => setDecoding(false)}
                    onError={() => {
                      if (key) scope?.images.forget(key);
                      setFailure(t("imageUnavailable"));
                    }}
                  />
                )}
                {waiting && (
                  <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
                    <ActivityIndicator color={colors.chatAccent} />
                    <Text style={ui.muted} accessibilityLiveRegion="polite">
                      {uri ? t("decodingImage") : t("loadingOriginal")}
                      {!uri && progress !== undefined ? " " + Math.floor(progress * 100) + "%" : ""}
                    </Text>
                  </View>
                )}
              </View>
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
  center: { flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 20 },
  status: { ...ui.muted, textAlign: "center" },
});
