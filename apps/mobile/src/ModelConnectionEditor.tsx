import { usePhoneLanguage } from "./phone-language";
import { Choice, ModelChoices } from "./ModelChoices";
import { modelPublisher } from "./model-options";
import { useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { WorkbenchSheet } from "./WorkbenchSheet";
import { colors, ui } from "./theme";
import type {
  ConnectionEdit,
  HostConfiguration,
  HostConnection,
  HostModelPreset,
  ParameterValue,
} from "./host-configuration";

type Parameter = NonNullable<HostModelPreset["parameters"]>[number];

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      style={[styles.chip, active && styles.active]}
      onPress={onPress}
    >
      <Text style={active ? ui.buttonText : ui.text}>{label}</Text>
    </Pressable>
  );
}

export function ModelConnectionEditor({
  initial: openedConnection,
  config,
  online,
  saving,
  error,
  onSave,
  onReload,
  onClose,
}: {
  initial: HostConnection | null;
  config: HostConfiguration;
  online: boolean;
  saving: boolean;
  error: string;
  onSave: (change: ConnectionEdit) => Promise<boolean>;
  onReload: () => Promise<HostConfiguration | undefined>;
  onClose: () => void;
}) {
  const { t } = usePhoneLanguage();
  const [initial, setInitial] = useState(openedConnection);
  const [reloading, setReloading] = useState(false);
  const locked = !online || saving || reloading;
  const [id, setId] = useState(initial?.id ?? "");
  const [catalogId, setCatalog] = useState(initial?.catalogId ?? config.catalog[0]?.id ?? "");
  const [model, setModel] = useState(initial?.model ?? "");
  const [baseUrl, setUrl] = useState(initial?.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [picker, setPicker] = useState<"provider" | "model">();
  const [changed, setChanged] = useState<Record<string, ParameterValue | null>>({});
  const [validation, setValidation] = useState("");
  const provider = config.catalog.find((p) => p.id === catalogId);
  const presets = provider?.modelPresets ?? [];
  const presetOptions =
    picker === "model"
      ? presets.map((p) => ({
          label: p.label,
          value: p.value,
          detail: p.value,
          provider: modelPublisher(provider?.adapterKind ?? catalogId, p.value) ?? t("otherModels"),
        }))
      : [];
  const groupedPresets = new Set(presetOptions.map((o) => o.provider)).size > 1;
  function choosePreset(value: string) {
    setNewModel(value);
    setPicker(undefined);
  }
  const parameters = presets.find((p) => p.value === model)?.parameters ?? [];
  const dirty =
    id !== (initial?.id ?? "") ||
    model !== (initial?.model ?? "") ||
    !!key ||
    baseUrl !== (initial?.baseUrl ?? "") ||
    Object.keys(changed).length > 0 ||
    catalogId !== (initial?.catalogId ?? config.catalog[0]?.id ?? "");
  function close() {
    if (saving) return;
    if (picker) {
      setPicker(undefined);
      return;
    }
    if (!dirty) return onClose();
    Alert.alert(t("discardUnsavedChanges"), t("modelConnectionName"), [
      { text: t("keepEditing"), style: "cancel" },
      { text: t("discardChanges"), style: "destructive", onPress: onClose },
    ]);
  }
  function setParam(name: string, value: ParameterValue | null) {
    setChanged((prev) => ({ ...prev, [name]: value }));
    setValidation("");
  }
  function setNewModel(next: string) {
    setModel(next);
    setChanged({});
    setValidation("");
  }
  async function reload() {
    if (!initial || locked) return;
    setReloading(true);
    try {
      const latest = await onReload();
      if (!latest) return;
      const next = latest.connections.find(
        (c) => c.id === initial.id && c.catalogId === initial.catalogId,
      );
      if (!next?.revision) {
        setValidation(t("modelConnectionRemoved"));
        return;
      }
      if (baseUrl === initial.baseUrl) setUrl(next.baseUrl);
      if (model === initial.model && !Object.keys(changed).length) setModel(next.model);
      setInitial(next);
      setValidation("");
    } finally {
      setReloading(false);
    }
  }
  async function save() {
    if (locked || !id.trim() || !model.trim() || !provider) return;
    const patch: NonNullable<ConnectionEdit["paramValues"]> = {};
    for (const param of parameters) {
      if (!(param.name in changed)) continue;
      const v = changed[param.name];
      if (param.control === "number" && v !== null && v !== "") {
        const n = Number(v);
        if (!Number.isFinite(n) || n < (param.min ?? 0) || n > (param.max ?? Infinity)) {
          setValidation(
            t("invalidRange", { label: param.label, min: param.min ?? 0, max: param.max ?? "∞" }),
          );
          return;
        }
        patch[param.name] = n;
      } else patch[param.name] = v === "" ? null : v;
    }
    setValidation("");
    const ok = await onSave({
      id: id.trim(),
      catalogId,
      model: model.trim(),
      expectedRevision: initial?.revision ?? null,
      ...(baseUrl.trim() !== (initial?.baseUrl ?? "") ? { baseUrl: baseUrl.trim() } : {}),
      ...(key.trim() ? { apiKey: key.trim() } : {}),
      ...(Object.keys(patch).length ? { paramValues: patch } : {}),
    });
    if (ok) {
      setKey("");
      onClose();
    }
  }
  function paramRow(param: Parameter) {
    const wasSet = initial?.paramValues?.[param.name];
    const value = Object.hasOwn(changed, param.name) ? changed[param.name] : wasSet;
    const activeDefault = value == null || value === "";
    const options =
      param.control === "toggle"
        ? [
            { label: t("on"), value: true },
            { label: t("off"), value: false },
          ]
        : (param.options ?? []).map((o) => ({ label: o, value: o }));
    return (
      <View key={param.name} style={styles.field}>
        <Text style={ui.text}>{param.label}</Text>
        {!Object.hasOwn(changed, param.name) &&
          initial?.unavailableParameters?.includes(param.name) && (
            <Text style={ui.muted}>{t("presetValueOutOfRange")}</Text>
          )}
        <View style={styles.options}>
          <Chip
            label={
              t("useDefault") + (param.default === undefined ? "" : " · " + String(param.default))
            }
            active={activeDefault}
            onPress={() => setParam(param.name, null)}
          />
          {options.map((o) => (
            <Chip
              key={String(o.value)}
              label={o.label}
              active={value === o.value}
              onPress={() => setParam(param.name, o.value)}
            />
          ))}
        </View>
        {param.control === "number" && (
          <TextInput
            accessibilityLabel={param.label}
            keyboardType="numbers-and-punctuation"
            style={ui.input}
            value={activeDefault ? "" : String(value)}
            placeholder={param.min + " – " + param.max}
            placeholderTextColor={colors.muted}
            onChangeText={(v) => setParam(param.name, v)}
          />
        )}
      </View>
    );
  }
  const scope =
    config.workspace.settingsScope === "user" ? t("globalSettings") : config.workspace.path;
  return (
    <WorkbenchSheet
      title={
        picker === "provider"
          ? t("chooseProvider")
          : picker === "model"
            ? t("chooseModel")
            : initial
              ? t("editModelConnection")
              : t("addModelConnection")
      }
      subtitle={scope}
      side="full"
      onClose={close}
      onBack={picker ? close : undefined}
      backLabel={t("backToConnectionEditor")}
    >
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          key={picker ?? "form"}
          automaticallyAdjustKeyboardInsets
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.page}
        >
          {picker ? (
            <View style={styles.list}>
              {picker === "provider" ? (
                config.catalog.map((item) => (
                  <Choice
                    key={item.id}
                    title={item.displayName}
                    detail={item.id}
                    selected={catalogId === item.id}
                    disabled={locked}
                    onPress={() => {
                      if (catalogId !== item.id) {
                        setCatalog(item.id);
                        setNewModel("");
                        setUrl("");
                        setKey("");
                      }
                      setPicker(undefined);
                    }}
                  />
                ))
              ) : groupedPresets ? (
                <ModelChoices
                  options={presetOptions}
                  value={model}
                  disabled={locked}
                  onSelect={(o) => choosePreset(o.value)}
                />
              ) : (
                presetOptions.map((o) => (
                  <Choice
                    key={o.value}
                    title={o.label}
                    detail={o.detail}
                    selected={o.value === model}
                    disabled={locked}
                    onPress={() => choosePreset(o.value)}
                  />
                ))
              )}
            </View>
          ) : (
            <>
              <View pointerEvents={locked ? "none" : "auto"} style={styles.form}>
                <View style={styles.field}>
                  <Text style={ui.muted}>{t("connectionName")}</Text>
                  <TextInput
                    accessibilityLabel={t("connectionName")}
                    style={ui.input}
                    editable={!initial}
                    autoCapitalize="none"
                    autoCorrect={false}
                    maxLength={128}
                    value={id}
                    onChangeText={setId}
                    placeholder={t("eGWorkModel")}
                    placeholderTextColor={colors.muted}
                  />
                </View>
                <View style={styles.field}>
                  <Text style={ui.muted}>{t("provider")}</Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={!!initial}
                    style={styles.pick}
                    onPress={() => setPicker("provider")}
                  >
                    <Text style={ui.text}>{provider?.displayName ?? catalogId}</Text>
                    {!initial && <Text style={ui.muted}>{t("choose")}</Text>}
                  </Pressable>
                </View>
                <View style={styles.field}>
                  <View style={styles.split}>
                    <Text style={ui.muted}>{t("modelId")}</Text>
                    {presets.length > 0 && (
                      <Pressable onPress={() => setPicker("model")}>
                        <Text style={styles.link}>{t("choosePreset")}</Text>
                      </Pressable>
                    )}
                  </View>
                  <TextInput
                    accessibilityLabel={t("modelId")}
                    style={ui.input}
                    autoCapitalize="none"
                    autoCorrect={false}
                    value={model}
                    maxLength={256}
                    onChangeText={setNewModel}
                  />
                </View>
                <View style={styles.field}>
                  <Text style={ui.muted}>{t("endpoint")}</Text>
                  <TextInput
                    accessibilityLabel={t("endpoint")}
                    style={ui.input}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    placeholder={provider?.defaultBaseUrl || t("useProviderDefault")}
                    placeholderTextColor={colors.muted}
                    value={baseUrl}
                    onChangeText={setUrl}
                  />
                </View>
                {(provider?.needsKey !== false || initial?.hasApiKey) && (
                  <View style={styles.field}>
                    <Text style={ui.muted}>{t("apiKey")}</Text>
                    <TextInput
                      accessibilityLabel={t("apiKey")}
                      secureTextEntry
                      style={ui.input}
                      maxLength={16384}
                      autoCapitalize="none"
                      autoCorrect={false}
                      autoComplete="off"
                      placeholder={initial?.hasApiKey ? t("savedKeyHint") : t("enterKey")}
                      placeholderTextColor={colors.muted}
                      value={key}
                      onChangeText={setKey}
                    />
                  </View>
                )}
                {parameters.length > 0 && <Text style={ui.title}>{t("modelParameters")}</Text>}
                {parameters.map(paramRow)}
              </View>
              {initial && error && online && (
                <Pressable accessibilityRole="button" disabled={locked} onPress={reload}>
                  <Text style={styles.link}>{t("reloadKeepDraft")}</Text>
                </Pressable>
              )}
              {!online && <Text style={ui.muted}>{t("offlineDraft")}</Text>}
              {validation || error ? (
                <Text accessibilityRole="alert" style={{ color: colors.err }}>
                  {validation || error}
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                disabled={locked || !dirty || !id.trim() || !model.trim()}
                onPress={save}
                style={[
                  ui.button,
                  (locked || !dirty || !id.trim() || !model.trim()) && { opacity: 0.45 },
                ]}
              >
                <Text style={ui.buttonText}>{t("saveToDesktop")}</Text>
              </Pressable>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </WorkbenchSheet>
  );
}
const styles = StyleSheet.create({
  page: { padding: 16, paddingBottom: 48, gap: 14 },
  form: { gap: 16 },
  field: { gap: 7 },
  options: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: {
    backgroundColor: colors.panelAlt,
    borderRadius: 12,
    minHeight: 38,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  active: { backgroundColor: colors.accent },
  pick: {
    ...ui.input,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  split: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  link: { color: colors.link },
  list: { borderRadius: 12, backgroundColor: colors.panel },
});
