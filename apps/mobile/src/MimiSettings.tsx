import { MimiAvatar } from "./MimiAvatar";
import { phoneText } from "./phone-messages";
import { usePhoneLanguage } from "./phone-language";
import { HostAccessLost } from "./display-state";
import { ReadStatus } from "./ReadStatus";
import { SettingsLoading } from "./SettingsLoading";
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
import { MIMI_APPEARANCE_FIELD } from "./paired-display";

const endpoint = "/api/v1/configuration/global/mimi";
const groupLabels: Record<MimiFieldGroup, import("./phone-messages").PhoneMessageKey> = {
  外观: "appearance",
  活动与记忆: "activityAndMemory",
  对话: "chat",
  角色设定: "persona",
  通知: "notifications",
  简报与心跳: "briefingsAndHeartbeat",
  规则: "rules",
  消息连接: "messagingConnections",
};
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
  if (!Array.isArray(data?.fields)) throw new Error(phoneText("invalidMimiSettings"));
  return data.fields;
}
/** This connection's last verified view, kept in its in-memory DisplayStore. */
const VIEW_KEY = "mimi-settings";
/** A view without the character row says nothing about it. */
function settleAppearance(rows: MobileMimiField[], settle: (appearance: unknown) => void) {
  const row = rows.find((field) => field.id === MIMI_APPEARANCE_FIELD);
  if (row) settle(row.value);
}

function keepDraft(editor?: MobileMimiField) {
  return editor && (editor.kind === "text" || editor.kind === "number" || editor.kind === "time")
    ? editor
    : undefined;
}

// The settings root can refresh the portrait without opening Mimi's chat
// endpoint, which can start her Session on the computer.
export function useSettingsPortrait(
  api: WorkbenchApi,
  visible: boolean,
  beginAppearanceRead: () => (appearance: unknown) => void,
) {
  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const settle = beginAppearanceRead();
    void api
      .read<MobileMimiView>(endpoint, undefined, controller.signal)
      .then((view) => {
        if (!controller.signal.aborted && Array.isArray(view?.fields))
          settleAppearance(view.fields, settle);
      })
      .catch(() => {
        // Keep the last confirmed character. The editor offers a retry.
      });
    return () => controller.abort();
  }, [api, visible, beginAppearanceRead]);
}

