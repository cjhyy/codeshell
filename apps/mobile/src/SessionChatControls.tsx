import type { PhoneMessageKey } from "./phone-messages";
import { usePhoneLanguage } from "./phone-language";
import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import { cliSessionControlBlock } from "@codeshell/web/lib/cliSessionControls";
import type { PhoneApp } from "./demo-app";
import type { MobileMessageDraft, PhoneModelChoice } from "./message-draft";
import { colors, ui } from "./theme";

type Mode = RemoteApp["permissionMode"];

const permissions: { value: Mode; label: PhoneMessageKey }[] = [
  { value: "default", label: "confirmEach" },
  { value: "acceptEdits", label: "allowEdits" },
  { value: "bypassPermissions", label: "skipConfirmation" },
];
const codexPermissions = ["readOnly", "workspaceWrite", "fullAccess"] as const;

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
}: {
  app: PhoneApp;
  sessionId: string;
  composer: MobileMessageDraft;
  onChange: () => void;
  onNewNativeSession?: (model?: PhoneModelChoice) => void;
}) {
  const { t, language } = usePhoneLanguage();
  const [visible, setVisible] = useState(false);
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
    setVisible(false);
    setConfirmBypass(false);
  };
  const choose = (model?: PhoneModelChoice) => {
    if (blocked || !roomModelSupported) return;
    if (inRoom) {
      const next = model?.id ?? null;
      if (next !== (room?.modelKey ?? null)) app.setCcRoomModel?.(next);
      return;
    }
    if (
      onNewNativeSession &&
      ((model?.kind === "native" && externalProvider) ||
        (composer.model?.kind === "external" &&
          app.chat.items.length &&
          model?.kind !== "external" &&
          !externalProvider))
    ) {
      close();
      onNewNativeSession(model);
      return;
    }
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
        accessibilityLabel={t("modelAndPermission")}
        style={ui.ghostButton}
        onPress={() => {
          setVisible(true);
          refresh();
        }}
      >
        <Text style={ui.ghostText} numberOfLines={1}>
          {modelLabel} · {modeLabel}
        </Text>
      </Pressable>
      <Modal transparent visible={visible} animationType="slide" onRequestClose={close}>
        <View style={styles.backdrop}>
          <View style={styles.sheet} accessibilityViewIsModal>
            <View style={styles.header}>
              <Text style={ui.title}>{t("modelAndPermission")}</Text>
              <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
                <Text style={ui.ghostText}>{t("close")}</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.list}>
              <Text style={styles.section}>{t("nextModel")}</Text>
              {blocked && <Text style={ui.muted}>{roomBlock ?? t("settingsWhenIdle")}</Text>}
              {!roomModelSupported && <Text style={ui.muted}>{t("roomModelUnsupported")}</Text>}
              <Option
                label={inRoom ? t("cliDefaultModel") : t("useSessionModel")}
                selected={inRoom ? !room?.modelKey : !composer.model}
                disabled={blocked || !roomModelSupported}
                onPress={() => choose()}
              />
              {nativeConnections?.map((model) => (
                <Option
                  key={model.id}
                  label={`${model.label} · ${model.id}`}
                  selected={composer.model?.kind === "native" && composer.model.id === model.id}
                  disabled={blocked}
                  onPress={() => choose({ kind: "native", ...model })}
                />
              ))}
              {externalModels.map((model) => (
                <Option
                  key={model.key}
                  label={model.label}
                  selected={
                    inRoom
                      ? room?.modelKey === model.key
                      : composer.model?.kind === "external" && composer.model.id === model.key
                  }
                  disabled={blocked || !roomModelSupported}
                  onPress={() => choose({ kind: "external", id: model.key, label: model.label })}
                />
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
              <Text style={styles.section}>{t("permissionMode")}</Text>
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
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { paddingHorizontal: 12, paddingTop: 6, alignItems: "flex-start" },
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
