import { usePhoneLanguage } from "./phone-language";
import { phoneText, type PhoneMessageKey } from "./phone-messages";
import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { useCallback, useEffect, useRef, useState } from "react";
import { Modal, Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import type {
  MobileActivity,
  SessionAttachmentParamsV3,
  SessionItem,
} from "@cjhyy/code-shell-core/session-v2";
import { ChatImage, useChatThumbnails, useChatWorkbenchApi } from "./ChatImage";
import type { MimiImageRef } from "./workbench-api";
import type { ImageProgress } from "./image-transfer";
import { imageDataUri } from "./chat-image-source";
import { colors, ui } from "./theme";

type Attachment = NonNullable<Extract<SessionItem, { type: "userMessage" }>["attachments"]>[number];

type Ref = SessionAttachmentParamsV3 | MimiImageRef;
type Media = NonNullable<MobileActivity["media"]>[number];

export function WorkSessionAttachment({
  attachment,
  item,
  visible,
  media,
}: {
  attachment: Attachment;
  /** The v3 item that carries the attachment; the Host checks that it does. */
  item: Omit<SessionAttachmentParamsV3, "attachmentId">;
  visible: boolean;
  media?: Media;
}) {
  return (
    <HistoryAttachment
      name={attachment.name}
      mime={attachment.mime}
      reference={{ ...item, attachmentId: attachment.attachmentId }}
      visible={visible}
      media={media}
    />
  );
}

export function HistoryAttachment({
  reference,
  ...props
}: {
  name: string;
  mime: string;
  reference: Ref;
  visible: boolean;
  media?: Pick<Media, "preview" | "width" | "height">;
}) {
  // Revoke the previous modal and thumbnail synchronously when any coordinate changes.
  const key = JSON.stringify(reference);
  return <BoundAttachment key={key} serialized={key} {...props} />;
}

function BoundAttachment({
  name,
  mime,
  serialized,
  visible,
  media,
}: {
  name: string;
  mime: string;
  serialized: string;
  visible: boolean;
  media?: Pick<Media, "preview" | "width" | "height">;
}) {
  const { t } = usePhoneLanguage();
  const api = useChatWorkbenchApi();
  const thumbnails = useChatThumbnails();
  const load = useCallback(
    async (signal: AbortSignal, variant?: "thumbnail", progress?: ImageProgress) => {
      if (!api) throw new Error(phoneText("attachmentOffline"));
      return api.readSessionAttachment(JSON.parse(serialized) as Ref, signal, variant, progress);
    },
    [api, serialized],
  );
  const [preview, setPreview] = useState<{
    source: typeof load;
    scope: typeof thumbnails;
    uri?: string;
    error?: string;
    notice?: PhoneMessageKey;
  }>();
  const cached = preview?.source === load && preview.scope === thumbnails ? preview : undefined;
  const fullImage = useCallback(
    async (signal: AbortSignal, progress?: ImageProgress) => {
      const payload = await load(signal, undefined, progress);
      return imageDataUri(payload.bytes, payload.mime);
    },
    [load],
  );
  const isImage = /^image\/(png|jpeg|gif|webp)$/.test(mime);
  const originalOnly = media?.preview === "original";
  useEffect(
    () =>
      api?.onAccessLost(() =>
        setPreview({ source: load, scope: thumbnails, notice: "checkReadAccessAgain" }),
      ),
    [api, load, thumbnails],
  );
  useEffect(() => {
    if (!visible || !isImage || !api || cached || originalOnly) return;
    const hit = thumbnails?.get(serialized);
    if (hit) {
      setPreview({ source: load, scope: thumbnails, uri: hit });
      return;
    }
    const controller = new AbortController();
    void load(controller.signal, "thumbnail")
      .then((payload) => {
        if (controller.signal.aborted) return;
        const uri = imageDataUri(payload.bytes, payload.mime);
        thumbnails?.keep(serialized, uri);
        setPreview({ source: load, scope: thumbnails, uri });
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setPreview({
            source: load,
            scope: thumbnails,
            ...(error instanceof Error
              ? { error: error.message }
              : { notice: "previewUnavailable" as const }),
          });
      });
    return () => controller.abort();
  }, [api, isImage, load, cached, visible, originalOnly, thumbnails, serialized]);

  if (isImage)
    return (
      <View style={{ maxWidth: 160, gap: 3 }}>
        <ChatImage name={name} preview={cached?.uri} fullImage={fullImage} imageKey={serialized} />
        {cached?.notice || cached?.error || originalOnly ? (
          <Text style={ui.muted}>
            {cached?.notice ? t(cached.notice) : cached?.error || t("tapForOriginal")}
          </Text>
        ) : null}
      </View>
    );
  return <WorkSessionFile name={name} mime={mime} load={load} />;
}

function WorkSessionFile({
  name,
  mime,
  load,
}: {
  name: string;
  mime: string;
  load(signal: AbortSignal): Promise<{ bytes: ArrayBuffer; mime: string }>;
}) {
  const { t } = usePhoneLanguage();
  const insets = useSafeAreaInsets();
  const pending = useRef<AbortController | undefined>(undefined);
  const [pdf, setPdf] = useState<File>();
  const api = useChatWorkbenchApi();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => api?.onAccessLost(() => setPdf(undefined)), [api]);
  useEffect(() => () => pending.current?.abort(), [load]);
  useEffect(
    () => () => {
      try {
        if (pdf?.exists) pdf.delete();
      } catch {
        /* The OS may already have pruned the cache. */
      }
    },
    [pdf],
  );

  const open = async () => {
    if (pending.current || pdf) return;
    if (Platform.OS !== "web" && !(Platform.OS === "ios" && mime === "application/pdf")) {
      setError(t("attachmentTypeUnsupported"));
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setError("");
    setLoading(true);
    try {
      const original = await load(controller.signal);
      if (controller.signal.aborted) return;
      if (Platform.OS === "web") {
        const url = URL.createObjectURL(new Blob([original.bytes], { type: original.mime }));
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        try {
          link.click();
        } finally {
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      } else {
        if (original.mime !== "application/pdf") throw new Error(t("attachmentFormatChanged"));
        const file = new File(Paths.cache, "codeshell-attachment-" + randomUUID() + ".pdf");
        try {
          file.write(new Uint8Array(original.bytes));
          setPdf(file);
        } catch (error) {
          if (file.exists) file.delete();
          throw error;
        }
      }
    } catch (error) {
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : t("attachmentLoadFailed"));
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("openAttachment") + " " + name}
        disabled={loading}
        style={ui.ghostButton}
        onPress={() => void open()}
      >
        <Text style={ui.ghostText}>{loading ? t("readingContent") : name}</Text>
      </Pressable>
      {!!error && (
        <Text style={ui.muted} accessibilityRole="alert">
          {error}
        </Text>
      )}
      {pdf && (
        <Modal visible onRequestClose={() => setPdf(undefined)}>
          <View style={{ flex: 1, backgroundColor: colors.bg, paddingTop: insets.top }}>
            <Pressable
              accessibilityRole="button"
              style={ui.ghostButton}
              onPress={() => setPdf(undefined)}
            >
              <Text style={ui.ghostText}>
                {t("closePrefix")} {name}
              </Text>
            </Pressable>
            <WebView
              source={{ uri: pdf.uri }}
              originWhitelist={["*"]}
              allowingReadAccessToURL={pdf.uri}
              allowFileAccess
              javaScriptEnabled={false}
              onShouldStartLoadWithRequest={({ url }) => url === pdf.uri || url === "about:blank"}
              onError={() => {
                setPdf(undefined);
                setError(t("pdfUnsupported"));
              }}
            />
          </View>
        </Modal>
      )}
    </>
  );
}
