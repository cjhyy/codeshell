import { randomUUID } from "expo-crypto";
import { File, Paths } from "expo-file-system";
import { useCallback, useEffect, useRef, useState } from "react";
import { Modal, Platform, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import type { SessionAttachmentParams, SessionOutputPage } from "@cjhyy/code-shell-core/session-v2";
import { ChatImage, useChatWorkbenchApi } from "./ChatImage";
import { imageDataUri } from "./chat-image-source";
import { colors, ui } from "./theme";

type Attachment = NonNullable<SessionOutputPage["items"][number]["attachments"]>[number];

export function WorkSessionAttachment({
  attachment,
  item,
  visible,
}: {
  attachment: Attachment;
  item: Omit<SessionAttachmentParams, "attachmentId">;
  visible: boolean;
}) {
  const api = useChatWorkbenchApi();
  const { attachmentId, name, mime } = attachment;
  const { hostId, projectId, sessionId, itemId, after } = item;
  const load = useCallback(
    (signal: AbortSignal, variant?: "thumbnail") => {
      if (!api) throw new Error("会话附件连接不可用。");
      return api.readSessionAttachment(
        { hostId, projectId, sessionId, itemId, after, attachmentId },
        signal,
        variant,
      );
    },
    [api, hostId, projectId, sessionId, itemId, after, attachmentId],
  );
  const fullImage = useCallback(
    async (signal: AbortSignal) => {
      const payload = await load(signal);
      return imageDataUri(payload.bytes, payload.mime);
    },
    [load],
  );

  const isImage = /^image\/(png|jpeg|gif|webp)$/.test(mime);
  const [preview, setPreview] = useState<{ source: typeof load; uri: string }>();
  const thumbnail = preview?.source === load ? preview.uri : undefined;
  useEffect(() => {
    if (!visible || !isImage || !api || thumbnail) return;
    const controller = new AbortController();
    void load(controller.signal, "thumbnail")
      .then((payload) => {
        if (!controller.signal.aborted)
          setPreview({ source: load, uri: imageDataUri(payload.bytes, payload.mime) });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [api, isImage, load, thumbnail, visible]);

  if (isImage) return <ChatImage name={name} preview={thumbnail} fullImage={fullImage} />;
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
  const insets = useSafeAreaInsets();
  const pending = useRef<AbortController | undefined>(undefined);
  const [pdf, setPdf] = useState<File>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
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
      setError("此设备暂不支持打开这种附件。");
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
        if (original.mime !== "application/pdf") throw new Error("附件格式已变化。");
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
        setError(error instanceof Error ? error.message : "未能读取附件，请重试。");
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setLoading(false);
    }
  };
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={"打开附件 · " + name}
        disabled={loading}
        style={ui.ghostButton}
        onPress={() => void open()}
      >
        <Text style={ui.ghostText}>{loading ? "正在读取…" : name}</Text>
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
              <Text style={ui.ghostText}>关闭 · {name}</Text>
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
                setError("此设备无法预览该 PDF。");
              }}
            />
          </View>
        </Modal>
      )}
    </>
  );
}