export function MimiSettings({
  api,
  app,
  identityReady,
  beginAppearanceRead,
  beginAppearanceWrite,
  onClose,
}: {
  api: WorkbenchApi;
  app: RemoteApp;
  /**
   * False for the one render in which a connection is authorized but its identity is not
   * yet bound to the paired display: a read begun then could not update the avatar.
   */
  identityReady: boolean;
  beginAppearanceRead: () => (appearance: unknown) => void;
  beginAppearanceWrite: () => (appearance: unknown) => void;
  onClose: () => void;
}) {
  const { t } = usePhoneLanguage();
  // Reopening shows this authorized connection's last view at once; it stays read-only
  // (`verified` false) until the computer answers again.
  const [rows, setRows] = useState(() => api.display.get<MobileMimiField[]>(VIEW_KEY));
  const [group, setGroup] = useState<MimiFieldGroup>();
  const [editor, setEditor] = useState<MobileMimiField>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [pulling, setPulling] = useState(false);
  const [verified, verify] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  const writing = useRef(false);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  // Bumped when a save outlived the connection it was sent on. Its answer is not taken
  // as fact; this pairing is read again once (now, or when it is next online).
  const [interrupted, setInterrupted] = useState(0);
  const online = app.status === "online";
  const config = useHostConfiguration(
    api,
    undefined,
    online && editor?.id === "chatModelKey",
    true,
  );
  const refresh = useCallback(
    async (manual = false) => {
      if (writing.current) return;
      const id = ++request.current;
      setError("");
      setPulling(manual);
      verify(false);
      const settle = beginAppearanceRead();
      try {
        const next = readView(await api.read<MobileMimiView>(endpoint));
        settleAppearance(next, settle);
        if (id === request.current) {
          api.display.remember(VIEW_KEY, next);
          setRows(next);
          setEditor((open) => open && next.find((row) => row.id === open.id));
          verify(true);
        }
      } catch (e) {
        if (id === request.current) {
          if (e instanceof HostAccessLost) {
            api.display.forget(VIEW_KEY);
            setRows(undefined);
            setEditor(undefined);
          }
          setError(e instanceof Error ? e.message : t("couldNotLoadMimiSettings"));
        }
      } finally {
        if (id === request.current) setPulling(false);
      }
    },
    [api, beginAppearanceRead],
  );
  useEffect(() => {
    if (online) {
      if (identityReady) void refresh();
    } else {
      verify(false);
      setRows(undefined);
      setEditor(keepDraft);
      setPulling(false);
    }
    return () => {
      request.current++;
    };
  }, [online, identityReady, refresh, interrupted]);
  function leave(close: boolean) {
    if (writing.current) return;
    if (editor) {
      if (keepDraft(editor) && draft !== String(editor.value)) {
        Alert.alert(t("discardUnsavedChanges"), editor.label, [
          { text: t("keepEditing"), style: "cancel" },
          {
            text: t("discardChanges"),
            style: "destructive",
            onPress: () => {
              if (close) onClose();
              else setEditor(undefined);
              setError("");
            },
          },
        ]);
        return;
      }
      if (close) onClose();
      else setEditor(undefined);
    } else if (group && !close) setGroup(undefined);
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
    if (writing.current || !online || !verified) return;
    const id = ++request.current;
    writing.current = true;
    setSaving(true);
    setPulling(false);
    setError("");
    // Taken before the write: the confirmed answer outranks reads begun earlier, and is
    // dropped if this identity stopped being shown or was forgotten meanwhile.
    const confirm = beginAppearanceWrite();
    try {
      const next = readView(
        await api.put<MobileMimiView>(endpoint, {
          id: row.id,
          value,
          expected: row.value,
          version: row.version,
        }),
      );
      settleAppearance(next, confirm);
      if (id === request.current) {
        api.display.remember(VIEW_KEY, next);
        setRows(next);
        setEditor(undefined);
      }
    } catch (e) {
      if (id === request.current) {
        if (e instanceof HostAccessLost) {
          api.display.forget(VIEW_KEY);
          verify(false);
          setRows(undefined);
          setEditor(undefined);
        }
        setError(e instanceof Error ? e.message : t("couldNotSave"));
      }
    } finally {
      writing.current = false;
      setSaving(false);
      if (id !== request.current && live.current) setInterrupted((n) => n + 1);
    }
  }
  function choose(row: MobileMimiField, value: MimiFieldValue) {
    if (row.kind === "rule" && (value === "cancel" || value === "resume")) {
      Alert.alert(
        value === "cancel" ? t("cancelThisRule") : t("restoreThisRule"),
        value === "resume" ? t("overdueRemindersHint") : row.label,
        [
          { text: t("back"), style: "cancel" },
          { text: t("confirm"), onPress: () => void save(row, value) },
        ],
      );
    } else void save(row, value);
  }
  const character = rows?.find((row) => row.id === MIMI_APPEARANCE_FIELD && row.kind === "choice");
  const models =
    editor?.id === "chatModelKey" ? modelOptions(config.value, app.runtimeModels, "", t) : [];
  const off =
    !online ||
    saving ||
    !verified ||
    (editor?.id === "chatModelKey" && !!config.value && !config.verified);
  return (
    <WorkbenchSheet
      title={editor?.label ?? (group ? t(groupLabels[group]) : t("mimiSettings"))}
      subtitle={t("computerGlobalSettings")}
      side="full"
      onClose={() => leave(true)}
      onBack={editor || group ? () => leave(false) : undefined}
      backLabel={t("parentPage")}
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
                refreshing={pulling}
                onRefresh={() => void refresh(true)}
                tintColor={colors.muted}
              />
            ) : undefined
          }
        >
          {!online && <Text style={ui.muted}>{t("offlineSettings")}</Text>}
          {error && (
            <ReadStatus
              text={error}
              label={t("reloadMimiSettings")}
              retry={() => {
                setEditor(keepDraft);
                void refresh();
              }}
            />
          )}
          {saving && (
            <ActivityIndicator accessibilityLabel={t("syncingToDesktop")} color={colors.muted} />
          )}
          {!rows && online && !error && <SettingsLoading label={t("loadingMimiSettings")} />}
          {character && !editor && !group && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("changeAvatar")}
              onPress={() => open(character)}
              disabled={off}
              style={s.profile}
            >
              <MimiAvatar appearance={String(character.value)} size={48} />
              <View style={[s.fill, { gap: 5 }]}>
                <Text style={ui.title}>{t("changeAvatar")}</Text>
                <Text style={ui.muted}>{t("avatarSync")}</Text>
              </View>
              <Feather name="chevron-right" size={18} color={colors.accent} />
            </Pressable>
          )}
          {rows && (
            <View style={s.card}>
              {!group && !editor ? (
                groups
                  .filter(([name]) => rows.some((row) => row.group === name))
                  .map(([name, icon]) => (
                    <Pressable
                      key={name}
                      accessibilityRole="button"
                      style={s.row}
                      onPress={() => setGroup(name)}
                    >
                      <Feather name={icon} color={colors.muted} size={18} />
                      <Text style={[ui.text, s.fill]}>{t(groupLabels[name])}</Text>
                      <Feather name="chevron-right" size={17} color={colors.muted} />
                    </Pressable>
                  ))
              ) : editor ? (
                editor.id === MIMI_APPEARANCE_FIELD ? (
                  <View style={s.portraits}>
                    {(editor.options ?? []).map((option) => {
                      const selected = option.value === editor.value;
                      return (
                        <Pressable
                          key={option.value}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected, disabled: off }}
                          accessibilityLabel={option.label}
                          onPress={() => {
                            if (!selected) choose(editor, option.value);
                          }}
                          disabled={off}
                          style={[s.portrait, selected && s.selected]}
                        >
                          <MimiAvatar appearance={option.value} size={56} />
                          <Text
                            style={[
                              ui.text,
                              selected && { color: colors.accent, fontWeight: "600" },
                            ]}
                          >
                            {option.label}
                          </Text>
                          {selected && (
                            <View style={s.check}>
                              <Feather name="check" size={14} color={colors.accentText} />
                            </View>
                          )}
                        </Pressable>
                      );
                    })}
                    <Text style={[ui.muted, { width: "100%", textAlign: "center" }]}>
                      {t("avatarSync")}
                    </Text>
                  </View>
                ) : editor.id === "chatModelKey" ? (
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
                        detail={t("currentModel")}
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
                        ? t("timeFormatHint")
                        : editor.kind === "number"
                          ? t("allowedRange", { min: editor.min ?? "−∞", max: editor.max ?? "∞" })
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
                      <Text style={ui.buttonText}>{t("saveToDesktop")}</Text>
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
                            {label || t("notSet")}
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
                        {row.id === MIMI_APPEARANCE_FIELD && (
                          <MimiAvatar appearance={String(row.value)} size={42} />
                        )}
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
  profile: {
    ...ui.row,
    gap: 12,
    backgroundColor: colors.userBubble,
    padding: 12,
    borderRadius: 14,
  },
  portraits: {
    ...ui.row,
    flexWrap: "wrap",
    justifyContent: "center",
    paddingVertical: 16,
    paddingHorizontal: 10,
    gap: 8,
  },
  portrait: {
    flexGrow: 1,
    minWidth: 76,
    paddingVertical: 12,
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 16,
  },
  selected: { backgroundColor: colors.userBubble, borderColor: colors.accent },
  check: {
    position: "absolute",
    top: 6,
    right: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: colors.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  page: { padding: 12, gap: 10, paddingBottom: 28 },
  card: { backgroundColor: colors.panel, borderRadius: 14, overflow: "hidden" },
  row: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    minHeight: 46,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  fill: { flex: 1, gap: 4 },
  form: { padding: 16, gap: 12 },
});
