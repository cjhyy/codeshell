import type { CommandCatalog, ComposerTarget } from "./composer-options";
import { CommandSuggestions } from "./SessionChatControls";
import { ChatImage } from "./ChatImage";
import { usePhoneLanguage } from "./phone-language";
import { useEffect, useRef, useState } from "react";
import Feather from "@expo/vector-icons/Feather";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { MOBILE_MAX_ATTACHMENTS } from "@codeshell/web/lib/mobileAttachments";
import { pickPhoneAttachments } from "./attachment-picker";
import { megabytes, type MobileMessageDraft } from "./message-draft";
import { colors, ui } from "./theme";
import { ComposerBar, type ComposerAction } from "./ComposerBar";
import { LostFiles, UndecidedMessage, UnsentMessages } from "./UnsentMessages";

export function PhoneComposer({
  draft,
  online,
  onChange,
  onSend,
  onGuide,
  onStop,
  canStop,
  onGoal,
  goal,
  onPlugins,
  editable = true,
  attachments = true,
  maxUploadBytes,
  placeholder,
  bottomInset,
  controls,
  members,
  compact,
  inputWarning,
  waitingForRecipient,
  commands,
  target,
}: {
  draft: MobileMessageDraft;
  online: boolean;
  onChange: () => void;
  onSend: () => void;
  onGuide?: () => void;
  onStop: () => void;
  canStop: boolean;
  goal?: import("@cjhyy/code-shell-core").MobileComposerCatalog["goalInput"];
  onGoal?: () => void;
  onPlugins?: () => void;
  editable?: boolean;
  attachments?: boolean;
  /** Set while the connected computer takes larger files. */
  maxUploadBytes?: number;
  placeholder: string;
  bottomInset: number;
  controls?: React.ReactNode;
  members?: import("@codeshell/web/lib/botChats").BotMentionChoice;
  compact?: boolean;
  inputWarning?: string;
  waitingForRecipient?: boolean;
  commands?: CommandCatalog;
  target?: ComposerTarget;
}) {
  const { t } = usePhoneLanguage();
  const locked = draft.locked;
  const { actions, disabled, picking, preparing, error } = useComposerAttachments(
    draft,
    onChange,
    !online || !editable || locked,
    maxUploadBytes,
  );
  if (onPlugins) actions.push({ title: t("conversationPlugins"), icon: "package", run: onPlugins });
  if (onGoal) actions.push({ title: t("currentGoal"), icon: "target", run: onGoal });
  const intent = draft.goalInput;
  const allowed = goal && (!draft.model || draft.model.kind === "turn") && !draft.command;
  const stale = !!intent && (!allowed || goal?.revision !== intent.revision);
  const goalTitle = (action: "continue" | "replace" | "create") =>
    t(action === "continue" ? "goalContinue" : action === "replace" ? "goalReplace" : "pursueGoal");
  if (goal && allowed && !intent && /^[a-f0-9]{64}$/.test(goal.revision)) {
    const { current, revision } = goal;
    const add = (choice: NonNullable<typeof draft.goalInput>) =>
      actions.push({
        title: goalTitle(choice.action),
        icon: "target",
        run: () => {
          draft.setGoal(choice);
          onChange();
        },
      });
    if (current === null) add({ action: "create", revision });
    else if (current?.goalId && current.revision > 0) {
      const expected = {
        revision,
        expectedGoalId: current.goalId,
        expectedRevision: current.revision,
      };
      if (!current.paused) add({ ...expected, action: "continue" });
      add({ ...expected, action: "replace" });
    }
  }
  return (
    <ComposerBar
      label={t("messageInput")}
      text={draft.text}
      editable={
        editable &&
        !draft.deliveryUncertain &&
        !(locked && (draft.attachments.length > 0 || !!intent))
      }
      placeholder={
        intent && intent.action !== "continue"
          ? t("goalPrompt")
          : canStop && !compact
            ? t("followUp")
            : placeholder
      }
      onEdit={(text) => {
        draft.edit(text);
        onChange();
      }}
      controls={controls}
      members={!locked && !draft.sending && !draft.deliveryUncertain ? members : undefined}
      compact={compact}
      bottomInset={bottomInset}
      actions={attachments ? actions : undefined}
      actionsDisabled={disabled}
      picking={picking}
      sendLabel={t(draft.deliveryUncertain ? "verifyDelivery" : "send")}
      checking={draft.deliveryUncertain}
      sending={draft.sending}
      sendDisabled={
        !!waitingForRecipient ||
        !online ||
        !editable ||
        (!!inputWarning && !draft.deliveryUncertain) ||
        draft.empty ||
        draft.sending ||
        draft.lostFiles > 0 ||
        picking ||
        (!!intent && !draft.deliveryUncertain && (stale || !draft.text.trim()))
      }
      onGuide={canStop && !draft.empty && !intent && !draft.command && !draft.deliveryUncertain
        ? onGuide : undefined}
      onSend={!canStop || !draft.empty ? onSend : undefined}
      onStop={canStop ? onStop : undefined}
    >
      {!!inputWarning && !draft.deliveryUncertain && (
        <Text
          accessibilityLiveRegion="polite"
          style={[ui.muted, styles.state, { color: colors.warn }]}
        >
          {inputWarning}
        </Text>
      )}
      <UnsentMessages draft={draft} onChange={onChange} />
      <LostFiles draft={draft} onChange={onChange} />
      {(!online || draft.storageStatus === "failed") && editable && !locked && !!draft.text && (
        <Text accessibilityLiveRegion="polite" style={[ui.muted, styles.state]}>
          {t(
            draft.storageStatus === "saved"
              ? "offlineDraft"
              : draft.storageStatus === "failed"
                ? "localDraftFailed"
                : "localDraftSaving",
          )}
        </Text>
      )}
      {online && <UndecidedMessage draft={draft} onChange={onChange} />}
      {intent && (
        <View style={[ui.row, { paddingHorizontal: 8 }]}>
          <Text style={[ui.muted, { flex: 1, color: stale ? colors.warn : colors.chatAccent }]}>
            {stale && !locked ? t("goalChanged") : goalTitle(intent.action)}
            {!stale && goal?.current ? " · " + goal.current.objective.slice(0, 60) : ""}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cancel")}
            disabled={locked}
            style={styles.remove}
            onPress={() => {
              draft.setGoal();
              onChange();
            }}
          >
            <Feather name="x" size={18} color={colors.text} />
          </Pressable>
        </View>
      )}
      {!disabled && !intent && commands && (
        <CommandSuggestions target={target} catalog={commands} draft={draft} onChange={onChange} />
      )}
      {preparing}
      {error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
      {(draft.upload || draft.pausedUpload) && <UploadProgress draft={draft} onChange={onChange} />}
      {locked && !draft.upload && (
        <Text accessibilityLiveRegion="polite" style={[ui.muted, styles.state]}>
          {t(
            draft.deliveryUncertain
              ? "checkingDelivery"
              : draft.attachments.length
                ? "sendingFiles"
                : "sendingMessage",
          )}
        </Text>
      )}
      <AttachmentPreviews draft={draft} locked={locked} onChange={onChange} />
    </ComposerBar>
  );
}

export function useComposerAttachments(
  draft: MobileMessageDraft,
  onChange: () => void,
  blocked: boolean,
  maxUploadBytes?: number,
) {
  const { t } = usePhoneLanguage();
  const active = useRef<AbortController | undefined>(undefined);
  const [picking, setPicking] = useState(false);
  const [progress, setProgress] = useState<string>();
  const [error, setError] = useState<string>();
  const cancel = () => {
    active.current?.abort();
    active.current = undefined;
    setProgress(undefined);
    setPicking(false);
  };
  useEffect(() => {
    setError(undefined);
    setPicking(false);
    setProgress(undefined);
    return () => {
      active.current?.abort();
      active.current = undefined;
    };
  }, [draft]);

  const limit = MOBILE_MAX_ATTACHMENTS - draft.attachments.length;
  const disabled = blocked || picking;
  const mediaDisabled = disabled || limit === 0;
  const pick = async (kind: "camera" | "photos" | "files") => {
    if (mediaDisabled || active.current) return;

    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let status = "";
    let shown = false;
    setPicking(true);
    setError(undefined);
    try {
      const files = await pickPhoneAttachments(kind, limit, t, maxUploadBytes, {
        signal,
        progress(index, count) {
          status = count > 1 ? index + "/" + count : "";
          if (shown) setProgress(status);
          else
            timer ??= setTimeout(() => {
              if (signal.aborted) return;
              shown = true;
              setProgress(status);
            }, 400);
        },
      });
      if (signal.aborted) {
        for (const file of files) file.dispose?.();
        return;
      }
      draft.addAttachments(files, t, maxUploadBytes);
      onChange();
    } catch (cause) {
      if (!signal.aborted) setError(cause instanceof Error ? cause.message : t("attachmentRetry"));
    } finally {
      clearTimeout(timer);
      if (active.current === controller) {
        active.current = undefined;
        setPicking(false);
        setProgress(undefined);
      }
    }
  };

  const actions: ComposerAction[] = [
    {
      title: t("takePhoto"),
      icon: "camera",
      disabled: mediaDisabled,
      run: () => void pick("camera"),
    },
    {
      title: t("photos"),
      label: t("choosePhoto"),
      icon: "image",
      disabled: mediaDisabled,
      run: () => void pick("photos"),
    },
    {
      title: t("files"),
      label: t("chooseFile"),
      icon: "paperclip",
      disabled: mediaDisabled,
      run: () => void pick("files"),
    },
  ];
  const preparing = progress !== undefined && (
    <View style={[ui.row, { paddingLeft: 8 }]}>
      <Text style={[ui.muted, { flex: 1 }]} accessibilityLiveRegion="polite">
        {t("preparingAttachments")} {progress}
      </Text>
      <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={cancel}>
        <Text style={ui.ghostText}>{t("cancel")}</Text>
      </Pressable>
    </View>
  );
  return { actions, disabled, picking, preparing, error };
}

export function AttachmentPreviews({
  draft,
  locked,
  onChange,
}: {
  draft: MobileMessageDraft;
  locked: boolean;
  onChange: () => void;
}) {
  const { t } = usePhoneLanguage();
  if (!draft.attachments.length) return null;
  return (
    <ScrollView
      style={{ flexGrow: 0 }}
      horizontal
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.previews}
    >
      {draft.attachments.map((attachment) => (
        <View key={attachment.clientId} style={attachment.previewUri ? styles.photo : styles.file}>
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
            style={attachment.previewUri ? styles.removePhoto : styles.remove}
            hitSlop={attachment.previewUri ? 5 : undefined}
            disabled={locked}
            onPress={() => {
              draft.removeAttachment(attachment.clientId);
              onChange();
            }}
          >
            <Feather name="x" size={15} color={attachment.previewUri ? "#fff" : colors.text} />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  );
}

function UploadProgress({ draft, onChange }: { draft: MobileMessageDraft; onChange: () => void }) {
  const { t } = usePhoneLanguage();
  const { sent, total } = (draft.upload ?? draft.pausedUpload)!;
  const percent = total ? Math.floor((sent / total) * 100) : 0;
  return (
    <View style={ui.row}>
      <Text accessibilityLiveRegion="polite" style={[ui.muted, styles.state, { flex: 1 }]}>
        {draft.upload?.waiting
          ? t("uploadWaiting", { percent })
          : t(draft.upload ? "uploadingFiles" : "uploadPaused", {
              percent,
              sent: megabytes(sent),
              total: Math.ceil(total / 1024 / 1024),
            })}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("cancelUpload")}
        style={styles.remove}
        onPress={() => {
          draft.cancelUpload();
          onChange();
        }}
      >
        <Feather name="x" size={18} color={colors.text} />
      </Pressable>
    </View>
  );
}
const styles = StyleSheet.create({
  state: { padding: 6 },
  previews: { gap: 6, padding: 4, alignItems: "center" },
  photo: { paddingTop: 4, paddingRight: 3 },
  removePhoto: {
    position: "absolute",
    right: 0,
    top: 0,
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(24, 26, 36, 0.82)",
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: colors.bg,
  },
  file: {
    ...ui.row,
    minHeight: 44,
    backgroundColor: colors.panelAlt,
    paddingLeft: 5,
    gap: 5,
    borderRadius: 8,
  },
  remove: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  name: { flexShrink: 1, minWidth: 0, maxWidth: 76 },
  error: { padding: 6, color: colors.err },
});
