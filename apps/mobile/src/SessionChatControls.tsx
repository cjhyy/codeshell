import type { PhoneMessageKey } from "./phone-messages";
import { usePhoneLanguage } from "./phone-language";
import Feather from "@expo/vector-icons/Feather";
import { groupModelOptions } from "@codeshell/web/lib/modelGroups";
import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { cliSessionControlBlock } from "@codeshell/web/lib/cliSessionControls";
import type { PhoneApp } from "./demo-app";
import type { MobileMessageDraft, PhoneModelChoice } from "./message-draft";
import { colors, ui } from "./theme";

type Mode = RemoteApp["permissionMode"];

export const permissions: { value: Mode; label: PhoneMessageKey }[] = [
  { value: "default", label: "confirmEach" },
  { value: "acceptEdits", label: "allowEdits" },
  { value: "bypassPermissions", label: "skipConfirmation" },
];
export const codexPermissions = ["readOnly", "workspaceWrite", "fullAccess"] as const;

function Option({
  label,
  selected,
  disabled,
  onPress,
}: {
  label: string;
  selected?: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      style={[styles.option, disabled && styles.disabled]}
      onPress={onPress}
    >
      <Text style={ui.text}>{label}</Text>
      {selected ? <Text style={styles.check}>✓</Text> : null}
    </Pressable>
  );
}

