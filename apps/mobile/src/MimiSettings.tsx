import Feather from "@expo/vector-icons/Feather";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import type { RemoteApp } from "@codeshell/web/hooks/useRemoteApp";
import type {
  MobileMimiField,
  MobileMimiView,
  MimiFieldGroup,
  MimiFieldValue,
} from "../../../packages/desktop/src/shared/mobile-mimi-settings";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { Choice, ModelChoices } from "./ModelChoices";
import { modelOptions } from "./model-options";
import { useHostConfiguration } from "./host-configuration";
import type { WorkbenchApi } from "./workbench-api";
import { colors, ui } from "./theme";

const endpoint = "/api/v1/configuration/global/mimi";
const groups: Array<[MimiFieldGroup, keyof typeof Feather.glyphMap]> = [
  ["外观", "smile"],
  ["活动与记忆", "clock"],
  ["对话", "message-circle"],
  ["角色设定", "user"],
  ["通知", "bell"],
  ["简报与心跳", "sunrise"],
  ["规则", "list"],
  ["消息连接", "link"],
];
function readView(data: MobileMimiView) {
  if (!Array.isArray(data?.fields)) throw new Error("电脑返回的 Mimi 设置无效。");
  return data.fields;
}

export function MimiSettings({
  api,
  app,
  onClose,
}: {
  api: WorkbenchApi;
  app: RemoteApp;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<MobileMimiField[]>();
  const [group, setGroup] = useState<MimiFieldGroup>();
  const [editor, setEditor] = useState<MobileMimiField>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  const writing = useRef(false);
  const online = app.status === "online";
  const config = useHostConfiguration(
    api,
    undefined,
    online && editor?.id === "chatModelKey",
    true,
  );
  const refresh = useCallback(async () => {
    if (writing.current) return;
    const id = ++request.current;
    setError("");
    setLoading(true);
    try {
      const next = readView(await api.read<MobileMimiView>(endpoint));
      if (id === request.current) setRows(next);
    } catch (e) {
      if (id === request.current) setError(e instanceof Error ? e.message : "无法读取 Mimi 设置。");
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [api]);
  useEffect(() => {
    if (online) void refresh();
    return () => {
      request.current++;
    };
  }, [online, refresh]);
  function back() {
    if (writing.current) return;
    if (editor) {
      if (
        (editor.kind === "text" || editor.kind === "number" || editor.kind === "time") &&
        draft !== String(editor.value)
      ) {
        Alert.alert("放弃未保存的修改？", editor.label, [
          { text: "继续编辑", style: "cancel" },
          {
            text: "放弃修改",
            style: "destructive",
            onPress: () => {
              setEditor(undefined);
              setError("");
            },
          },
        ]);
        return;
      }
      setEditor(undefined);
    } else if (group) setGroup(undefined);
    else onClose();
    setError("");
  }
  function open(row: MobileMimiField) {
    setError("");
    setDraft(String(row.value));
    setEditor(row);
    if (row.id === "chatModelKey" && !app.runtimeModels?.length) app.refreshRuntimeModels?.();
  }
  async function save(row: MobileMimiField, value: MimiFieldValue) {
    if (writing.current || !online) return;
    const id = ++request.current;
    writing.current = true;
    setSaving(true);
    setLoading(false);
    setError("");
    try {
      const next = readView(
        await api.put<MobileMimiView>(endpoint, {
          id: row.id,
          value,
          expected: row.value,
          version: row.version,
        }),
      );
      if (id === request.current) {
        setRows(next);
        setEditor(undefined);
      }
    } catch (e) {
      if (id === request.current) setError(e instanceof Error ? e.message : "保存失败。");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }
  function choose(row: MobileMimiField, value: MimiFieldValue) {
    if (row.kind === "rule" && (value === "cancel" || value === "resume")) {
      Alert.alert(
        value === "cancel" ? "取消这条规则？" : "恢复这条规则？",
        value === "resume" ? "已经到期的提醒可能会立即触发。" : row.label,
        [
          { text: "返回", style: "cancel" },
          { text: "确认", onPress: () => void save(row, value) },
        ],
      );
    } else void save(row, value);
  }
  const models = editor?.id === "chatModelKey" ? modelOptions(config.value, app.runtimeModels) : [];
  const off = !online || saving;
  return (
    <WorkbenchSheet
      title={editor?.label ?? group ?? "Mimi 设置"}
      subtitle="电脑 · 全局配置"
      side="full"
      onClose={back}
      onBack={editor || group ? back : undefined}
      backLabel="返回上一级"
    >
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          key={editor?.id ?? group ?? "index"}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={s.page}
          refreshControl={
            !editor ? (
              <RefreshControl
                refreshing={loading && !!rows}
                onRefresh={refresh}
                tintColor={colors.muted}
              />
            ) : undefined
          }
        >
          {!online && <Text style={ui.muted}>已断开，重新连接电脑后可修改设置。</Text>}
          {error ? (
            <View style={s.message}>
              <Text accessibilityRole="alert" style={{ color: colors.err }}>
                {error}
              </Text>
              <Pressable
                onPress={() => {
                  if (editor) setEditor(undefined);
                  void refresh();
                }}
              >
                <Text style={s.link}>重新载入</Text>
              </Pressable>
            </View>
          ) : null}
          {saving && <ActivityIndicator accessibilityLabel="正在同步到桌面" color={colors.muted} />}
          {!rows && online && loading && (
            <ActivityIndicator accessibilityLabel="正在读取 Mimi 设置" color={colors.muted} />
          )}
          {rows && (
            <View style={s.card}>
              {!group ? (
                groups.map(([name, icon]) => (
                  <Pressable
                    key={name}
                    accessibilityRole="button"
                    style={s.row}
                    onPress={() => setGroup(name)}
                  >
                    <Feather name={icon} color={colors.muted} size={18} />
                    <Text style={[ui.text, s.fill]}>{name}</Text>
                    <Feather name="chevron-right" size={17} color={colors.muted} />
                  </Pressable>
                ))
              ) : editor ? (
                editor.id === "chatModelKey" ? (
                  <>
                    {(editor.options ?? []).map((o) => (
                      <Choice
                        key={o.value}
                        title={o.label}
                        selected={editor.value === o.value}
                        disabled={off}
                        onPress={() => choose(editor, o.value)}
                      />
                    ))}
                    {editor.value &&
                    !models.some((o) => o.value === editor.value) &&
                    !editor.options?.some((o) => o.value === editor.value) ? (
                      <Choice
                        title={String(editor.value)}
                        detail="当前模型"
                        selected
                        disabled={off}
                        onPress={() => choose(editor, editor.value)}
                      />
                    ) : null}
                    <ModelChoices
                      options={models}
                      value={String(editor.value)}
                      disabled={off}
                      onSelect={(o) => choose(editor, o.value)}
                    />
                  </>
                ) : editor.kind === "choice" || editor.kind === "rule" ? (
                  (editor.options ?? []).map((o) => (
                    <Pressable
                      key={o.value}
                      accessibilityRole="button"
                      disabled={off}
                      style={s.row}
                      onPress={() => choose(editor, o.value)}
                    >
                      <Text style={[ui.text, s.fill]}>{o.label}</Text>
                      {o.value === editor.value && (
                        <Feather name="check" color={colors.link} size={18} />
                      )}
                    </Pressable>
                  ))
                ) : (
                  <View style={s.form}>
                    <Text style={ui.muted}>
                      {editor.kind === "time"
                        ? "24 小时制，例如 09:30"
                        : editor.kind === "number"
                          ? `允许范围 ${editor.min}–${editor.max}`
                          : editor.label}
                    </Text>
                    <TextInput
                      accessibilityLabel={editor.label}
                      value={draft}
                      onChangeText={setDraft}
                      style={ui.input}
                      editable={!off}
                      multiline={editor.kind === "text" && (editor.limit ?? 0) > 120}
                      autoCapitalize="none"
                      keyboardType={editor.kind === "number" ? "number-pad" : "default"}
                      maxLength={editor.limit ?? 16}
                    />
                    <Pressable
                      accessibilityRole="button"
                      style={ui.button}
                      disabled={off || (!draft.trim() && editor.kind !== "text")}
                      onPress={() =>
                        void save(editor, editor.kind === "number" ? Number(draft) : draft.trim())
                      }
                    >
                      <Text style={ui.buttonText}>保存到桌面</Text>
                    </Pressable>
                  </View>
                )
              ) : (
                rows
                  .filter((r) => r.group === group)
                  .map((row) => {
                    const label =
                      row.options?.find((o) => o.value === row.value)?.label ?? String(row.value);
                    const body = (
                      <View style={s.fill}>
                        <Text style={ui.text}>{row.label}</Text>
                        {row.kind !== "toggle" && (
                          <Text numberOfLines={2} style={ui.muted}>
                            {label || "未设置"}
                          </Text>
                        )}
                      </View>
                    );
                    if (row.kind === "toggle")
                      return (
                        <View key={row.id} style={s.row}>
                          {body}
                          <Switch
                            accessibilityLabel={row.label}
                            value={row.value === true}
                            disabled={off}
                            onValueChange={(v) => void save(row, v)}
                          />
                        </View>
                      );
                    if (row.kind === "status")
                      return (
                        <View key={row.id} style={s.row}>
                          {body}
                        </View>
                      );
                    return (
                      <Pressable
                        key={row.id}
                        accessibilityRole="button"
                        style={s.row}
                        disabled={off}
                        onPress={() => open(row)}
                      >
                        {body}
                        <Feather name="chevron-right" color={colors.muted} size={16} />
                      </Pressable>
                    );
                  })
              )}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </WorkbenchSheet>
  );
}
const s = StyleSheet.create({
  page: { padding: 16, gap: 14, paddingBottom: 44 },
  card: { backgroundColor: colors.panel, borderRadius: 14, overflow: "hidden" },
  row: {
    paddingHorizontal: 14,
    paddingVertical: 13,
    minHeight: 50,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fill: { flex: 1, gap: 4 },
  form: { padding: 16, gap: 12 },
  message: { gap: 8 },
  link: { color: colors.link },
});
