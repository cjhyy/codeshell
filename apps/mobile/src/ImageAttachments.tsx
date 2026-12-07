import { usePhoneLanguage } from "./phone-language";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { MOBILE_MAX_ATTACHMENTS } from "@codeshell/web/lib/mobileAttachments";
import { pickPhoneImages } from "./image-picker";
import type { MobileMessageDraft } from "./message-draft";
import { colors, ui } from "./theme";

export function ImageAttachments({
  draft,
  online,
  onChange,
}: {
  draft: MobileMessageDraft;
  online: boolean;
  onChange: () => void;
}) {
  const { t } = usePhoneLanguage();
  const mounted = useRef(false);
  const busy = useRef(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string>();
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const limit = MOBILE_MAX_ATTACHMENTS - draft.attachments.length;
  const locked = draft.sending || draft.deliveryUncertain;
  const disabled = !online || locked || picking || limit === 0;
  const pick = async (kind: "photos" | "files") => {
    if (disabled || busy.current) return;
    busy.current = true;
    setPicking(true);
    setError(undefined);
    try {
      const images = await pickPhoneImages(kind, limit, t);
      if (!mounted.current) {
        for (const image of images) image.dispose?.();
        return;
      }
      draft.addImages(images, t);
      onChange();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : t("pictureRetry"));
    } finally {
      busy.current = false;
      if (mounted.current) setPicking(false);
    }
  };

  return (
    <View style={styles.container}>
      {draft.attachments.map((image) => (
        <View key={image.clientId} style={styles.image}>
          <Text style={[ui.text, styles.name]} numberOfLines={1}>
            {image.file.name}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("removeAttachment", { name: image.file.name })}
            disabled={locked}
            onPress={() => {
              draft.removeImage(image.clientId);
              onChange();
            }}
          >
            <Text style={ui.ghostText}>{t("remove")}</Text>
          </Pressable>
        </View>
      ))}
      <View style={styles.actions}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("choosePhoto")}
          disabled={disabled}
          style={[ui.ghostButton, disabled && styles.disabled]}
          onPress={() => void pick("photos")}
        >
          <Text style={ui.ghostText}>{t("photos")}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("chooseImageFile")}
          disabled={disabled}
          style={[ui.ghostButton, disabled && styles.disabled]}
          onPress={() => void pick("files")}
        >
          <Text style={ui.ghostText}>{t("imageFiles")}</Text>
        </Pressable>
        {picking && (
          <Text accessibilityLiveRegion="polite" style={ui.muted}>
            {t("preparingImages")}
          </Text>
        )}
      </View>
      {error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
    </View>
  );
}
const styles = StyleSheet.create({
  container: { paddingHorizontal: 12, paddingTop: 6, gap: 6 },
  actions: { ...ui.row, gap: 8 },
  image: { ...ui.row, backgroundColor: colors.panelAlt, padding: 8, gap: 8, borderRadius: 8 },
  name: { flex: 1, minWidth: 0 },
  error: { color: colors.err },
  disabled: { opacity: 0.45 },
});