export function SessionChatControls({
  app,
  sessionId,
  composer,
  onChange,
  onNewNativeSession,
  onDetails,
}: {
  app: PhoneApp;
  sessionId: string;
  composer: MobileMessageDraft;
  onChange: () => void;
  onDetails?: () => void;
  onNewNativeSession?: (model?: PhoneModelChoice) => void;
}) {
  const { t, language } = usePhoneLanguage();
  const [panel, setPanel] = useState<"model" | "permission" | null>(null);
  const [confirmBypass, setConfirmBypass] = useState(false);
  const inRoom = app.activeRoomId === sessionId;
  const room = inRoom ? app.activeRoom : undefined;
  const mode = inRoom ? room?.permissionMode : app.permissionMode;
  const roomBlock = inRoom ? cliSessionControlBlock(app, language) : undefined;
  const roomModelSupported = !inRoom || Boolean(app.ccRoomModelSelection && app.setCcRoomModel);
  const session = app.sessions.find((item) => item.id === sessionId);
  const externalProvider =
    session?.provider === "codex" || session?.provider === "claude-code"
      ? session.provider
      : !session?.provider && /^(codex|claude-code)\//.test(session?.model ?? "")
        ? session!.model!.split("/")[0]
        : undefined;
  const pending =
    app.chat.run === "running" ||
    app.chat.run === "waiting" ||
    !!app.turnQueue?.entries.length ||
    composer.sending ||
    composer.deliveryUncertain;
  const blocked =
    app.status !== "online" || pending || app.loading.sessionHistory || !!app.outputHistoryFailed;
  const nativeConnections =
    !inRoom && app.nativeModelSelection && app.nativeModelCatalog?.sessionId === sessionId
      ? app.nativeModelCatalog.connections
      : undefined;
  const externalModels = (app.runtimeModels ?? []).filter(
    (model) => !inRoom || model.kind === room?.kind,
  );
  const codexMode = inRoom
    ? room?.kind === "codex"
    : composer.model?.kind === "external"
      ? composer.model.id.startsWith("codex/")
      : !composer.model && externalProvider === "codex";
  const modeOptions = codexMode
    ? permissions.map((entry, index) => ({ ...entry, label: codexPermissions[index]! }))
    : permissions;
  const modeLabel = t(
    modeOptions.find(({ value }) => value === mode)?.label ?? "loadingPermissions",
  );
  const modelLabel = inRoom
    ? (externalModels.find((item) => item.key === room?.modelKey)?.label ??
      room?.modelKey ??
      t("cliDefaultModel"))
    : (composer.model?.label ?? session?.model ?? t("sessionModel"));
  const close = () => {
    setPanel(null);
    setConfirmBypass(false);
  };
  const choose = (model?: PhoneModelChoice) => {
    if (blocked || !roomModelSupported) return;
    if (inRoom) {
      const next = model?.id ?? null;
      if (next !== (room?.modelKey ?? null)) app.setCcRoomModel?.(next);
      return;
    }
    // The Desktop switches the same Session between native and CLI models.
    composer.model = model;
    onChange();
  };
  const applyMode = (next: Mode) => {
    if (blocked || next === mode) return;
    if (inRoom) app.setCcRoomPermissionMode?.(next);
    else app.setPermissionMode?.(next);
  };
  const refresh = () => app.refreshRuntimeModels?.(inRoom ? undefined : sessionId);

  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("nextModel")}
        accessibilityValue={{ text: modelLabel }}
        style={[styles.chip, styles.modelChip]}
        onPress={() => {
          setPanel("model");
          refresh();
        }}
      >
        <Feather name="cpu" size={13} color={colors.muted} />
        <Text style={styles.chipText} numberOfLines={1}>
          {modelLabel.split("/").pop() || modelLabel}
        </Text>
        <Feather name="chevron-down" size={12} color={colors.muted} />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("permissionMode")}
        accessibilityValue={{ text: modeLabel }}
        style={styles.chip}
        onPress={() => setPanel("permission")}
      >
        <Feather
          name="shield"
          size={13}
          color={mode === "bypassPermissions" ? colors.warn : colors.muted}
        />
        <Text style={styles.chipText} numberOfLines={1}>
          {modeLabel}
        </Text>
      </Pressable>
      {onDetails && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("conversationDetails")}
          onPress={onDetails}
          style={styles.details}
        >
          <Feather name="more-horizontal" size={18} color={colors.muted} />
        </Pressable>
      )}
      <Modal transparent visible={panel !== null} animationType="slide" onRequestClose={close}>
        <View style={styles.backdrop}>
          <View style={styles.sheet} accessibilityViewIsModal>
            <View style={styles.header}>
              <Text style={ui.title}>{t(panel === "model" ? "nextModel" : "permissionMode")}</Text>
              <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
                <Text style={ui.ghostText}>{t("close")}</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.list}>
              {blocked && <Text style={ui.muted}>{roomBlock ?? t("settingsWhenIdle")}</Text>}
              {panel === "model" ? (
                <>
                  {!roomModelSupported && <Text style={ui.muted}>{t("roomModelUnsupported")}</Text>}
                  <Option
                    label={inRoom ? t("cliDefaultModel") : t("useSessionModel")}
                    selected={inRoom ? !room?.modelKey : !composer.model}
                    disabled={blocked || !roomModelSupported}
                    onPress={() => choose()}
                  />
                  {!!nativeConnections?.length && (
                    <Text style={styles.section}>{t("desktopConnections")}</Text>
                  )}
                  {nativeConnections?.map((model) => (
                    <Option
                      key={model.id}
                      label={`${model.label} · ${model.id}`}
                      selected={composer.model?.kind === "native" && composer.model.id === model.id}
                      disabled={blocked}
                      onPress={() => choose({ kind: "native", ...model })}
                    />
                  ))}
                  {groupModelOptions(externalModels, (item) =>
                    item.kind === "codex" ? "Codex" : "Claude Code",
                  ).map((group) => (
                    <View key={group.provider}>
                      <Text style={styles.section}>{group.provider}</Text>
                      {group.options.map((model) => (
                        <Option
                          key={model.key}
                          label={model.label}
                          selected={
                            inRoom
                              ? room?.modelKey === model.key
                              : composer.model?.kind === "external" &&
                                composer.model.id === model.key
                          }
                          disabled={blocked || !roomModelSupported}
                          onPress={() =>
                            choose({ kind: "external", id: model.key, label: model.label })
                          }
                        />
                      ))}
                    </View>
                  ))}
                  {externalProvider && !inRoom && !nativeConnections && onNewNativeSession && (
                    <Pressable
                      accessibilityRole="button"
                      style={ui.ghostButton}
                      disabled={blocked}
                      onPress={() => {
                        close();
                        onNewNativeSession();
                      }}
                    >
                      <Text style={ui.ghostText}>{t("newDefaultModelSession")}</Text>
                    </Pressable>
                  )}
                  {app.runtimeModelsLoading && <Text style={ui.muted}>{t("loadingModels")}</Text>}
                  {app.runtimeModelsError && (
                    <Text accessibilityRole="alert" style={ui.muted}>
                      {app.runtimeModelsError}
                    </Text>
                  )}
                  <Pressable
                    accessibilityRole="button"
                    style={styles.option}
                    disabled={app.status !== "online" || app.runtimeModelsLoading}
                    onPress={refresh}
                  >
                    <Text style={ui.ghostText}>{t("refreshModels")}</Text>
                  </Pressable>
                </>
              ) : (
                <>
                  {modeOptions.map(({ value, label }) => (
                    <Option
                      key={value}
                      label={t(label)}
                      selected={value === mode}
                      disabled={blocked || (inRoom && !app.setCcRoomPermissionMode)}
                      onPress={() => {
                        if (blocked || value === mode) return;
                        setConfirmBypass(value === "bypassPermissions");
                        if (value !== "bypassPermissions") applyMode(value);
                      }}
                    />
                  ))}
                  {confirmBypass && (
                    <View style={styles.confirm}>
                      <Text style={ui.text}>{t("bypassCaution")}</Text>
                      <View style={styles.header}>
                        <Pressable
                          accessibilityRole="button"
                          style={ui.ghostButton}
                          onPress={() => setConfirmBypass(false)}
                        >
                          <Text style={ui.ghostText}>{t("cancel")}</Text>
                        </Pressable>
                        <Pressable
                          accessibilityRole="button"
                          style={ui.button}
                          disabled={blocked}
                          onPress={() => {
                            if (blocked) return;
                            applyMode("bypassPermissions");
                            setConfirmBypass(false);
                          }}
                        >
                          <Text style={ui.buttonText}>{t("confirmSwitch")}</Text>
                        </Pressable>
                      </View>
                    </View>
                  )}
                </>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { ...ui.row, paddingHorizontal: 14, gap: 6, paddingTop: 4 },
  chip: {
    ...ui.row,
    flexShrink: 1,
    gap: 5,
    minHeight: 32,
    maxWidth: "52%",
    paddingHorizontal: 9,
    backgroundColor: colors.panel,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
  },
  modelChip: { maxWidth: "55%" },
  chipText: { color: colors.muted, fontSize: 12, fontWeight: "500", flexShrink: 1 },
  details: {
    marginLeft: "auto",
    width: 38,
    height: 34,
    alignItems: "center",
    justifyContent: "center",
  },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "#0008" },
  sheet: {
    padding: 16,
    paddingBottom: 32,
    maxHeight: "80%",
    backgroundColor: colors.panel,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
  },
  header: { ...ui.row, justifyContent: "space-between", gap: 8 },
  list: { marginTop: 8 },
  section: { ...ui.muted, marginTop: 12, marginBottom: 6 },
  option: {
    ...ui.row,
    justifyContent: "space-between",
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 6,
  },
  check: { color: colors.accent, fontWeight: "700" },
  disabled: { opacity: 0.5 },
  confirm: { padding: 10, gap: 10, backgroundColor: colors.panelAlt, borderRadius: 10 },
});
