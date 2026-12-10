import { ChatImage } from "./ChatImage";
import { usePhoneLanguage } from "./phone-language";
import { useEffect, useRef, useState } from "react";
import Feather from "@expo/vector-icons/Feather";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { MOBILE_MAX_ATTACHMENTS } from "@codeshell/web/lib/mobileAttachments";
import { pickPhoneAttachments } from "./attachment-picker";
import type { MobileMessageDraft } from "./message-draft";
import { colors, ui } from "./theme";
import { composerBottomPadding } from "./keyboard-layout";
import { useKeyboardVisible } from "./KeyboardAvoidingBox";

export function PhoneComposer({
  draft,
  online,
  onChange,
  onSend,
  onStop,
  canStop,
  onGoal,
  onPlugins,
  editable = true,
  attachments = true,
  placeholder,
  bottomInset,
}: {
  draft: MobileMessageDraft;
  online: boolean;
  onChange: () => void;
  onSend: () => void;
  onStop: () => void;
  canStop: boolean;
  onGoal?: () => void;
  onPlugins?: () => void;
  editable?: boolean;
  attachments?: boolean;
  placeholder: string;
  bottomInset: number;
}) {
  const { t } = usePhoneLanguage();
  const keyboardVisible = useKeyboardVisible();
  const [sources, setSources] = useState(false);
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
  const disabled = !online || !editable || locked || picking;
  const mediaDisabled = disabled || limit === 0;
  const pick = async (kind: "camera" | "photos" | "files") => {
    if (mediaDisabled || busy.current) return;
    setSources(false);
    busy.current = true;
    setPicking(true);
    setError(undefined);
    try {
      const files = await pickPhoneAttachments(kind, limit, t);
      if (!mounted.current) {
        for (const file of files) file.dispose?.();
        return;
      }
      draft.addAttachments(files, t);
      onChange();
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : t("attachmentRetry"));
    } finally {
      busy.current = false;
      if (mounted.current) setPicking(false);
    }
  };

  const sendDisabled = !online || !editable || draft.empty || draft.sending;
  return (
    <View
      style={[
        styles.container,
        { paddingBottom: composerBottomPadding(bottomInset, keyboardVisible) },
      ]}
    >
      {!!draft.attachments.length && (
        <ScrollView
          horizontal
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.previews}
        >
          {draft.attachments.map((attachment) => (
            <View key={attachment.clientId} style={styles.image}>
              {attachment.previewUri ? (
                <ChatImage
                  compact
                  name={attachment.file.name}
                  preview={attachment.previewUri}
                  fullImage={attachment.fullImage}
                />
              ) : (
                <>
                  <Feather
                    name={attachment.kind === "file" ? "file" : "image"}
                    size={16}
                    color={colors.muted}
                  />
                  <Text style={[ui.muted, styles.name]} numberOfLines={1}>
                    {attachment.file.name}
                  </Text>
                </>
              )}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("removeAttachment", { name: attachment.file.name })}
                style={styles.remove}
                disabled={locked}
                onPress={() => {
                  draft.removeAttachment(attachment.clientId);
                  onChange();
                }}
              >
                <Feather name="x" size={15} color={colors.text} />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      )}
      {attachments && sources && (
        <View style={styles.menu}>
          {(["camera", "photos", "files"] as const).map((kind) => (
            <Pressable
              key={kind}
              accessibilityRole="button"
              disabled={mediaDisabled}
              accessibilityLabel={t(
                kind === "camera" ? "takePhoto" : kind === "photos" ? "choosePhoto" : "chooseFile",
              )}
              onPress={() => void pick(kind)}
              style={[styles.source, mediaDisabled && styles.dim]}
            >
              <Feather
                name={kind === "camera" ? "camera" : kind === "photos" ? "image" : "paperclip"}
                size={17}
                color={colors.chatAccent}
              />
              <Text style={ui.ghostText}>{t(kind === "camera" ? "takePhoto" : kind)}</Text>
            </Pressable>
          ))}
          {onPlugins && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("conversationPlugins")}
              disabled={disabled}
              style={styles.source}
              onPress={() => {
                setSources(false);
                onPlugins();
              }}
            >
              <Feather name="package" size={17} color={colors.chatAccent} />
              <Text style={ui.ghostText}>{t("conversationPlugins")}</Text>
            </Pressable>
          )}
          {onGoal && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("currentGoal")}
              disabled={disabled}
              style={styles.source}
              onPress={() => {
                setSources(false);
                onGoal();
              }}
            >
              <Feather name="target" size={17} color={colors.chatAccent} />
              <Text style={ui.ghostText}>{t("currentGoal")}</Text>
            </Pressable>
          )}
        </View>
      )}
      {error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
      <View style={styles.box}>
        {attachments && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("addAttachment")}
            accessibilityState={{ expanded: sources, disabled }}
            disabled={disabled}
            onPress={() => setSources(!sources)}
            style={styles.attach}
          >
            {picking ? (
              <ActivityIndicator
                size="small"
                color={colors.muted}
                accessibilityLabel={t("preparingAttachments")}
              />
            ) : (
              <Feather
                name={sources ? "x" : "plus"}
                size={21}
                color={disabled ? colors.muted : colors.text}
              />
            )}
          </Pressable>
        )}
        <TextInput
          accessibilityLabel={t("messageInput")}
          editable={editable}
          multiline
          style={[styles.input, !draft.text && { height: 40 }, !attachments && { marginLeft: 10 }]}
          onFocus={() => setSources(false)}
          placeholder={canStop ? t("followUp") : placeholder}
          placeholderTextColor={colors.muted}
          value={draft.text}
          onChangeText={(text) => {
            draft.edit(text);
            onChange();
          }}
        />
        {(!canStop || !draft.empty) && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("send")}
            disabled={sendDisabled}
            onPress={onSend}
            style={[styles.send, sendDisabled && { backgroundColor: colors.panelAlt }]}
          >
            {draft.sending ? (
              <ActivityIndicator size="small" color={colors.muted} />
            ) : (
              <Feather
                name="arrow-up"
                size={19}
                color={sendDisabled ? colors.muted : colors.accentText}
              />
            )}
          </Pressable>
        )}
        {canStop && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("stop")}
            onPress={onStop}
            style={[styles.send, { backgroundColor: colors.chatAccent }]}
          >
            <View style={styles.square} />
          </Pressable>
        )}
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  container: { paddingHorizontal: 12, paddingTop: 4, gap: 5 },
  box: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 3,
    padding: 4,
    borderRadius: 24,
    backgroundColor: colors.panel,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  attach: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
  input: {
    flex: 1,
    minWidth: 0,
    maxHeight: 140,
    minHeight: 40,
    paddingTop: 9,
    paddingBottom: 9,
    fontSize: 16,
    lineHeight: 22,
    color: colors.text,
  },
  send: {
    width: 36,
    height: 36,
    margin: 2,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: colors.accent,
  },
  square: { width: 12, height: 12, borderRadius: 2, backgroundColor: colors.bg },
  menu: {
    ...ui.row,
    alignItems: "stretch",
    flexWrap: "wrap",
    gap: 6,
    padding: 8,
    backgroundColor: colors.panel,
    borderRadius: 16,
  },
  previews: { gap: 6 },
  dim: { opacity: 0.5 },
  source: {
    ...ui.row,
    gap: 6,
    minHeight: 44,
    flexBasis: "30%",
    flexGrow: 1,
    paddingHorizontal: 8,
    borderRadius: 12,
    backgroundColor: colors.panelAlt,
  },
  image: {
    ...ui.row,
    alignSelf: "flex-start",
    backgroundColor: colors.panelAlt,
    paddingLeft: 10,
    gap: 8,
    borderRadius: 8,
  },
  remove: { width: 34, height: 34, alignItems: "center", justifyContent: "center" },
  name: { flexShrink: 1, minWidth: 0, maxWidth: 140 },
  error: { color: colors.err },
});
