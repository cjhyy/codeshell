import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type { PhoneApp } from "./demo-app";
import type { MobileMessageDraft, PhoneModelChoice } from "./message-draft";
import { colors, ui } from "./theme";

type Mode = RemoteApp["permissionMode"];

const permissions: { value: Mode; label: string }[] = [
  { value: "default", label: "逐次确认" },
  { value: "acceptEdits", label: "允许编辑" },
  { value: "bypassPermissions", label: "跳过确认" },
];
const codexPermissions = ["只读", "工作区读写", "完全访问"];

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

export function ChatSettings({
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
  onNewNativeSession: () => void;
}) {
  const [visible, setVisible] = useState(false);
  const [confirmBypass, setConfirmBypass] = useState(false);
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
    app.nativeModelSelection && app.nativeModelCatalog?.sessionId === sessionId
      ? app.nativeModelCatalog.connections
      : undefined;
  const codexMode =
    composer.model?.kind === "external"
      ? composer.model.id.startsWith("codex/")
      : !composer.model && externalProvider === "codex";
  const modeOptions = codexMode
    ? permissions.map((entry, index) => ({ ...entry, label: codexPermissions[index]! }))
    : permissions;
  const modeLabel =
    modeOptions.find(({ value }) => value === app.permissionMode)?.label ?? modeOptions[0]!.label;
  const close = () => {
    setVisible(false);
    setConfirmBypass(false);
  };
  const choose = (model?: PhoneModelChoice) => {
    if (blocked) return;
    composer.model = model;
    onChange();
  };
  const refresh = () => app.refreshRuntimeModels?.(sessionId);

  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="模型和权限"
        style={ui.ghostButton}
        onPress={() => {
          setVisible(true);
          refresh();
        }}
      >
        <Text style={ui.ghostText} numberOfLines={1}>
          {composer.model?.label ?? session?.model ?? "会话模型"} · {modeLabel}
        </Text>
      </Pressable>
      <Modal transparent visible={visible} animationType="slide" onRequestClose={close}>
        <View style={styles.backdrop}>
          <View style={styles.sheet} accessibilityViewIsModal>
            <View style={styles.header}>
              <Text style={ui.title}>模型和权限</Text>
              <Pressable accessibilityRole="button" style={ui.ghostButton} onPress={close}>
                <Text style={ui.ghostText}>关闭</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.list}>
              <Text style={styles.section}>下条消息的模型</Text>
              {blocked && (
                <Text style={ui.muted}>连接就绪且当前任务和待确认消息处理完毕后可调整。</Text>
              )}
              <Option
                label="沿用会话模型"
                selected={!composer.model}
                disabled={blocked}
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
              {app.runtimeModels?.map((model) => (
                <Option
                  key={model.key}
                  label={model.label}
                  selected={composer.model?.kind === "external" && composer.model.id === model.key}
                  disabled={blocked}
                  onPress={() => choose({ kind: "external", id: model.key, label: model.label })}
                />
              ))}
              {externalProvider && !nativeConnections && (
                <Pressable
                  accessibilityRole="button"
                  style={ui.ghostButton}
                  disabled={blocked}
                  onPress={() => {
                    close();
                    onNewNativeSession();
                  }}
                >
                  <Text style={ui.ghostText}>新建默认模型会话</Text>
                </Pressable>
              )}
              {app.runtimeModelsLoading && <Text style={ui.muted}>正在读取模型…</Text>}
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
                <Text style={ui.ghostText}>刷新模型</Text>
              </Pressable>
              <Text style={styles.section}>权限模式</Text>
              {modeOptions.map(({ value, label }) => (
                <Option
                  key={value}
                  label={label}
                  selected={value === app.permissionMode}
                  disabled={blocked}
                  onPress={() => {
                    if (blocked || value === app.permissionMode) return;
                    setConfirmBypass(value === "bypassPermissions");
                    if (value !== "bypassPermissions") app.setPermissionMode?.(value);
                  }}
                />
              ))}
              {confirmBypass && (
                <View style={styles.confirm}>
                  <Text style={ui.text}>自动批准工具操作。Codex 完全访问还会关闭沙箱。</Text>
                  <View style={styles.header}>
                    <Pressable
                      accessibilityRole="button"
                      style={ui.ghostButton}
                      onPress={() => setConfirmBypass(false)}
                    >
                      <Text style={ui.ghostText}>取消</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      style={ui.button}
                      disabled={blocked}
                      onPress={() => {
                        if (blocked) return;
                        app.setPermissionMode?.("bypassPermissions");
                        setConfirmBypass(false);
                      }}
                    >
                      <Text style={ui.buttonText}>确认切换</Text>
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
